import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as metadata from '../src/media/metadata.js'
import { type Client, photo, startApp, tempConfig } from './helpers.js'

let config: Awaited<ReturnType<typeof tempConfig>>
let ctx: Awaited<ReturnType<typeof startApp>>
let c: Client
beforeEach(async () => {
  config = await tempConfig()
  ctx = await startApp(config)
  c = await ctx.client('pat')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await ctx.close()
  await fs.rm(config.root, { recursive: true })
})

const put = async (relPath: string, data: Buffer | string) => {
  const file = path.join(config.importDir, relPath)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}
interface Report {
  run: Record<string, unknown>
  problems: { path: string; error: string }[]
  unsupported: string[]
}
const scan = async () => {
  expect((await c.post('/api/admin/import/start', {})).status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const report = (await (await c.fetch('/api/admin/import')).json()) as Report
    if (report.run.status !== 'running') return report
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('The import did not finish in time')
}

test('imports folders, reports what it left out, and adds nothing on a second scan', async () => {
  const red = await photo('red', { DateTimeOriginal: '2021:01:01 10:00:00' })
  await c.upload(red, 'sent-by-web.jpg', ctx.deviceIds.pat!)
  await put('pat/iPhone 12 Pro Max/100APPLE/IMG_1.JPG', red)
  await put('pat/iPhone 12 Pro Max/100APPLE/IMG_2.JPG', await photo('blue'))
  await put('pat/iPhone 12 Pro Max/101APPLE/IMG_2.JPG', await photo('green'))
  await put('pat/iPhone 12 Pro Max/101APPLE/IMG_2.AAE', '<edits/>')
  await put('pat/iPhone 12 Pro Max/101APPLE/IMG_3.JPG', '')
  await put('sam/iPhone/IMG_9.JPG', red)
  const first = await scan()
  expect(first.run).toMatchObject({ status: 'finished', total: 6, imported: 3, duplicate: 1, unsupported: 1, failed: 1 })
  expect(first.problems).toMatchObject([{ error: 'The file is empty' }])
  expect(first.unsupported).toEqual(['pat/iPhone 12 Pro Max/101APPLE/IMG_2.AAE'])
  const second = await scan()
  expect(second.run).toMatchObject({ imported: 0, duplicate: 0, unchanged: 4, unsupported: 1, failed: 1 })
  expect(await fs.readFile(path.join(config.importDir, 'pat/iPhone 12 Pro Max/100APPLE/IMG_1.JPG'))).toEqual(red)
  expect(ctx.app.db.prepare('SELECT count(*) FROM assets').pluck().get()).toBe(4)
})

test('explains a folder that matches no account', async () => {
  await put('patrick/iPhone/IMG_1.JPG', await photo('red'))
  expect((await scan()).run).toMatchObject({ status: 'failed', error: expect.stringContaining('"patrick"') })
})

test('adopts a file left by a crash between storing and recording it', async () => {
  const data = await photo('red', { DateTimeOriginal: '2021:02:03 10:00:00' })
  const dir = path.join(config.libraryDir, 'pat/iphone/2021/02')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'IMG_1.JPG'), data)
  await put('pat/iPhone/IMG_1.JPG', data)
  expect((await scan()).run).toMatchObject({ imported: 1 })
  expect(await fs.readdir(dir)).toEqual(['IMG_1.JPG'])
})

test.each([['photo first', ['IMG_1.JPG', 'IMG_2.MOV']], ['video first', ['IMG_2.JPG', 'IMG_1.MOV']]])(
  'pairs a Live Photo, %s',
  async (_name, names) => {
    vi.spyOn(metadata.exiftool, 'readRaw').mockResolvedValue({
      DateTimeOriginal: '2024:03:03 12:00:00', CreationDate: '2024:03:03 12:00:00+08:00', ContentIdentifier: 'ABC-123',
    } as never)
    for (const name of names) await put(`pat/iPhone/${name}`, name.endsWith('JPG') ? await photo('red') : 'video bytes')
    expect((await scan()).run).toMatchObject({ imported: 2 })
    const list = (await (await c.fetch('/api/assets?month=2024-03')).json()) as { kind: string; liveVideoId: string }[]
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ kind: 'photo', liveVideoId: expect.any(String) })
  },
)
