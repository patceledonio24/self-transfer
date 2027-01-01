import { useEffect, useRef, useState } from 'react'
import { errorText, formatBytes, type Asset } from '../api'
import { download } from './download'

export function formatTaken(asset: Asset): string {
  return new Date(asset.takenLocal).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })
}

function Media({ asset }: { asset: Asset }) {
  const [failed, setFailed] = useState(false)
  const [live, setLive] = useState(false)
  const preview = `/api/assets/${asset.id}/preview`
  const videoId = asset.kind === 'video' ? asset.id : live ? asset.liveVideoId : null

  return (
    <div className="viewer-media">
      {videoId && !failed ? (
        <video
          key={videoId}
          src={`/api/assets/${videoId}/original`}
          poster={asset.thumb === 'ready' ? preview : undefined}
          controls={!live}
          autoPlay={live}
          playsInline
          preload="metadata"
          onEnded={() => setLive(false)}
          onError={() => setFailed(true)}
        />
      ) : asset.thumb === 'ready' ? (
        <img src={preview} alt={asset.name} draggable={false} />
      ) : (
        <p>{asset.thumb === 'pending' ? 'Preparing the preview' : 'No preview for this file. Download the original to open it.'}</p>
      )}
      {failed && <p className="viewer-note">This browser cannot play the video. Download the original to watch it.</p>}
      {asset.liveVideoId && !live && !failed && (
        <button className="live" onClick={() => setLive(true)}>Play Live Photo</button>
      )}
    </div>
  )
}

export function Viewer(props: { asset: Asset | undefined; index: number; total: number; onMove: (index: number) => void; onClose: () => void }) {
  const { asset, index, total, onMove, onClose } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const touch = useRef<{ x: number; y: number } | null>(null)
  const [info, setInfo] = useState(false)
  const [error, setError] = useState('')
  const move = (step: number) => index + step >= 0 && index + step < total && onMove(index + step)

  useEffect(() => dialog.current?.showModal(), [])

  return (
    <dialog
      ref={dialog}
      className="viewer"
      aria-label="Photo viewer"
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.target instanceof HTMLVideoElement) return
        if (e.key === 'ArrowLeft') move(-1)
        if (e.key === 'ArrowRight') move(1)
      }}
      onTouchStart={(e) => {
        const t = e.touches[0]!
        touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null
      }}
      onTouchEnd={(e) => {
        const from = touch.current
        const t = e.changedTouches[0]!
        touch.current = null
        // Leave pinch zoom and the video timeline alone.
        if (!from || (window.visualViewport?.scale ?? 1) > 1.01 || e.target instanceof HTMLVideoElement) return
        const dx = t.clientX - from.x
        if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(t.clientY - from.y)) move(dx < 0 ? 1 : -1)
      }}
    >
      <header className="viewer-bar">
        <button onClick={() => dialog.current?.close()}>Close</button>
        <span className="viewer-count">{index + 1} of {total}</span>
        <button aria-pressed={info} onClick={() => setInfo(!info)}>Info</button>
        <button disabled={!asset} onClick={() => asset && download([asset]).catch((err) => setError(errorText(err)))}>Download</button>
      </header>
      {asset ? <Media key={asset.id} asset={asset} /> : <div className="viewer-media"><p>Loading</p></div>}
      <button className="viewer-nav previous" aria-label="Previous" disabled={index === 0} onClick={() => move(-1)}>‹</button>
      <button className="viewer-nav next" aria-label="Next" disabled={index === total - 1} onClick={() => move(1)}>›</button>
      {error && <p className="viewer-note" role="alert">{error}</p>}
      {info && asset && (
        <dl className="viewer-info">
          <dt>Name</dt><dd>{asset.name}</dd>
          <dt>Taken</dt><dd>{formatTaken(asset)}{asset.dateSource === 'file' && ' (from the file date)'}</dd>
          <dt>Phone</dt><dd>{asset.device}</dd>
          {asset.camera && <><dt>Camera</dt><dd>{asset.camera}</dd></>}
          {asset.width && <><dt>Dimensions</dt><dd>{asset.width} × {asset.height}</dd></>}
          <dt>Size</dt><dd>{formatBytes(asset.size)}</dd>
          {asset.possibleDuplicateOf && <><dt>Possible duplicate</dt><dd>Another file has the same time, camera and dimensions. iOS may have converted one of them.</dd></>}
        </dl>
      )}
    </dialog>
  )
}
