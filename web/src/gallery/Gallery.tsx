import { useWindowVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { errorText, type Asset, type Device } from '../api'
import { download } from './download'
import { formatTaken, Viewer } from './Viewer'
import { useTimeline, type Day } from './useTimeline'

const GAP = 3
const HEADER = 52
type Row = { type: 'day'; day: Day } | { type: 'items'; day: Day; start: number; count: number }

const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })

function duration(seconds: number): string {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function Tile(props: { asset: Asset | undefined; selecting: boolean; selected: boolean; onClick: () => void }) {
  const { asset, selecting, selected } = props
  if (!asset) return <div className="tile" />
  return (
    <button
      className={`tile ${selected ? 'selected' : ''}`}
      onClick={props.onClick}
      aria-pressed={selecting ? selected : undefined}
      aria-label={`${asset.kind === 'video' ? 'Video' : 'Photo'} ${asset.name}, ${formatTaken(asset)}`}
    >
      {asset.thumb === 'ready' ? (
        <img src={`/api/assets/${asset.id}/thumb`} alt="" loading="lazy" decoding="async" draggable={false} />
      ) : (
        <span className="tile-name">{asset.name}</span>
      )}
      {asset.kind === 'video' && <span className="badge bottom">{asset.duration ? duration(asset.duration) : 'Video'}</span>}
      {asset.liveVideoId && <span className="badge bottom">Live</span>}
      {asset.possibleDuplicateOf && <span className="badge top">Possible duplicate</span>}
    </button>
  )
}

export function Gallery(props: { devices: Device[]; version: number; onUpload: () => void }) {
  const [filters, setFilters] = useState({ device: '', kind: '' })
  const { days, total, error, loadMonth, dayAt, assetAt } = useTimeline(filters, props.version)
  const [open, setOpen] = useState<number | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<ReadonlyMap<string, Asset>>(new Map())
  const [downloadError, setDownloadError] = useState('')
  const grid = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ width: 0, top: 0 })

  useLayoutEffect(() => {
    const el = grid.current
    if (!el) return
    const measure = () => setLayout({ width: el.clientWidth, top: el.offsetTop })
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])

  const columns = Math.max(3, Math.floor(layout.width / 170))
  const cell = (layout.width - GAP * (columns - 1)) / columns
  const rows = useMemo<Row[]>(
    () =>
      (days ?? []).flatMap((day) => [
        { type: 'day' as const, day },
        ...Array.from({ length: Math.ceil(day.count / columns) }, (_, i) => ({
          type: 'items' as const,
          day,
          start: day.start + i * columns,
          count: Math.min(columns, day.count - i * columns),
        })),
      ]),
    [days, columns],
  )
  const virtualizer = useWindowVirtualizer({
    count: rows.length,
    estimateSize: (i) => (rows[i]!.type === 'day' ? HEADER : cell + GAP),
    overscan: 6,
    scrollMargin: layout.top,
  })
  useEffect(() => virtualizer.measure(), [virtualizer, cell, rows])

  const visible = virtualizer.getVirtualItems()
  const neededMonths = new Set(visible.map((v) => rows[v.index]?.day.day.slice(0, 7)))
  if (open !== null) for (const i of [open - 1, open, open + 1]) if (i >= 0 && i < total) neededMonths.add(dayAt(i)?.day.slice(0, 7))
  const needed = [...neededMonths].filter(Boolean).join()
  useEffect(() => {
    if (needed) needed.split(',').forEach((month) => void loadMonth(month))
  }, [needed, loadMonth, days])

  const toggle = (assets: Asset[]) =>
    setSelected((old) => {
      const next = new Map(old)
      const all = assets.every((a) => old.has(a.id))
      for (const a of assets) all ? next.delete(a.id) : next.set(a.id, a)
      return next
    })
  const stopSelecting = () => {
    setSelecting(false)
    setSelected(new Map())
    setDownloadError('')
  }
  const dayAssets = (day: Day) =>
    Array.from({ length: day.count }, (_, i) => assetAt(day.start + i)).filter((a): a is Asset => !!a)
  const filtered = filters.device || filters.kind

  return (
    <main className="gallery">
      <div className="toolbar">
        {selecting ? (
          <>
            <strong>{selected.size} selected</strong>
            <span className="spacer" />
            <button className="primary" disabled={!selected.size} onClick={() => download([...selected.values()]).then(stopSelecting, (err) => setDownloadError(errorText(err)))}>Download</button>
            <button onClick={stopSelecting}>Done</button>
          </>
        ) : (
          <>
            <select aria-label="Phone" value={filters.device} onChange={(e) => setFilters({ ...filters, device: e.target.value })}>
              <option value="">All phones</option>
              {props.devices.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <select aria-label="Type" value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
              <option value="">All types</option>
              <option value="photo">Photos</option>
              <option value="video">Videos</option>
            </select>
            <span className="spacer" />
            <button disabled={!total} onClick={() => setSelecting(true)}>Select</button>
          </>
        )}
      </div>
      {(error || downloadError) && <p className="error page" role="alert">{error || downloadError}</p>}
      {days?.length === 0 && (
        <div className="empty">
          <h1>{filtered ? 'Nothing matches these filters' : 'No photos yet'}</h1>
          {filtered
            ? <button onClick={() => setFilters({ device: '', kind: '' })}>Clear filters</button>
            : <><p>Send some from your iPhone and they will appear here by date.</p><button className="primary" onClick={props.onUpload}>Send to PC</button></>}
        </div>
      )}
      <div ref={grid} style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
        {visible.map((v) => {
          const row = rows[v.index]
          if (!row) return null
          const style = { position: 'absolute' as const, insetInline: 0, top: 0, height: v.size, transform: `translateY(${v.start - layout.top}px)` }
          if (row.type === 'day') {
            return (
              <div key={v.key} className="day" style={style}>
                <h2>{dayLabel(row.day.day)}</h2>
                {selecting && <button className="quiet" onClick={() => toggle(dayAssets(row.day))}>Select day</button>}
              </div>
            )
          }
          return (
            <div key={v.key} className="tiles" style={{ ...style, height: cell, gap: GAP, gridTemplateColumns: `repeat(${columns}, 1fr)` }}>
              {Array.from({ length: row.count }, (_, i) => {
                const index = row.start + i
                const asset = assetAt(index)
                return (
                  <Tile
                    key={asset?.id ?? index}
                    asset={asset}
                    selecting={selecting}
                    selected={!!asset && selected.has(asset.id)}
                    onClick={() => (selecting ? asset && toggle([asset]) : setOpen(index))}
                  />
                )
              })}
            </div>
          )
        })}
      </div>
      {open !== null && <Viewer asset={assetAt(open)} index={open} total={total} onMove={setOpen} onClose={() => setOpen(null)} />}
    </main>
  )
}
