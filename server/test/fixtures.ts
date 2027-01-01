import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { exiftool } from '../src/media/metadata.js'

export const PASSWORD = 'correct horse battery'
export const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

export async function photo(
  color: string,
  tags: Record<string, string> = {},
  size = { width: 64, height: 48 },
): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'self-transfer-photo-'))
  const file = path.join(dir, 'p.jpg')
  await sharp({ create: { ...size, channels: 3, background: color } }).jpeg().toFile(file)
  if (Object.keys(tags).length) await exiftool.write(file, tags, { writeArgs: ['-overwrite_original'] })
  const data = await fs.readFile(file)
  await fs.rm(dir, { recursive: true })
  return data
}
