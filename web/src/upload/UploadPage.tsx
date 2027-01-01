import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { api, errorText, formatBytes, type Device } from '../api'
import { isFinished, uploader, type Item, type ItemStatus } from './uploader'

const LABELS: Record<ItemStatus, string> = {
  queued: 'Waiting',
  checking: 'Checking',
  uploading: 'Uploading',
  verifying: 'Verifying on PC',
  retrying: 'Reconnecting',
  done: 'Verified on PC',
  duplicate: 'Already on PC',
  failed: 'Failed',
  canceled: 'Canceled',
}
const ORDER: ItemStatus[] = ['uploading', 'verifying', 'checking', 'retrying', 'failed', 'queued', 'done', 'duplicate', 'canceled']
const SHOWN = 100
const BATCH = 200

/** Keeps the screen on during a transfer, because iOS pauses Safari when it locks. */
function useWakeLock(active: boolean): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let stopped = false
    const request = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        lock = await navigator.wakeLock.request('screen')
        if (stopped) return void lock.release()
        setHeld(true)
        lock.addEventListener('release', () => setHeld(false))
      } catch {
        setHeld(false)
      }
    }
    void request()
    document.addEventListener('visibilitychange', request)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', request)
      void lock?.release()
      setHeld(false)
    }
  }, [active])
  return held
}

export function useUploads() {
  return useSyncExternalStore(uploader.subscribe, uploader.getSnapshot)
}

function DevicePicker(props: { devices: Device[]; value: number | null; onChange: (id: number) => void; onAdded: () => Promise<void> }) {
  const [adding, setAdding] = useState(!props.devices.length)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const suggestions = ['iPhone 16 Pro Max', 'iPhone 12 Pro Max'].filter((s) => !props.devices.some((d) => d.name === s))

  const save = async (deviceName: string) => {
    try {
      const device = await api<Device>('/api/devices', { body: { name: deviceName } })
      await props.onAdded()
      props.onChange(device.id)
      setAdding(false)
      setName('')
      setError('')
    } catch (err) {
      setError(errorText(err))
    }
  }

  if (!adding) {
    return (
      <div className="field">
        <label htmlFor="device">This phone</label>
        <div className="row">
          <select id="device" value={props.value ?? ''} onChange={(e) => props.onChange(Number(e.target.value))}>
            {props.value === null && <option value="">Choose a phone</option>}
            {props.devices.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <button type="button" className="quiet" onClick={() => setAdding(true)}>Add phone</button>
        </div>
      </div>
    )
  }
  return (
    <form className="field" onSubmit={(e) => { e.preventDefault(); void save(name) }}>
      <label htmlFor="device-name">Name this phone</label>
      <div className="row">
        <input id="device-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="iPhone 16 Pro Max" maxLength={60} required />
        <button type="submit">Save</button>
        {props.devices.length > 0 && <button type="button" className="quiet" onClick={() => setAdding(false)}>Back</button>}
      </div>
      {suggestions.length > 0 && (
        <div className="row wrap">
          {suggestions.map((s) => <button type="button" className="chip" key={s} onClick={() => void save(s)}>{s}</button>)}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  )
}

function ItemRow({ item }: { item: Item }) {
  const active = ['checking', 'uploading'].includes(item.status)
  return (
    <li className="item">
      <div className="item-text">
        <span className="item-name">{item.name}</span>
        <span className={`item-status ${item.status}`}>
          {item.status === 'failed' ? item.error : LABELS[item.status]}
          {item.status === 'uploading' && ` ${formatBytes(item.progress)} of ${formatBytes(item.size)}`}
        </span>
        {active && <progress value={item.progress} max={item.size} aria-label={`${LABELS[item.status]} ${item.name}`} />}
      </div>
      {!isFinished(item.status) && (
        <button className="quiet" onClick={() => uploader.cancel(item.id)} aria-label={`Cancel ${item.name}`}>Cancel</button>
      )}
    </li>
  )
}

export function UploadPage(props: { devices: Device[]; refreshDevices: () => Promise<void> }) {
  const { items, paused } = useUploads()
  const [deviceId, setDeviceId] = useState<number | null>(() => {
    const saved = Number(localStorage.getItem('device'))
    return props.devices.some((d) => d.id === saved) ? saved : props.devices.length === 1 ? props.devices[0]!.id : null
  })
  const chooseDevice = (id: number) => {
    setDeviceId(id)
    localStorage.setItem('device', String(id))
  }

  const stats = useMemo(() => {
    const count = (...statuses: ItemStatus[]) => items.filter((i) => statuses.includes(i.status)).length
    const counted = items.filter((i) => i.status !== 'canceled' && i.status !== 'failed')
    const sent = (i: Item) => (isFinished(i.status) ? i.size : ['uploading', 'verifying'].includes(i.status) ? i.progress : 0)
    return {
      total: counted.reduce((n, i) => n + i.size, 0),
      sent: counted.reduce((n, i) => n + sent(i), 0),
      left: items.filter((i) => !isFinished(i.status)).length,
      done: count('done'),
      duplicate: count('duplicate'),
      failed: count('failed'),
    }
  }, [items])
  const working = stats.left > 0 && !paused
  const awake = useWakeLock(working)
  const converted = items.filter((i) => /^IMG_\d+\.jpe?g$/i.test(i.name)).length
  const shown = useMemo(
    () => [...items].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.id - b.id).slice(0, SHOWN),
    [items],
  )

  return (
    <main className="page">
      <h1>Send to PC</h1>
      <DevicePicker devices={props.devices} value={deviceId} onChange={chooseDevice} onAdded={props.refreshDevices} />

      <div className="picker">
        <label className={`button primary ${deviceId ? '' : 'disabled'}`}>
          Choose photos and videos
          <input
            type="file"
            multiple
            accept="image/*,video/*,image/heic,image/heif,.heic,.heif,.dng"
            disabled={!deviceId}
            onChange={(e) => {
              uploader.add([...(e.target.files ?? [])], deviceId!)
              e.target.value = ''
            }}
          />
        </label>
        <p className="hint">
          To send originals, tap <strong>Options</strong> in the photo picker and choose <strong>Current</strong>. Send up
          to about {BATCH} items at a time.
        </p>
      </div>

      {items.length > 0 && (
        <section aria-label="Transfer progress">
          <div className="summary" role="status">
            <strong>
              {stats.left ? (paused ? `Paused, ${stats.left} left` : `${stats.left} left`) : stats.failed ? 'Finished with problems' : 'All done'}
            </strong>
            <span>{formatBytes(stats.sent)} of {formatBytes(stats.total)}</span>
          </div>
          <progress className="overall" value={stats.sent} max={stats.total || 1} aria-label="Overall progress" />
          <p className="hint">
            {stats.done} verified, {stats.duplicate} already on PC{stats.failed > 0 && `, ${stats.failed} failed`}
          </p>
          {working && (
            <p className="notice">
              Keep this page open until the transfer finishes.
              {awake ? ' The screen will stay on.' : ' Keep the screen on too: iOS pauses uploads when it locks.'}
            </p>
          )}
          {converted > 0 && (
            <p className="notice">
              {converted} {converted === 1 ? 'photo' : 'photos'} arrived as JPEG. If your iPhone shows {converted === 1 ? 'it' : 'them'} as
              HEIC, iOS converted {converted === 1 ? 'it' : 'them'}. Choose Options, then Current, next time.
            </p>
          )}
          <div className="row wrap">
            {stats.left > 0 && (paused
              ? <button onClick={() => uploader.resume()}>Resume</button>
              : <button onClick={() => uploader.pause()}>Pause</button>)}
            {stats.failed > 0 && <button onClick={() => uploader.retry()}>Retry failed</button>}
            {stats.left > 0 && <button className="quiet" onClick={() => confirm('Cancel all remaining uploads?') && uploader.cancelAll()}>Cancel all</button>}
            {items.length > stats.left && <button className="quiet" onClick={() => uploader.clearFinished()}>Clear finished</button>}
          </div>
          <ul className="items">{shown.map((item) => <ItemRow key={item.id} item={item} />)}</ul>
          {items.length > SHOWN && <p className="hint">And {items.length - SHOWN} more</p>}
        </section>
      )}
    </main>
  )
}
