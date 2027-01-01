import { DetailedError, Upload } from 'tus-js-client'
import { api, ApiError } from '../api'

export type ItemStatus =
  | 'queued'
  | 'checking'
  | 'uploading'
  | 'verifying'
  | 'retrying'
  | 'done'
  | 'duplicate'
  | 'failed'
  | 'canceled'

export interface Item {
  id: number
  name: string
  size: number
  status: ItemStatus
  /** Bytes read while checking, or sent while uploading. */
  progress: number
  error: string | null
}

interface Job extends Item {
  file: File | null
  deviceId: number
  sha256: string | null
  attempts: number
  damaged: number
  abort: AbortController | null
}

const PARALLEL = 2
const CHUNK = 16 * 1024 * 1024
const STALLED_MS = 60_000
const ACTIVE: ItemStatus[] = ['checking', 'uploading', 'verifying', 'retrying']
export const isFinished = (s: ItemStatus) => ['done', 'duplicate', 'failed', 'canceled'].includes(s)

/** An error that trying again will not fix. */
class PermanentError extends Error {}
class DamagedError extends Error {}

const aborted = () => new DOMException('Aborted', 'AbortError')

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer)
      window.removeEventListener('online', done)
      document.removeEventListener('visibilitychange', onVisible)
      signal.removeEventListener('abort', done)
      if (signal.aborted) reject(aborted())
      else resolve()
    }
    // Back online or back in Safari: try again now instead of waiting out the delay.
    const onVisible = () => document.visibilityState === 'visible' && done()
    const timer = setTimeout(done, ms)
    window.addEventListener('online', done)
    document.addEventListener('visibilitychange', onVisible)
    signal.addEventListener('abort', done)
    if (signal.aborted) done()
  })
}

function hashFile(file: File, signal: AbortSignal, onProgress: (bytes: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' })
    const finish = (settle: () => void) => {
      worker.terminate()
      signal.removeEventListener('abort', onAbort)
      settle()
    }
    const onAbort = () => finish(() => reject(aborted()))
    signal.addEventListener('abort', onAbort)
    worker.onerror = () => finish(() => reject(new Error('The file check stopped')))
    worker.onmessage = ({ data }) => {
      if (data.progress != null) onProgress(data.progress)
      else if (data.sha256) finish(() => resolve(data.sha256))
      else finish(() => reject(new PermanentError('Safari can no longer read this file. Select it again to continue.')))
    }
    if (signal.aborted) onAbort()
    else worker.postMessage(file)
  })
}

/** Lives outside React, so transfers carry on while you browse the gallery. */
export class Uploader {
  private jobs: Job[] = []
  private listeners = new Set<() => void>()
  private snapshot: { items: Item[]; paused: boolean } = { items: [], paused: false }
  private paused = false
  private nextId = 1
  private notifyTimer: number | undefined

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getSnapshot = () => this.snapshot

  add(files: File[], deviceId: number): void {
    for (const file of files) {
      this.jobs.push({
        id: this.nextId++,
        name: file.name,
        size: file.size,
        status: 'queued',
        progress: 0,
        error: null,
        file,
        deviceId,
        sha256: null,
        attempts: 0,
        damaged: 0,
        abort: null,
      })
    }
    this.pump()
  }

  pause(): void {
    this.paused = true
    for (const job of this.jobs) job.abort?.abort()
    this.notify()
  }

  resume(): void {
    this.paused = false
    this.pump()
  }

  cancel(id: number): void {
    const job = this.jobs.find((j) => j.id === id)
    if (!job || isFinished(job.status)) return
    job.status = 'canceled'
    job.file = null
    job.abort?.abort()
    this.pump()
  }

  cancelAll(): void {
    for (const job of this.jobs) this.cancel(job.id)
  }

  retry(): void {
    for (const job of this.jobs) {
      if (job.status === 'failed' && job.file) Object.assign(job, { status: 'queued', error: null, attempts: 0, damaged: 0 })
    }
    this.pump()
  }

  clearFinished(): void {
    this.jobs = this.jobs.filter((j) => !isFinished(j.status))
    this.notify()
  }

  reset(): void {
    this.cancelAll()
    this.jobs = []
    this.paused = false
    this.notify()
  }

  private notify(): void {
    this.notifyTimer ??= window.setTimeout(() => {
      this.notifyTimer = undefined
      this.snapshot = {
        paused: this.paused,
        items: this.jobs.map(({ id, name, size, status, progress, error }) => ({ id, name, size, status, progress, error })),
      }
      this.listeners.forEach((listener) => listener())
    }, 100)
  }

  private pump(): void {
    while (!this.paused && this.jobs.filter((j) => j.abort).length < PARALLEL) {
      const job = this.jobs.find((j) => j.status === 'queued' && !j.abort)
      if (!job) break
      void this.run(job)
    }
    this.notify()
  }

  private async run(job: Job): Promise<void> {
    const abort = (job.abort = new AbortController())
    const { signal } = abort
    while (job.file && !signal.aborted) {
      try {
        job.error = null
        const status = await this.transfer(job, job.file, signal)
        if (!signal.aborted) Object.assign(job, { status, progress: job.size, file: null })
        break
      } catch (err) {
        if (signal.aborted) break
        if (err instanceof PermanentError || (err instanceof DamagedError && ++job.damaged >= 3)) {
          Object.assign(job, { status: 'failed', error: (err as Error).message })
          break
        }
        if (err instanceof ApiError && err.status === 401) {
          this.paused = true
          break
        }
        const delay = Math.min(30_000, 1000 * 2 ** job.attempts++) * (0.75 + Math.random() / 2)
        Object.assign(job, { status: 'retrying', error: 'Connection lost. Trying again.' })
        this.notify()
        await wait(delay, signal).catch(() => {})
      }
    }
    if (ACTIVE.includes(job.status)) Object.assign(job, { status: 'queued', error: null, progress: 0 })
    job.abort = null
    this.pump()
  }

  private update(job: Job, status: ItemStatus, progress: number): void {
    if (isFinished(job.status)) return
    job.status = status
    job.progress = progress
    this.notify()
  }

  private async transfer(job: Job, file: File, signal: AbortSignal): Promise<'done' | 'duplicate'> {
    if (!job.sha256) {
      this.update(job, 'checking', 0)
      job.sha256 = await hashFile(file, signal, (bytes) => this.update(job, 'checking', bytes))
    }
    const check = await api<{ action: 'duplicate' | 'wait' | 'resume' | 'start'; uploadId?: string }>(
      '/api/transfers/check',
      { body: { sha256: job.sha256, size: file.size }, signal },
    )
    if (check.action === 'duplicate') return 'duplicate'
    const uploadId = check.action === 'wait' ? check.uploadId! : await this.send(job, file, signal, check.uploadId)
    return this.verify(job, uploadId, signal)
  }

  private send(job: Job, file: File, signal: AbortSignal, resumeId?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let stallTimer = 0
      const finish = (settle: () => void) => {
        clearTimeout(stallTimer)
        signal.removeEventListener('abort', onAbort)
        settle()
      }
      const upload = new Upload(file, {
        endpoint: '/api/uploads',
        uploadUrl: resumeId ? `/api/uploads/${resumeId}` : null,
        chunkSize: CHUNK,
        retryDelays: null, // run() retries, and asks the PC for the saved position each time
        storeFingerprintForResuming: false,
        metadata: {
          filename: file.name,
          sha256: job.sha256!,
          deviceId: String(job.deviceId),
          modifiedAt: String(file.lastModified),
        },
        onProgress: (sent) => {
          watchForStall()
          this.update(job, 'uploading', sent)
          if (sent > 0) job.attempts = 0
        },
        onSuccess: () => finish(() => resolve(upload.url!.split('/').pop()!)),
        onError: (err) => finish(() => reject(this.explain(err))),
      })
      const watchForStall = () => {
        clearTimeout(stallTimer)
        stallTimer = window.setTimeout(() => {
          void upload.abort()
          finish(() => reject(new Error('The upload stalled')))
        }, STALLED_MS)
      }
      const onAbort = () => {
        // A canceled file is removed from the PC; a paused one keeps its progress.
        void upload.abort(job.status === 'canceled').catch(() => {})
        finish(() => reject(aborted()))
      }
      signal.addEventListener('abort', onAbort)
      if (signal.aborted) return onAbort()
      watchForStall()
      upload.start()
    })
  }

  private explain(err: Error | DetailedError): Error {
    const res = 'originalResponse' in err ? err.originalResponse : null
    if (!res) return err
    const status = res.getStatus()
    if (status === 401) {
      window.dispatchEvent(new Event('signed-out'))
      return new ApiError(401, 'Sign in again')
    }
    if ([400, 413, 415, 507].includes(status)) {
      return new PermanentError(status === 413 ? 'This file is too large' : res.getBody().trim() || 'The PC refused this file')
    }
    return err
  }

  private async verify(job: Job, uploadId: string, signal: AbortSignal): Promise<'done' | 'duplicate'> {
    this.update(job, 'verifying', job.size)
    for (;;) {
      const { status, error } = await api<{ status: string; error: string | null }>(`/api/transfers/${uploadId}`, { signal })
      if (status === 'done' || status === 'duplicate') return status
      if (status === 'failed') {
        if (error?.includes('intact')) throw new DamagedError('The file kept arriving damaged. Select it again.')
        throw new PermanentError(error ?? 'The PC could not save this file')
      }
      if (status === 'uploading') throw new Error('The PC is missing part of this file')
      await wait(700, signal)
    }
  }
}

export const uploader = new Uploader()
