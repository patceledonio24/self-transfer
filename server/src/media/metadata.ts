import { ExifTool } from 'exiftool-vendored'

export interface MediaMetadata {
  width: number | null
  height: number | null
  duration: number | null
  camera: string | null
  /** Wall-clock time where the photo was taken: YYYY-MM-DDTHH:MM:SS */
  takenLocal: string | null
  takenSubsec: string | null
  /** Apple's identifier shared by the two halves of a Live Photo. */
  contentId: string | null
}

export const exiftool = new ExifTool({ maxProcs: 2, taskTimeoutMillis: 60_000 })

const pad = (n: number) => String(n).padStart(2, '0')

export function toLocalString(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

function parseWallClock(value: unknown): string | null {
  const m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(String(value ?? ''))
  if (!m || Number(m[1]) < 1900 || Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[3]) < 1) return null
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`
}

/** MP4 and MOV store CreateDate in UTC; show it in the server's time zone. */
function parseUtc(value: unknown): string | null {
  const wall = parseWallClock(value)
  return wall && Number(wall.slice(0, 4)) > 1970 ? toLocalString(new Date(`${wall}Z`)) : null
}

const number = (value: unknown) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

export async function readMetadata(file: string, kind: 'photo' | 'video'): Promise<MediaMetadata> {
  const tags = (await exiftool.readRaw(file, { readArgs: ['-fast', '-n'] })) as Record<string, unknown>
  const takenLocal =
    kind === 'photo'
      ? (parseWallClock(tags.DateTimeOriginal) ?? parseWallClock(tags.CreateDate))
      : (parseWallClock(tags.CreationDate) ?? parseWallClock(tags.DateTimeOriginal) ?? parseUtc(tags.CreateDate))
  return {
    width: number(tags.ImageWidth),
    height: number(tags.ImageHeight),
    duration: kind === 'video' ? number(tags.Duration) : null,
    camera: tags.Model ? String(tags.Model).slice(0, 100) : null,
    takenLocal,
    takenSubsec: tags.SubSecTimeOriginal != null ? String(tags.SubSecTimeOriginal) : null,
    contentId: tags.ContentIdentifier ? String(tags.ContentIdentifier) : null,
  }
}
