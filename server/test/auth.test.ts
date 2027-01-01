import fs from 'node:fs/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { LoginLimiter } from '../src/auth/login-limiter.js'
import { PASSWORD, photo, startApp, tempConfig } from './helpers.js'

let config: Awaited<ReturnType<typeof tempConfig>>
let ctx: Awaited<ReturnType<typeof startApp>>
beforeAll(async () => {
  config = await tempConfig()
  ctx = await startApp(config)
})
afterAll(async () => {
  await ctx.close()
  await fs.rm(config.root, { recursive: true })
})

test('every API route except sign-in and health needs a session', async () => {
  const anon = await ctx.client()
  expect((await anon.fetch('/api/health')).status).toBe(200)
  for (const url of ['/api/me', '/api/timeline', '/api/assets?month=2024-01', '/api/assets/x/original', '/api/assets/x/thumb', '/api/transfers/x', '/api/downloads/x', '/api/admin/users', '/api/admin/import']) {
    expect((await anon.fetch(url)).status, url).toBe(401)
  }
  expect((await anon.createUpload(Buffer.from('x'), 'a.jpg', 1)).status).toBe(401)
})

test('signs in with a hardened cookie and signs out', async () => {
  const c = await ctx.client()
  const res = await c.login('PAT ')
  expect(res.status).toBe(200)
  expect(res.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Strict/)
  expect((await c.fetch('/api/me')).status).toBe(200)
  await c.fetch('/api/logout', { method: 'POST' })
  expect((await c.fetch('/api/me')).status).toBe(401)
})

test('blocks writes from another origin, or with none', async () => {
  const c = await ctx.client('pat')
  const res = await c.fetch('/api/devices', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"name":"x"}' })
  expect(res.status).toBe(403)
  const bare = await fetch(`${ctx.base}/api/logout`, { method: 'POST', headers: { cookie: c.cookie } })
  expect(bare.status).toBe(403)
})

test('only admins manage accounts', async () => {
  const sam = await ctx.client('sam')
  expect((await sam.post('/api/admin/users', { username: 'eve', password: PASSWORD })).status).toBe(403)
  expect((await sam.post('/api/admin/import/start', {})).status).toBe(403)
  const pat = await ctx.client('pat')
  expect((await pat.post('/api/admin/users', { username: 'lee', password: PASSWORD })).status).toBe(200)
  for (const username of ['lee', 'con', '../x', '']) {
    expect((await pat.post('/api/admin/users', { username, password: PASSWORD })).status, username).toBe(400)
  }
  expect((await pat.post('/api/admin/users', { username: 'kim', password: 'short' })).status).toBe(400)
})

test('changing a password ends other sessions', async () => {
  const pat = await ctx.client('pat')
  await pat.post('/api/admin/users', { username: 'ann', password: PASSWORD })
  const a = await ctx.client('ann')
  const b = await ctx.client('ann')
  expect((await a.post('/api/me/password', { current: 'wrong', password: 'another password' })).status).toBe(400)
  expect((await a.post('/api/me/password', { current: PASSWORD, password: 'another password' })).status).toBe(200)
  expect((await b.fetch('/api/me')).status).toBe(401)
  expect((await (await ctx.client()).login('ann', 'another password')).status).toBe(200)
})

test('repeated wrong passwords are limited', async () => {
  const c = await ctx.client()
  const codes = []
  for (let i = 0; i < 9; i++) codes.push((await c.login('nobody', 'wrong password')).status)
  expect(codes).toEqual([...Array(8).fill(401), 429])
  expect((await c.login('sam')).status).toBe(200)
})

test('the limit lifts after the time window', () => {
  const limiter = new LoginLimiter(1, 10, 1000)
  expect(limiter.tryAcquire('a', 0)).toBe(true)
  expect(limiter.tryAcquire('a', 500)).toBe(false)
  expect(limiter.tryAcquire('a', 1000)).toBe(true)
})

test('one user can never reach the files or uploads of another', async () => {
  const pat = await ctx.client('pat')
  const sam = await ctx.client('sam')
  const data = await photo('red')
  const { assetId } = await pat.upload(data, 'private.jpg', ctx.deviceIds.pat!)

  for (const part of ['original', 'thumb', 'preview']) {
    expect((await sam.fetch(`/api/assets/${assetId}/${part}`)).status, part).toBe(404)
  }
  expect((await sam.post('/api/downloads', { ids: [assetId] })).status).toBe(404)
  expect(await (await sam.fetch('/api/timeline')).json()).toEqual({ days: [] })

  const { url } = (await (await pat.post('/api/downloads', { ids: [assetId] })).json()) as { url: string }
  expect((await sam.fetch(url)).status).toBe(404)

  const created = await pat.createUpload(Buffer.from('pending'), 'pending.jpg', ctx.deviceIds.pat!)
  const location = created.headers.get('location')!
  expect((await sam.fetch(location, { method: 'HEAD', headers: { 'tus-resumable': '1.0.0' } })).status).toBe(404)
  expect((await sam.patch(location, Buffer.from('pending'), 0)).status).toBe(404)
  expect((await sam.fetch(`/api/transfers/${location.split('/').pop()}`)).status).toBe(404)
  // A device that belongs to someone else, and a duplicate check, give nothing away either.
  expect((await sam.createUpload(data, 'x.jpg', ctx.deviceIds.pat!)).status).toBe(400)
  const same = await sam.upload(data, 'private.jpg', ctx.deviceIds.sam!)
  expect(same.status).toBe('done')
})
