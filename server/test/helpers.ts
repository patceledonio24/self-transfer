import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { createUser, findOrCreateDevice } from '../src/auth/users.js'
import { loadConfig, type Config } from '../src/config.js'
import { PASSWORD, sha } from './fixtures.js'

export * from './fixtures.js'

export async function tempConfig(extra: NodeJS.ProcessEnv = {}): Promise<Config & { root: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'self-transfer-test-'))
  const config = loadConfig({
    LIBRARY_DIR: path.join(root, 'library'),
    IMPORT_DIR: path.join(root, 'import'),
    DATA_DIR: path.join(root, 'data'),
    ...extra,
  })
  await fs.mkdir(config.importDir, { recursive: true })
  return { ...config, root }
}

export class Client {
  cookie = ''
  constructor(
    readonly app: App,
    readonly base: string,
  ) {}

  fetch(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers)
    if (!headers.has('origin')) headers.set('origin', this.base)
    if (this.cookie) headers.set('cookie', this.cookie)
    return fetch(new URL(url, this.base), { ...init, headers })
  }

  post(url: string, body: unknown) {
    return this.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async login(username: string, password = PASSWORD) {
    const res = await this.post('/api/login', { username, password })
    this.cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
    return res
  }

  async createUpload(data: Buffer, filename: string, deviceId: number, sha256 = sha(data)) {
    const meta = { filename, sha256, deviceId: String(deviceId), modifiedAt: '1700000000000' }
    return this.fetch('/api/uploads', {
      method: 'POST',
      headers: {
        'tus-resumable': '1.0.0',
        'upload-length': String(data.length),
        'upload-metadata': Object.entries(meta)
          .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
          .join(','),
      },
    })
  }

  patch(location: string, data: Buffer, offset: number) {
    return this.fetch(location, {
      method: 'PATCH',
      headers: {
        'tus-resumable': '1.0.0',
        'upload-offset': String(offset),
        'content-type': 'application/offset+octet-stream',
      },
      body: new Uint8Array(data),
    })
  }

  async waitFor(uploadId: string) {
    for (let i = 0; i < 200; i++) {
      const status = (await (await this.fetch(`/api/transfers/${uploadId}`)).json()) as { status: string; assetId: string; error: string | null }
      if (!['uploading', 'processing'].includes(status.status)) return status
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('The upload was not processed in time')
  }

  async upload(data: Buffer, filename: string, deviceId: number, sha256?: string) {
    const created = await this.createUpload(data, filename, deviceId, sha256)
    if (created.status !== 201) throw new Error(`${created.status} ${await created.text()}`)
    const location = created.headers.get('location')!
    await this.patch(location, data, 0)
    return this.waitFor(location.split('/').pop()!)
  }
}

export async function startApp(config: Config, users: string[] = ['pat', 'sam']) {
  const app = await createApp(config)
  const deviceIds: Record<string, number> = {}
  for (const [i, name] of users.entries()) {
    const existing = app.db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(name) as number | undefined
    const id = existing ?? (await createUser(app.db, name, PASSWORD, i === 0)).id
    deviceIds[name] = findOrCreateDevice(app.db, id, 'iPhone 16 Pro Max').id
  }
  const base = await app.server.listen({ host: '127.0.0.1', port: 0 })
  const client = async (name?: string) => {
    const c = new Client(app, base)
    if (name) await c.login(name)
    return c
  }
  return { app, base, client, deviceIds, close: () => app.server.close() }
}
