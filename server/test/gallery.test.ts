import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { parseRange } from '../src/assets/files.js'
import { toFolderName, toSafeFilename } from '../src/library/names.js'
import { type Client, photo, startApp, tempConfig } from './helpers.js'

let config: Awaited<ReturnType<typeof tempConfig>>
let ctx: Awaited<ReturnType<typeof startApp>>
let c: Client
let data: Buffer
let id: string
beforeAll(async () => {
  config = await tempConfig()
  ctx = await startApp(config)
  c = await ctx.client('pat')
  data = await photo('red', { DateTimeOriginal: '2024:05:06 07:08:09', 'Orientation#': '6' } as Record<string, string>)
  id = (await c.upload(data, 'Señor "1" 100%.jpg', ctx.deviceIds.pat!)).assetId
  await c.upload(await photo('blue', { DateTimeOriginal: '2022:12:31 23:59:59' }), 'IMG_2.jpg', ctx.deviceIds.pat!)
})
afterAll(async () => {
  await ctx.close()
  await fs.rm(config.root, { recursive: true })
})

test('timeline counts match the month lists and filters apply', async () => {
  expect(await (await c.fetch('/api/timeline')).json()).toEqual({ days: [{ day: '2024-05-06', count: 1 }, { day: '2022-12-31', count: 1 }] })
  expect(await (await c.fetch('/api/timeline?kind=video')).json()).toEqual({ days: [] })
  expect(await (await c.fetch('/api/timeline?device=999')).json()).toEqual({ days: [] })
  expect(await (await c.fetch('/api/assets?month=2022-12')).json()).toMatchObject([{ name: 'IMG_2.jpg', takenLocal: '2022-12-31T23:59:59' }])
})

test('serves originals in full, in ranges and as downloads', async () => {
  const full = await c.fetch(`/api/assets/${id}/original?download=1`)
  expect(Buffer.from(await full.arrayBuffer())).toEqual(data)
  expect(full.headers.get('content-disposition')).toContain(`filename*=UTF-8''Se%C3%B1or%20%221%22%20100%25.jpg`)
  const part = await c.fetch(`/api/assets/${id}/original`, { headers: { range: 'bytes=10-19' } })
  expect(part.status).toBe(206)
  expect(part.headers.get('content-range')).toBe(`bytes 10-19/${data.length}`)
  expect(Buffer.from(await part.arrayBuffer())).toEqual(data.subarray(10, 20))
  expect((await c.fetch(`/api/assets/${id}/original`, { headers: { range: `bytes=${data.length}-` } })).status).toBe(416)
  expect((await c.fetch(`/api/assets/${id}/original`, { method: 'HEAD' })).status).toBe(200)
})

test('makes thumbnails that respect rotation', async () => {
  let res = await c.fetch(`/api/assets/${id}/preview`)
  for (let i = 0; i < 100 && res.status !== 200; i++) {
    await new Promise((r) => setTimeout(r, 50))
    res = await c.fetch(`/api/assets/${id}/preview`)
  }
  const { default: sharp } = await import('sharp')
  expect(await sharp(Buffer.from(await res.arrayBuffer())).metadata()).toMatchObject({ format: 'webp', width: 48, height: 64 })
})

test('zips originals unchanged', async () => {
  const other = ((await (await c.fetch('/api/assets?month=2022-12')).json()) as { id: string }[])[0]!.id
  const { url } = (await (await c.post('/api/downloads', { ids: [id, other] })).json()) as { url: string }
  const file = path.join(config.root, 'out.zip')
  await fs.writeFile(file, Buffer.from(await (await c.fetch(url)).arrayBuffer()))
  execFileSync('unzip', ['-tq', file])
  expect(execFileSync('unzip', ['-p', file, 'IMG_2.jpg'])).toEqual(
    Buffer.from(await (await c.fetch(`/api/assets/${other}/original`)).arrayBuffer()),
  )
})

test('parses ranges', () => {
  expect(parseRange(undefined, 10)).toBeNull()
  expect(parseRange('bytes=0-1', 10)).toEqual({ start: 0, end: 1 })
  expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
  expect(parseRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 })
  expect(parseRange('bytes=5-2', 10)).toBe('invalid')
  expect(parseRange('bytes=0-1,3-4', 10)).toBeNull()
})

test('makes names safe for Windows', () => {
  expect(toSafeFilename('CON.jpg')).toBe('_CON.jpg')
  expect(toSafeFilename('a\\b/c:d?.heic')).toBe('c_d_.heic')
  expect(toSafeFilename('..')).toBe('file')
  expect(toSafeFilename('name .jpg')).toBe('name.jpg')
  expect(toFolderName('Pat’s iPhone 12 Pro Max')).toBe('pat-s-iphone-12-pro-max')
  expect(toFolderName('../..')).toBe('')
  expect(toFolderName('Aux')).toBe('aux-device')
})
