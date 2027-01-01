import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Db } from '../db/index.js'
import { readMetadata, toLocalString, type MediaMetadata } from '../media/metadata.js'
import { mediaType, toSafeFilename } from './names.js'

export class HashMismatchError extends Error {
  constructor() {
    super('The file did not arrive intact')
  }
}
export class UnsupportedFileError extends Error {
  constructor() {
    super('This file type is not supported')
  }
}

export interface IngestInput {
  userId: number
  deviceId: number
  sourcePath: string
  originalName: string
  expectedSha256?: string
  modifiedAt?: number | null
  source: 'upload' | 'usb'
}

export interface IngestResult {
  status: 'imported' | 'duplicate'
  assetId: string
}

export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
  return hash.digest('hex')
}

const exists = (file: string) => fs.existsSync(file)

/** The only way into the library: verify, deduplicate, copy, verify the copy, then record. */
export class Library {
  constructor(
    private db: Db,
    readonly dir: string,
    private onAdded: () => void = () => {},
  ) {}

  private get stagingDir() {
    return path.join(this.dir, '.incoming')
  }

  /** Clears copies cut short by a crash. Their sources are still in place. */
  async prepare(): Promise<void> {
    await fsp.rm(this.stagingDir, { recursive: true, force: true })
    await fsp.mkdir(this.stagingDir, { recursive: true })
  }

  findDuplicate(userId: number, sha256: string): string | null {
    const row = this.db.prepare('SELECT id FROM assets WHERE owner_id = ? AND sha256 = ?').get(userId, sha256)
    return (row as { id: string } | undefined)?.id ?? null
  }

  async ingest(input: IngestInput): Promise<IngestResult> {
    const type = mediaType(input.originalName)
    if (!type) throw new UnsupportedFileError()

    const sha256 = await hashFile(input.sourcePath)
    if (input.expectedSha256 && sha256 !== input.expectedSha256) throw new HashMismatchError()
    const duplicate = this.findDuplicate(input.userId, sha256)
    if (duplicate) return { status: 'duplicate', assetId: duplicate }

    const id = randomUUID()
    const staged = path.join(this.stagingDir, id + path.extname(toSafeFilename(input.originalName)))
    try {
      await fsp.copyFile(input.sourcePath, staged, fs.constants.COPYFILE_EXCL)
      const handle = await fsp.open(staged, 'r+')
      await handle.sync().finally(() => handle.close())
      if ((await hashFile(staged)) !== sha256) throw new HashMismatchError()

      const meta = await readMetadata(staged, type.kind).catch(() => null)
      const size = (await fsp.stat(staged)).size
      return await this.place({ input, type, id, staged, sha256, size, meta })
    } finally {
      await fsp.rm(staged, { force: true })
    }
  }

  private async place(file: {
    input: IngestInput
    type: NonNullable<ReturnType<typeof mediaType>>
    id: string
    staged: string
    sha256: string
    size: number
    meta: MediaMetadata | null
  }): Promise<IngestResult> {
    const { input, sha256, size, meta } = file
    const owner = this.db
      .prepare(
        `SELECT u.username, d.folder FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ? AND u.id = ?`,
      )
      .get(input.deviceId, input.userId) as { username: string; folder: string } | undefined
    if (!owner) throw new Error('Unknown device')

    const takenLocal = meta?.takenLocal ?? toLocalString(new Date(input.modifiedAt || Date.now()))
    const folder = path.join(owner.username, owner.folder, takenLocal.slice(0, 4), takenLocal.slice(5, 7))
    await fsp.mkdir(path.join(this.dir, folder), { recursive: true })

    const name = toSafeFilename(input.originalName)
    const ext = path.extname(name)
    const stem = name.slice(0, name.length - ext.length)
    for (const suffix of ['', `_${sha256.slice(0, 8)}`, `_${sha256}`]) {
      const relPath = path.join(folder, stem + suffix + ext)
      const target = path.join(this.dir, relPath)
      // A crash between the rename and the insert leaves a good file without a record: adopt it.
      const orphaned =
        exists(target) &&
        !this.db.prepare('SELECT 1 FROM assets WHERE rel_path = ?').get(relPath) &&
        fs.statSync(target).size === size &&
        (await hashFile(target)) === sha256

      // No awaits from here on, so nothing can change between the checks and the writes.
      const duplicate = this.findDuplicate(input.userId, sha256)
      if (duplicate) return { status: 'duplicate', assetId: duplicate }
      if (!orphaned) {
        if (exists(target)) continue
        fs.renameSync(file.staged, target)
      }
      this.record({ ...file, relPath, takenLocal })
      this.onAdded()
      return { status: 'imported', assetId: file.id }
    }
    throw new Error('Could not find a free filename')
  }

  private record(file: {
    input: IngestInput
    type: NonNullable<ReturnType<typeof mediaType>>
    id: string
    sha256: string
    size: number
    meta: MediaMetadata | null
    relPath: string
    takenLocal: string
  }): void {
    const { input, type, id, meta } = file
    this.db.transaction(() => {
      const contentId = meta?.contentId ?? null
      const other = contentId
        ? (this.db
            .prepare(
              `SELECT id FROM assets WHERE owner_id = ? AND content_id = ? AND kind = ?
               ORDER BY added_at LIMIT 1`,
            )
            .get(input.userId, contentId, type.kind === 'video' ? 'photo' : 'video') as { id: string } | undefined)
        : undefined

      this.db
        .prepare(
          `INSERT INTO assets (id, owner_id, device_id, kind, original_name, rel_path, size, sha256, mime, width,
             height, duration, camera, taken_local, taken_subsec, date_source, content_id, live_parent_id,
             possible_duplicate_of, source, added_at)
           VALUES (@id, @owner, @device, @kind, @name, @relPath, @size, @sha256, @mime, @width, @height, @duration,
             @camera, @takenLocal, @subsec, @dateSource, @contentId, @liveParent, @possible, @source, @now)`,
        )
        .run({
          id,
          owner: input.userId,
          device: input.deviceId,
          kind: type.kind,
          name: input.originalName.slice(0, 255),
          relPath: file.relPath,
          size: file.size,
          sha256: file.sha256,
          mime: type.mime,
          width: meta?.width ?? null,
          height: meta?.height ?? null,
          duration: meta?.duration ?? null,
          camera: meta?.camera ?? null,
          takenLocal: file.takenLocal,
          subsec: meta?.takenSubsec ?? null,
          dateSource: meta?.takenLocal ? 'metadata' : 'file',
          contentId,
          liveParent: type.kind === 'video' ? (other?.id ?? null) : null,
          possible: this.findPossibleDuplicate(input.userId, type.kind, meta),
          source: input.source,
          now: Date.now(),
        })
      if (type.kind === 'photo' && other) {
        this.db
          .prepare('UPDATE assets SET live_parent_id = ? WHERE id = ? AND live_parent_id IS NULL')
          .run(id, other.id)
      }
    })()
  }

  /** Same moment, camera and dimensions but different bytes: typically a copy converted by iOS. */
  private findPossibleDuplicate(userId: number, kind: string, meta: MediaMetadata | null): string | null {
    if (!meta?.takenLocal || !meta.camera || !meta.width || !meta.height) return null
    const row = this.db
      .prepare(
        `SELECT id FROM assets WHERE owner_id = @userId AND taken_local = @taken AND kind = @kind
           AND date_source = 'metadata' AND camera = @camera
           AND min(width, height) = @short AND max(width, height) = @long
           AND (taken_subsec IS NULL OR @subsec IS NULL OR taken_subsec = @subsec)
         ORDER BY added_at LIMIT 1`,
      )
      .get({
        userId,
        kind,
        taken: meta.takenLocal,
        camera: meta.camera,
        short: Math.min(meta.width, meta.height),
        long: Math.max(meta.width, meta.height),
        subsec: meta.takenSubsec,
      }) as { id: string } | undefined
    return row?.id ?? null
  }
}
