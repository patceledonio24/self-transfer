import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { FileStore } from '@tus/file-store'
import { EVENTS, Server } from '@tus/server'
import type { User } from '../auth/users.js'
import type { Db } from '../db/index.js'
import { HashMismatchError, type Library } from '../library/ingest.js'
import { mediaType } from '../library/names.js'

export const UPLOAD_PATH = '/api/uploads'
const ABANDONED_MS = 7 * 24 * 3600 * 1000
const SPACE_RESERVE = 1024 ** 3

type Status = 'uploading' | 'processing' | 'done' | 'duplicate' | 'failed'
interface UploadRow {
  id: string
  user_id: number
  device_id: number
  filename: string
  size: number
  sha256: string
  modified_at: number | null
  status: Status
  asset_id: string | null
  error: string | null
}

const reject = (status_code: number, body: string) => ({ status_code, body })

/** Resumable uploads. The server remembers progress, so a reselected file continues where it stopped. */
export class Transfers {
  private store: FileStore
  private tus: Server
  private currentUser = new AsyncLocalStorage<User>()
  private uploadDir: string
  private queue: Promise<void> = Promise.resolve()
  private queued = new Set<string>()
  private stopped = false

  constructor(
    private db: Db,
    private library: Library,
    dataDir: string,
    maxSize: number,
  ) {
    this.uploadDir = path.join(dataDir, 'uploads')
    this.store = new FileStore({ directory: this.uploadDir })
    this.tus = new Server({
      path: UPLOAD_PATH,
      datastore: this.store,
      maxSize,
      relativeLocation: true,
      namingFunction: () => randomUUID(),
      onUploadCreate: async (_req, upload) => {
        const user = this.currentUser.getStore()
        const { filename, sha256, deviceId, modifiedAt } = upload.metadata ?? {}
        if (!user) throw reject(401, 'Sign in first')
        if (!filename || !/^[0-9a-f]{64}$/.test(sha256 ?? '') || !upload.size) throw reject(400, 'Missing file details')
        if (!mediaType(filename)) throw reject(415, 'This file type is not supported')
        if (!this.db.prepare('SELECT 1 FROM devices WHERE id = ? AND user_id = ?').get(Number(deviceId), user.id)) {
          throw reject(400, 'Unknown device')
        }
        await this.requireSpace(upload.size)
        this.db
          .prepare(
            `INSERT INTO uploads (id, user_id, device_id, filename, size, sha256, modified_at, status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', ?)`,
          )
          .run(upload.id, user.id, Number(deviceId), filename, upload.size, sha256, Number(modifiedAt) || null, Date.now())
      },
      // Respond right away: verifying a large video can outlast Safari's request timeout.
      onUploadFinish: async (_req, upload) => {
        this.enqueue(upload.id)
      },
    })
    this.tus.on(EVENTS.POST_TERMINATE, (_req, _res, id) => {
      this.db.prepare(`DELETE FROM uploads WHERE id = ? AND status = 'uploading'`).run(id)
    })
  }

  owns(userId: number, uploadId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM uploads WHERE id = ? AND user_id = ?').get(uploadId, userId)
  }

  isUploading(uploadId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM uploads WHERE id = ? AND status = 'uploading'`).get(uploadId)
  }

  async handle(user: User, req: IncomingMessage, res: ServerResponse, uploadId?: string): Promise<void> {
    if (uploadId) this.touch(uploadId)
    await this.currentUser.run(user, () => this.tus.handle(req, res))
    if (uploadId) this.touch(uploadId)
  }

  /** What to do with a file the browser has hashed: skip it, continue it or start it. */
  async check(userId: number, sha256: string, size: number) {
    const assetId = this.library.findDuplicate(userId, sha256)
    if (assetId) return { action: 'duplicate' as const, assetId }
    const rows = this.db
      .prepare(
        `SELECT * FROM uploads WHERE user_id = ? AND sha256 = ? AND size = ?
           AND status IN ('uploading', 'processing', 'failed') ORDER BY updated_at DESC`,
      )
      .all(userId, sha256, size) as UploadRow[]
    for (const row of rows) {
      if (row.status === 'processing') return { action: 'wait' as const, uploadId: row.id }
      const offset = await this.offset(row.id)
      if (offset === null) continue
      if (offset === row.size) {
        this.enqueue(row.id)
        return { action: 'wait' as const, uploadId: row.id }
      }
      if (row.status === 'uploading') return { action: 'resume' as const, uploadId: row.id }
    }
    return { action: 'start' as const }
  }

  async status(userId: number, id: string) {
    const find = () =>
      this.db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(id, userId) as UploadRow | undefined
    const row = find()
    if (!row) return null
    // Covers a crash after the last byte was stored but before processing was queued.
    if (row.status === 'uploading' && (await this.offset(id)) === row.size) this.enqueue(id)
    const { status, asset_id, error } = find() ?? row
    return { status, assetId: asset_id, error }
  }

  /** Picks up work left from before a restart. */
  resumeProcessing(): void {
    const rows = this.db.prepare(`SELECT id FROM uploads WHERE status = 'processing'`).all() as { id: string }[]
    rows.forEach((row) => this.enqueue(row.id))
  }

  async cleanUp(now = Date.now()): Promise<void> {
    const rows = this.db
      .prepare(`SELECT id FROM uploads WHERE status IN ('uploading', 'failed') AND updated_at < ?`)
      .all(now - ABANDONED_MS) as { id: string }[]
    for (const { id } of rows) {
      await this.store.remove(id).catch(() => {})
      this.db.prepare('DELETE FROM uploads WHERE id = ?').run(id)
    }
    this.db.prepare(`DELETE FROM uploads WHERE status IN ('done', 'duplicate') AND updated_at < ?`).run(now - ABANDONED_MS)
  }

  async stop(): Promise<void> {
    this.stopped = true
    await this.queue
  }

  private touch(id: string): void {
    this.db.prepare('UPDATE uploads SET updated_at = ? WHERE id = ?').run(Date.now(), id)
  }

  private async offset(id: string): Promise<number | null> {
    return this.store.getUpload(id).then((u) => u.offset, () => null)
  }

  private async requireSpace(size: number): Promise<void> {
    for (const [dir, label] of [[this.uploadDir, 'temporary storage'], [this.library.dir, 'the library drive']] as const) {
      const { bavail, bsize } = await fs.statfs(dir)
      if (bavail * bsize < size + SPACE_RESERVE) throw reject(507, `The PC is out of space on ${label}`)
    }
  }

  private enqueue(id: string): void {
    if (this.queued.has(id)) return
    this.queued.add(id)
    this.db.prepare(`UPDATE uploads SET status = 'processing', error = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), id)
    this.queue = this.queue.then(async () => {
      try {
        if (!this.stopped) await this.process(id)
      } finally {
        this.queued.delete(id)
      }
    })
  }

  private async process(id: string): Promise<void> {
    const row = this.db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRow | undefined
    if (!row || row.status !== 'processing') return
    const finish = (status: Status, assetId: string | null, error: string | null) =>
      this.db
        .prepare('UPDATE uploads SET status = ?, asset_id = ?, error = ?, updated_at = ? WHERE id = ?')
        .run(status, assetId, error, Date.now(), id)
    try {
      const result = await this.library.ingest({
        userId: row.user_id,
        deviceId: row.device_id,
        sourcePath: path.join(this.uploadDir, id),
        originalName: row.filename,
        expectedSha256: row.sha256,
        modifiedAt: row.modified_at,
        source: 'upload',
      })
      finish(result.status === 'imported' ? 'done' : 'duplicate', result.assetId, null)
      await this.store.remove(id).catch(() => {})
    } catch (err) {
      console.error(`Upload ${id} could not be stored:`, err)
      const damaged = err instanceof HashMismatchError
      finish('failed', null, damaged ? err.message : 'The PC could not save this file')
      // Damaged bytes are useless, but after a disk problem the upload can be stored on retry.
      if (damaged) await this.store.remove(id).catch(() => {})
    }
  }
}
