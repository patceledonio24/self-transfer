export interface User {
  id: number
  username: string
  isAdmin: boolean
}
export interface Device {
  id: number
  name: string
}
export interface Asset {
  id: string
  kind: 'photo' | 'video'
  name: string
  size: number
  mime: string
  width: number | null
  height: number | null
  duration: number | null
  camera: string | null
  takenLocal: string
  dateSource: 'metadata' | 'file'
  thumb: 'pending' | 'ready' | 'failed'
  source: 'upload' | 'usb'
  possibleDuplicateOf: string | null
  device: string
  liveVideoId: string | null
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function api<T>(url: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const post = 'body' in options
  const res = await fetch(url, {
    method: post ? 'POST' : 'GET',
    headers: post ? { 'content-type': 'application/json' } : undefined,
    body: post ? JSON.stringify(options.body ?? {}) : undefined,
    signal: options.signal,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/login') window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(res.status, data?.error ?? 'The PC did not respond as expected')
  }
  return data as T
}

export const errorText = (err: unknown) =>
  err instanceof ApiError ? err.message : 'Cannot reach the PC. Check that it is on and Tailscale is connected.'

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = bytes < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3))
  return `${(bytes / 1000 ** i).toFixed(i > 1 ? 1 : 0)} ${units[i]}`
}
