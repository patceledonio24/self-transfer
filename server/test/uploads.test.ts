import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { photo, sha, startApp, tempConfig } from './helpers.js'

let config: Awaited<ReturnType<typeof tempConfig>>
let ctx: Awaited<ReturnType<typeof startApp>>
beforeEach(async () => {
  config = await tempConfig()
  ctx = await startApp(config)
})
afterEach(async () => {
  await ctx.close()
  await fs.rm(config.root, { recursive: true })
})

const files = async () =>
  (await fs.readdir(config.libraryDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(config.libraryDir, path.join(e.parentPath, e.name))).sort()

test('stores identical bytes by device and date, and skips an exact duplicate', async () => {
  const c = await ctx.client('pat')
  const data = await photo('blue', { DateTimeOriginal: '2023:07:04 23:30:00' })
  const first = await c.upload(data, 'IMG_0001.JPG', ctx.deviceIds.pat!)
  expect(first).toMatchObject({ status: 'done' })
  const stored = path.join('pat', 'iphone-16-pro-max', '2023', '07', 'IMG_0001.JPG')
  expect(await files()).toEqual([stored])
  expect(await fs.readFile(path.join(config.libraryDir, stored))).toEqual(data)
  expect(await (await c.post('/api/transfers/check', { sha256: sha(data), size: data.length })).json()).toEqual({ action: 'duplicate', assetId: first.assetId })
  expect(await c.upload(data, 'renamed.jpg', ctx.deviceIds.pat!)).toMatchObject({ status: 'duplicate', assetId: first.assetId })
  expect(await files()).toHaveLength(1)
  expect(await fs.readdir(path.join(config.dataDir, 'uploads'))).toEqual([])
})

test('keeps different files that share a name', async () => {
  const c = await ctx.client('pat')
  const tags = { DateTimeOriginal: '2023:07:04 10:00:00' }
  for (const color of ['red', 'green']) await c.upload(await photo(color, tags), 'IMG_0001.JPG', ctx.deviceIds.pat!)
  const names = (await files()).map((f) => path.basename(f))
  expect(names).toHaveLength(2)
  expect(names).toContain('IMG_0001.JPG')
  expect(names.find((n) => n !== 'IMG_0001.JPG')).toMatch(/^IMG_0001_[0-9a-f]{8}\.JPG$/)
})

test('rejects bytes that do not match the checksum', async () => {
  const c = await ctx.client('pat')
  const result = await c.upload(await photo('red'), 'a.jpg', ctx.deviceIds.pat!, 'a'.repeat(64))
  expect(result).toMatchObject({ status: 'failed', error: 'The file did not arrive intact' })
  expect(await files()).toEqual([])
})

test('flags a converted copy, but not an unrelated photo or a burst', async () => {
  const c = await ctx.client('pat')
  const tags = { DateTimeOriginal: '2024:01:02 03:04:05', Model: 'iPhone 16 Pro Max', SubSecTimeOriginal: '100' }
  const original = await c.upload(await photo('red', tags), 'IMG_1.jpg', ctx.deviceIds.pat!)
  await c.upload(await photo('#c03020', tags), 'IMG_1.jpeg', ctx.deviceIds.pat!)
  await c.upload(await photo('blue', { ...tags, SubSecTimeOriginal: '350' }), 'IMG_2.jpg', ctx.deviceIds.pat!)
  await c.upload(await photo('green', { ...tags, DateTimeOriginal: '2024:01:02 09:00:00' }), 'IMG_3.jpg', ctx.deviceIds.pat!)
  const list = (await (await c.fetch('/api/assets?month=2024-01')).json()) as { name: string; possibleDuplicateOf: string | null }[]
  expect(Object.fromEntries(list.map((a) => [a.name, a.possibleDuplicateOf]))).toEqual({
    'IMG_1.jpg': null, 'IMG_1.jpeg': original.assetId, 'IMG_2.jpg': null, 'IMG_3.jpg': null,
  })
})

test('refuses unsafe names and types', async () => {
  const c = await ctx.client('pat')
  expect((await c.createUpload(Buffer.from('<script>'), 'x.html', ctx.deviceIds.pat!)).status).toBe(415)
  await c.upload(await photo('red'), '../../../escape<1>.jpg', ctx.deviceIds.pat!)
  expect((await files())[0]).toMatch(/^pat\/iphone-16-pro-max\/\d{4}\/\d\d\/escape_1_\.jpg$/)
})

test('a cut connection and a server restart both resume from the saved offset', async () => {
  let c = await ctx.client('pat')
  const data = Buffer.concat([await photo('red'), randomBytes(6 * 1024 * 1024)])
  const check = async () => (await c.post('/api/transfers/check', { sha256: sha(data), size: data.length })).json() as Promise<{ action: string; uploadId: string }>
  const location = (await c.createUpload(data, 'big.jpg', ctx.deviceIds.pat!)).headers.get('location')!

  // Send 4 MB of a 6 MB request body, then drop the connection.
  await new Promise<void>((resolve) => {
    const req = http.request(new URL(location, c.base), {
      method: 'PATCH',
      headers: { cookie: c.cookie, origin: c.base, 'tus-resumable': '1.0.0', 'upload-offset': 0, 'content-type': 'application/offset+octet-stream', 'content-length': data.length },
    })
    req.on('error', () => resolve())
    req.write(data.subarray(0, 4 * 1024 * 1024), () => setTimeout(() => req.destroy(new Error('cut')), 300))
  })
  await ctx.close()
  ctx = await startApp(config)
  c = await ctx.client('pat')

  const { action, uploadId } = await check()
  expect(action).toBe('resume')
  const head = await c.fetch(`/api/uploads/${uploadId}`, { method: 'HEAD', headers: { 'tus-resumable': '1.0.0' } })
  const offset = Number(head.headers.get('upload-offset'))
  expect(offset).toBeGreaterThan(0)
  expect(offset).toBeLessThan(data.length)
  await c.patch(`/api/uploads/${uploadId}`, data.subarray(offset), offset)
  expect(await c.waitFor(uploadId)).toMatchObject({ status: 'done' })
  expect(sha(await fs.readFile(path.join(config.libraryDir, (await files())[0]!)))).toBe(sha(data))
})

test('finishes an upload that was complete when the server crashed', async () => {
  const c = await ctx.client('pat')
  const data = await photo('teal')
  const location = (await c.createUpload(data, 'late.jpg', ctx.deviceIds.pat!)).headers.get('location')!
  const id = location.split('/').pop()!
  await fs.writeFile(path.join(config.dataDir, 'uploads', id), data)
  expect(await c.waitFor(id)).toMatchObject({ status: 'done' })
})

test('removes abandoned uploads after a week, and keeps recent ones', async () => {
  const c = await ctx.client('pat')
  await c.createUpload(Buffer.from('partial'), 'a.jpg', ctx.deviceIds.pat!)
  const list = () => fs.readdir(path.join(config.dataDir, 'uploads'))
  await ctx.app.transfers.cleanUp()
  expect(await list()).toHaveLength(2)
  await ctx.app.transfers.cleanUp(Date.now() + 8 * 24 * 3600 * 1000)
  expect(await list()).toHaveLength(0)
})
