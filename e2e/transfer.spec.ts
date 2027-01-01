import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test as base } from '@playwright/test'
import Database from 'better-sqlite3'
import { PASSWORD, photo, sha } from '../server/test/fixtures.js'

interface Running {
  query: (sql: string) => unknown
}

// Each test gets its own server and empty library.
const test = base.extend<{ app: Running }>({
  app: async ({ page }, use) => {
    const server = spawn(process.execPath, ['--import', 'tsx', 'e2e/server.ts'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const [line] = (await once(createInterface({ input: server.stdout }), 'line')) as [string]
    const { base: url, dataDir } = JSON.parse(line) as { base: string; dataDir: string }
    await page.goto(url)
    await page.getByLabel('Username').fill('pat')
    await page.getByLabel('Password').fill(PASSWORD)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('heading', { name: 'No photos yet' })).toBeVisible()
    const db = new Database(path.join(dataDir, 'self-transfer.db'), { readonly: true })
    await use({ query: (sql) => db.prepare(sql).pluck().get() })
    db.close()
    await page.close()
    server.kill('SIGTERM')
    await once(server, 'exit')
  },
})
const jpeg = (name: string, buffer: Buffer) => ({ name, mimeType: 'image/jpeg', buffer })

test('uploads, skips duplicates, shows and downloads the same file', async ({ page, app }, info) => {
  void app
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  const red = await photo('#b5533c', { DateTimeOriginal: '2024:08:09 10:11:12' }, { width: 1200, height: 900 })
  const blue = await photo('#3c6fb5', { DateTimeOriginal: '2024:08:09 12:00:00' }, { width: 900, height: 1200 })
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const input = page.locator('input[type=file]')
  await input.setInputFiles([jpeg('IMG_0001.JPG', red), jpeg('IMG_0002.JPG', blue)])
  await expect(page.getByText('Verified on PC')).toHaveCount(2)
  await input.setInputFiles([jpeg('copy.jpg', red)])
  await expect(page.getByText('Already on PC', { exact: true })).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('send.png') })

  await page.getByRole('button', { name: 'Photos', exact: true }).click()
  const tiles = page.locator('button.tile')
  await expect(tiles).toHaveCount(2)
  await expect(page.locator('.tile img')).toHaveCount(2, { timeout: 10_000 })
  await page.screenshot({ path: info.outputPath('gallery.png') })
  await tiles.first().click()
  await expect(page.getByText('1 of 2')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText('2 of 2')).toBeVisible()
  await page.getByRole('button', { name: 'Info' }).click()
  await expect(page.getByText('1200 × 900')).toBeVisible()
  await page.screenshot({ path: info.outputPath('viewer.png') })
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download' }).click()])
  expect(download.suggestedFilename()).toBe('IMG_0001.JPG')
  expect(sha(await fs.readFile(await download.path()))).toBe(sha(red))
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('reconnects by itself, and continues after a reload and reselecting', async ({ page, app }) => {
  const big = Buffer.concat([await photo('green'), Buffer.alloc(40 * 1024 * 1024, 7)])
  const file = path.join(test.info().outputDir, 'long.jpg')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, big)
  const offsets: number[] = []
  let failures = 0
  let block = false
  await page.route('**/api/uploads/*', async (route) => {
    const req = route.request()
    if (req.method() !== 'PATCH') return route.continue()
    const offset = Number(req.headers()['upload-offset'])
    offsets.push(offset)
    if (block || (offset > 0 && failures++ === 0)) return route.abort('connectionreset')
    return route.continue()
  })
  const send = async () => {
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.locator('input[type=file]').setInputFiles(file)
  }
  await send()
  await expect.poll(() => offsets.filter((o) => o > 0).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
  block = true
  const saved = () => app.query('SELECT count(*) FROM uploads')
  expect(saved()).toBe(1)

  page.on('dialog', (d) => d.accept())
  await page.reload()
  block = false
  failures = 1
  offsets.length = 0
  await send()
  await expect(page.getByText('Verified on PC')).toHaveCount(1, { timeout: 20_000 })
  expect(offsets[0]).toBeGreaterThan(0)
  expect(saved()).toBe(1)
  expect(app.query('SELECT sha256 FROM assets')).toBe(sha(big))
})

test('pauses, resumes and cancels', async ({ page, app }) => {
  void app
  await page.route('**/api/uploads/*', async (route) => {
    await new Promise((r) => setTimeout(r, 700))
    await route.continue().catch(() => {})
  })
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const file = (n: number) => jpeg(`file${n}.jpg`, Buffer.alloc(200_000, n))
  await page.locator('input[type=file]').setInputFiles([file(1), file(2), file(3)])
  await page.getByRole('button', { name: 'Pause' }).click()
  await expect(page.getByText('Paused, 3 left')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel file3.jpg' }).click()
  await page.getByRole('button', { name: 'Resume' }).click()
  await expect(page.getByText('Verified on PC')).toHaveCount(2, { timeout: 15_000 })
  await expect(page.getByText('Canceled')).toHaveCount(1)
})
