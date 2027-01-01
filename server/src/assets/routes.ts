import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { ZipArchive } from 'archiver'
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.js'
import { thumbPath } from '../media/thumbnails.js'
import { contentDisposition, sendFile } from './files.js'

const MAX_ZIP_ITEMS = 2000
const LINK_MS = 10 * 60 * 1000

interface AssetRow {
  id: string
  original_name: string
  rel_path: string
  sha256: string
  mime: string
  thumb_status: string
}

interface Filters {
  device?: string
  kind?: string
}

function filterSql(userId: number, { device, kind }: Filters) {
  // The video half of a Live Photo is shown with its photo, not by itself.
  let where = 'a.owner_id = ? AND a.live_parent_id IS NULL'
  const params: (string | number)[] = [userId]
  if (device) {
    where += ' AND a.device_id = ?'
    params.push(Number(device) || 0)
  }
  if (kind === 'photo' || kind === 'video') {
    where += ' AND a.kind = ?'
    params.push(kind)
  }
  return { where, params }
}

export function assetRoutes(app: FastifyInstance, db: Db, dirs: { libraryDir: string; dataDir: string }): void {
  const links = new Map<string, { userId: number; ids: string[]; expires: number }>()
  const owned = (userId: number, id: string) =>
    db.prepare('SELECT * FROM assets WHERE id = ? AND owner_id = ?').get(id, userId) as AssetRow | undefined

  app.get<{ Querystring: Filters }>('/api/timeline', (req) => {
    const { where, params } = filterSql(req.user.id, req.query)
    const days = db
      .prepare(
        `SELECT substr(a.taken_local, 1, 10) AS day, count(*) AS count FROM assets a
         WHERE ${where} GROUP BY day ORDER BY day DESC`,
      )
      .all(...params)
    return { days }
  })

  app.get<{ Querystring: Filters & { month?: string } }>('/api/assets', (req, reply) => {
    const { month } = req.query
    if (!month || !/^\d{4}-\d{2}$/.test(month)) return reply.code(400).send({ error: 'Choose a month' })
    const { where, params } = filterSql(req.user.id, req.query)
    return db
      .prepare(
        `SELECT a.id, a.kind, a.original_name AS name, a.size, a.mime, a.width, a.height, a.duration, a.camera,
           a.taken_local AS takenLocal, a.date_source AS dateSource, a.thumb_status AS thumb, a.source,
           a.possible_duplicate_of AS possibleDuplicateOf, d.name AS device,
           (SELECT v.id FROM assets v WHERE v.live_parent_id = a.id LIMIT 1) AS liveVideoId
         FROM assets a JOIN devices d ON d.id = a.device_id
         WHERE ${where} AND a.taken_local >= ? AND a.taken_local < ?
         ORDER BY a.taken_local DESC, a.id DESC`,
      )
      .all(...params, month, `${month}~`)
  })

  for (const size of ['thumb', 'preview'] as const) {
    app.get<{ Params: { id: string } }>(`/api/assets/:id/${size}`, (req, reply) => {
      const asset = owned(req.user.id, req.params.id)
      if (!asset) return reply.code(404).send({ error: 'Not found' })
      if (asset.thumb_status !== 'ready') {
        return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'The preview is not ready' })
      }
      return sendFile(req, reply, {
        path: thumbPath(dirs.dataDir, asset.id, size),
        mime: 'image/webp',
        etag: `${asset.sha256}-${size}`,
      })
    })
  }

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/assets/:id/original', (req, reply) => {
    const asset = owned(req.user.id, req.params.id)
    if (!asset) return reply.code(404).send({ error: 'Not found' })
    return sendFile(req, reply, {
      path: path.join(dirs.libraryDir, asset.rel_path),
      mime: asset.mime,
      etag: asset.sha256,
      disposition: contentDisposition(req.query.download ? 'attachment' : 'inline', asset.original_name),
    })
  })

  app.post<{ Body: { ids?: unknown } }>('/api/downloads', (req, reply) => {
    const ids = req.body?.ids
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ZIP_ITEMS) {
      return reply.code(400).send({ error: `Choose 1 to ${MAX_ZIP_ITEMS} items` })
    }
    if (!ids.every((id) => typeof id === 'string' && owned(req.user.id, id))) {
      return reply.code(404).send({ error: 'Some items were not found' })
    }
    for (const [token, link] of links) if (link.expires < Date.now()) links.delete(token)
    const token = randomBytes(24).toString('base64url')
    links.set(token, { userId: req.user.id, ids, expires: Date.now() + LINK_MS })
    return { url: `/api/downloads/${token}` }
  })

  app.get<{ Params: { token: string } }>('/api/downloads/:token', (req, reply) => {
    const link = links.get(req.params.token)
    if (!link || link.userId !== req.user.id || link.expires < Date.now()) {
      return reply.code(404).send({ error: 'This download has expired' })
    }
    // Photos and videos are already compressed, so store them as they are.
    const zip = new ZipArchive({ store: true, forceZip64: true })
    const used = new Set<string>()
    const add = (asset: AssetRow) => {
      const ext = path.extname(asset.original_name)
      const stem = path.basename(asset.original_name, ext)
      let name = asset.original_name
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`
      used.add(name.toLowerCase())
      zip.file(path.join(dirs.libraryDir, asset.rel_path), { name })
    }
    for (const id of new Set(link.ids)) {
      const asset = owned(req.user.id, id)
      if (!asset) continue
      add(asset)
      const live = db.prepare('SELECT * FROM assets WHERE live_parent_id = ? AND owner_id = ?').all(id, req.user.id)
      for (const video of live as AssetRow[]) add(video)
    }
    // A missing file must break the download instead of quietly leaving a gap in the ZIP.
    zip.on('warning', (err: Error) => zip.destroy(err))
    reply.raw.on('close', () => zip.destroy())
    void zip.finalize()
    const date = new Date().toISOString().slice(0, 10)
    return reply
      .headers({
        'Content-Type': 'application/zip',
        'Cache-Control': 'no-store',
        'Content-Disposition': contentDisposition('attachment', `self-transfer-${date}.zip`),
      })
      .send(zip)
  })
}
