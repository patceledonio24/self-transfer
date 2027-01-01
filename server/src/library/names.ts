import path from 'node:path'

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i

export const isReservedName = (base: string) => RESERVED.test(base)

/** Folder name that is valid on Windows; empty when nothing usable is left. */
export function toFolderName(name: string): string {
  const folder = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return isReservedName(folder) ? `${folder}-device` : folder
}

/** Keeps the original name wherever Windows allows it, and never lets it leave its folder. */
export function toSafeFilename(name: string): string {
  const clean = (name.split(/[\\/]/).pop() ?? '')
    .normalize('NFC')
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
  const ext = path.extname(clean).slice(0, 12)
  const stem = path.basename(clean, path.extname(clean)).slice(0, 120).replace(/[. ]+$/, '') || 'file'
  return (isReservedName(stem.split('.')[0]!) ? `_${stem}` : stem) + ext
}

const TYPES: Record<string, ['photo' | 'video', string]> = {
  jpg: ['photo', 'image/jpeg'],
  jpeg: ['photo', 'image/jpeg'],
  heic: ['photo', 'image/heic'],
  heif: ['photo', 'image/heif'],
  png: ['photo', 'image/png'],
  gif: ['photo', 'image/gif'],
  webp: ['photo', 'image/webp'],
  avif: ['photo', 'image/avif'],
  tif: ['photo', 'image/tiff'],
  tiff: ['photo', 'image/tiff'],
  dng: ['photo', 'image/x-adobe-dng'],
  mov: ['video', 'video/quicktime'],
  mp4: ['video', 'video/mp4'],
  m4v: ['video', 'video/x-m4v'],
}

/** Only known media types are stored, so the app never serves HTML or SVG from a library. */
export function mediaType(filename: string): { kind: 'photo' | 'video'; mime: string } | null {
  const entry = TYPES[path.extname(filename).slice(1).toLowerCase()]
  return entry ? { kind: entry[0], mime: entry[1] } : null
}
