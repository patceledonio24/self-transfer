import fs from 'node:fs/promises'
import path from 'node:path'
import { findOrCreateDevice } from '../auth/users.js'
import type { Db } from '../db/index.js'
import { UnsupportedFileError, type Library } from '../library/ingest.js'
import { mediaType } from '../library/names.js'

type Result = 'imported' | 'duplicate' | 'unchanged' | 'unsupported' | 'failed'

/** Imports <importDir>/<username>/<device>/... and never changes anything in that folder. */
export class Importer {
  private current: Promise<void> | null = null
  private stopRequested = false

  constructor(
    private db: Db,
    private library: Library,
    private importDir: string,
  ) {
    db.prepare(`UPDATE import_runs SET status = 'stopped', finished_at = ? WHERE status = 'running'`).run(Date.now())
  }

  start(): boolean {
    if (this.current) return false
    this.stopRequested = false
    const runId = Number(
      this.db.prepare(`INSERT INTO import_runs (status, started_at) VALUES ('running', ?)`).run(Date.now()).lastInsertRowid,
    )
    this.current = this.run(runId)
      .then(
        () => this.finish(runId, this.stopRequested ? 'stopped' : 'finished', null),
        (err) => this.finish(runId, 'failed', String((err as Error).message)),
      )
      .finally(() => {
        this.current = null
      })
    return true
  }

  async stop(): Promise<void> {
    this.stopRequested = true
    await this.current
  }

  requestStop(): void {
    this.stopRequested = true
  }

  report() {
    return {
      run: this.db.prepare('SELECT * FROM import_runs ORDER BY id DESC LIMIT 1').get() ?? null,
      problems: this.db
        .prepare(`SELECT path, result, error FROM import_files WHERE result = 'failed' ORDER BY path LIMIT 200`)
        .all(),
      unsupported: this.db
        .prepare(`SELECT path FROM import_files WHERE result = 'unsupported' ORDER BY path LIMIT 200`)
        .pluck()
        .all(),
    }
  }

  private finish(runId: number, status: string, error: string | null): void {
    this.db.prepare('UPDATE import_runs SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(status, error, Date.now(), runId)
  }

  private async run(runId: number): Promise<void> {
    const files: { relPath: string; userId: number; deviceId: number }[] = []
    for (const userDir of await this.folders(this.importDir)) {
      const user = this.db.prepare('SELECT id FROM users WHERE username = ?').get(userDir.toLowerCase()) as
        | { id: number }
        | undefined
      if (!user) throw new Error(`The folder "${userDir}" does not match an account. Rename it to a username.`)
      for (const deviceDir of await this.folders(path.join(this.importDir, userDir))) {
        const device = findOrCreateDevice(this.db, user.id, deviceDir)
        for await (const relPath of this.walk(path.join(userDir, deviceDir))) {
          files.push({ relPath, userId: user.id, deviceId: device.id })
        }
      }
    }
    this.db.prepare('UPDATE import_runs SET total = ? WHERE id = ?').run(files.length, runId)
    for (const file of files) {
      if (this.stopRequested) return
      const result = await this.importFile(file)
      this.db.prepare(`UPDATE import_runs SET ${result} = ${result} + 1 WHERE id = ?`).run(runId)
    }
  }

  private async importFile(file: { relPath: string; userId: number; deviceId: number }): Promise<Result> {
    const fullPath = path.join(this.importDir, file.relPath)
    let size = 0
    let mtime = 0
    let result: Result
    let error: string | null = null
    try {
      const before = await fs.stat(fullPath)
      size = before.size
      mtime = Math.round(before.mtimeMs)
      const known = this.db.prepare('SELECT size, mtime_ms, result FROM import_files WHERE path = ?').get(file.relPath) as
        | { size: number; mtime_ms: number; result: Result }
        | undefined
      if (known?.size === size && known.mtime_ms === mtime && ['imported', 'duplicate'].includes(known.result)) {
        return 'unchanged'
      }
      if (!mediaType(file.relPath)) throw new UnsupportedFileError()
      if (size === 0) throw new Error('The file is empty')
      result = (
        await this.library.ingest({
          ...file,
          sourcePath: fullPath,
          originalName: path.basename(file.relPath),
          modifiedAt: mtime,
          source: 'usb',
        })
      ).status
    } catch (err) {
      result = err instanceof UnsupportedFileError ? 'unsupported' : 'failed'
      error = (err as Error).message
    }
    this.db
      .prepare('INSERT OR REPLACE INTO import_files (path, size, mtime_ms, result, error) VALUES (?, ?, ?, ?, ?)')
      .run(file.relPath, size, mtime, result, error)
    return result
  }

  private async folders(dir: string): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
  }

  private async *walk(relDir: string): AsyncGenerator<string> {
    const entries = await fs.readdir(path.join(this.importDir, relDir), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // Windows and macOS clutter; links are skipped so a scan cannot leave the import folder.
      if (entry.name.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(entry.name)) continue
      const relPath = path.join(relDir, entry.name)
      if (entry.isDirectory()) yield* this.walk(relPath)
      else if (entry.isFile()) yield relPath
    }
  }
}
