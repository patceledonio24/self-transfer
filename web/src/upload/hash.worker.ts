import { createSHA256 } from 'hash-wasm'

const CHUNK = 4 * 1024 * 1024

self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  try {
    const hasher = await createSHA256()
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      hasher.update(new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer()))
      self.postMessage({ progress: Math.min(offset + CHUNK, file.size) })
    }
    self.postMessage({ sha256: hasher.digest('hex') })
  } catch {
    self.postMessage({ unreadable: true })
  }
}
