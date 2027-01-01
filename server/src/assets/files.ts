import fs from 'node:fs'
import type { FastifyReply, FastifyRequest } from 'fastify'

/** Returns the byte range, null to send everything, or 'invalid' for a 416 response. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!m || (!m[1] && !m[2])) return null
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return start >= size || start > end ? 'invalid' : { start, end }
}

export const contentDisposition = (type: 'inline' | 'attachment', name: string) => {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** Streams a file with Range support, which Safari requires for video playback. */
export function sendFile(
  req: FastifyRequest,
  reply: FastifyReply,
  file: { path: string; mime: string; etag: string; disposition?: string },
): FastifyReply {
  let size: number
  try {
    size = fs.statSync(file.path).size
  } catch {
    return reply.code(404).send({ error: 'The file is missing on the PC' })
  }
  const etag = `"${file.etag}"`
  reply.headers({
    'Content-Type': file.mime,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'private, max-age=31536000, immutable',
  })
  if (file.disposition) reply.header('Content-Disposition', file.disposition)
  if (req.headers['if-none-match'] === etag) return reply.code(304).send()

  const ifRange = req.headers['if-range']
  const range = ifRange && ifRange !== etag ? null : parseRange(req.headers.range, size)
  if (range === 'invalid') return reply.code(416).header('Content-Range', `bytes */${size}`).send()
  if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
  reply.header('Content-Length', range ? range.end - range.start + 1 : size)
  return reply.send(fs.createReadStream(file.path, range ?? {}))
}
