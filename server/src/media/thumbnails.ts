import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import type { Db } from '../db/index.js'
import { exiftool } from './metadata.js'

const run = promisify(execFile)
const MAX_ATTEMPTS = 3
const WORKERS = 2

interface ThumbJob {
  id: string
  kind: 'photo' | 'video'
  mime: string
  rel_path: string
  thumb_attempts: number
}

export const thumbPath = (dataDir: string, id: string, size: 'thumb' | 'preview') =>
  path.join(dataDir, 'thumbs', id.slice(0, 2), `${id}-${size}.webp`)

/** Turns any supported original into something Sharp can read. */
async function renderable(job: ThumbJob, source: string, tmpDir: string): Promise<{ file: string; rotate: boolean }> {
  if (job.kind === 'video') {
    const file = path.join(tmpDir, 'frame.png')
    await run('ffmpeg', ['-v', 'error', '-y', '-i', source, '-frames:v', '1', '-vf', "scale='min(2048,iw)':-2", file], {
      timeout: 120_000,
    })
    return { file, rotate: false }
  }
  if (job.mime === 'image/heic' || job.mime === 'image/heif') {
    const file = path.join(tmpDir, 'photo.jpg')
    await run('heif-convert', ['-q', '92', source, file], { timeout: 120_000 })
    return { file, rotate: false } // libheif already applied the rotation
  }
  if (job.mime === 'image/x-adobe-dng') {
    const file = path.join(tmpDir, 'preview.jpg')
    for (const tag of ['PreviewImage', 'JpgFromRaw', 'ThumbnailImage']) {
      try {
        await exiftool.extractBinaryTag(tag, source, file)
        // The embedded preview often lacks the orientation that is stored in the DNG itself.
        const tags = (await exiftool.readRaw(source, { readArgs: ['-fast', '-n', '-Orientation'] })) as {
          Orientation?: number
        }
        const own = (await sharp(file).metadata()).orientation
        if (!own && tags.Orientation && tags.Orientation > 1) {
          const tagged = path.join(tmpDir, 'oriented.jpg')
          await sharp(file).withMetadata({ orientation: tags.Orientation }).toFile(tagged)
          return { file: tagged, rotate: true }
        }
        return { file, rotate: true }
      } catch {
        await fs.rm(file, { force: true })
      }
    }
    // Otherwise the preview may be the file's first TIFF image, which Sharp reads directly.
    return { file: source, rotate: true }
  }
  return { file: source, rotate: true }
}

/** Background queue kept in the assets table, so it carries on after a restart. */
export class ThumbnailQueue {
  private active = new Set<string>()
  private running = new Set<Promise<void>>()
  private stopped = false

  constructor(
    private db: Db,
    private dataDir: string,
    private libraryDir: string,
  ) {}

  wake(): void {
    while (!this.stopped && this.active.size < WORKERS) {
      const skip = [...this.active]
      const job = this.db
        .prepare(
          `SELECT id, kind, mime, rel_path, thumb_attempts FROM assets
           WHERE thumb_status = 'pending' AND id NOT IN (${skip.map(() => '?').join(',')})
           ORDER BY added_at LIMIT 1`,
        )
        .get(...skip) as ThumbJob | undefined
      if (!job) return
      this.active.add(job.id)
      const work = this.process(job).finally(() => {
        this.active.delete(job.id)
        this.running.delete(work)
        this.wake()
      })
      this.running.add(work)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    await Promise.all(this.running)
  }

  private async process(job: ThumbJob): Promise<void> {
    const tmpDir = path.join(this.dataDir, 'tmp', `thumb-${job.id}`)
    try {
      await fs.mkdir(tmpDir, { recursive: true })
      const { file, rotate } = await renderable(job, path.join(this.libraryDir, job.rel_path), tmpDir)
      await fs.mkdir(path.dirname(thumbPath(this.dataDir, job.id, 'thumb')), { recursive: true })
      const image = () => (rotate ? sharp(file, { failOn: 'none' }).rotate() : sharp(file, { failOn: 'none' }))
      await image()
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(thumbPath(this.dataDir, job.id, 'preview'))
      await image()
        .resize(360, 360, { fit: 'cover' })
        .webp({ quality: 75 })
        .toFile(thumbPath(this.dataDir, job.id, 'thumb'))
      this.db.prepare(`UPDATE assets SET thumb_status = 'ready', thumb_error = NULL WHERE id = ?`).run(job.id)
    } catch (err) {
      const status = job.thumb_attempts + 1 >= MAX_ATTEMPTS ? 'failed' : 'pending'
      this.db
        .prepare('UPDATE assets SET thumb_status = ?, thumb_attempts = thumb_attempts + 1, thumb_error = ? WHERE id = ?')
        .run(status, String((err as Error).message).slice(0, 500), job.id)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  }
}
