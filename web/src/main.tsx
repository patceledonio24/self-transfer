import { StrictMode, useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { api, ApiError, errorText, type Device, type User } from './api'
import { Login } from './auth/Login'
import { Settings } from './auth/Settings'
import { Gallery } from './gallery/Gallery'
import { uploader } from './upload/uploader'
import { UploadPage, useUploads } from './upload/UploadPage'
import './styles.css'

type Tab = 'photos' | 'upload' | 'settings'
const TABS: [Tab, string][] = [['photos', 'Photos'], ['upload', 'Send'], ['settings', 'Settings']]
// Remembers whose uploads are on screen, so they can continue after signing in again.
let uploadOwner: number | null = null

function App() {
  const [me, setMe] = useState<{ user: User; devices: Device[] } | null | undefined>(undefined)
  const [error, setError] = useState('')
  const [tab, setTab] = useState<Tab>('photos')
  const [version, setVersion] = useState(0)
  const { items } = useUploads()
  const left = items.filter((i) => !['done', 'duplicate', 'failed', 'canceled'].includes(i.status)).length
  const done = items.filter((i) => i.status === 'done').length

  const load = useCallback(async () => {
    try {
      const data = await api<{ user: User; devices: Device[] }>('/api/me')
      if (uploadOwner !== data.user.id) uploader.reset()
      uploadOwner = data.user.id
      setMe(data)
      setError('')
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setMe(null)
      else setError(errorText(err))
    }
  }, [])
  const refreshPhotos = useCallback(() => setVersion((v) => v + 1), [])

  useEffect(() => {
    const signedOut = () => {
      uploader.pause()
      setMe(null)
    }
    window.addEventListener('signed-out', signedOut)
    void load()
    return () => window.removeEventListener('signed-out', signedOut)
  }, [load])

  // Show new arrivals in the gallery once a burst of uploads settles.
  useEffect(() => {
    if (!done) return
    const timer = setTimeout(refreshPhotos, 1500)
    return () => clearTimeout(timer)
  }, [done, refreshPhotos])

  useEffect(() => {
    if (!left) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [left])

  if (me === null) return <Login onSignedIn={load} />
  if (!me) return <main className="empty">{error ? <><p role="alert">{error}</p><button onClick={load}>Try again</button></> : <p>Loading</p>}</main>

  const signOut = async () => {
    if (left && !confirm('Uploads are still running. Sign out and stop them?')) return
    uploader.reset()
    uploadOwner = null
    await api('/api/logout', { body: {} }).catch(() => {})
    setMe(null)
    setTab('photos')
  }
  return (
    <>
      <nav aria-label="Main">
        {TABS.map(([id, label]) => (
          <button key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => { setTab(id); window.scrollTo(0, 0) }}>
            {label}{id === 'upload' && left > 0 && <span className="count">{left}</span>}
          </button>
        ))}
      </nav>
      {tab === 'photos' && <Gallery devices={me.devices} version={version} onUpload={() => setTab('upload')} />}
      {tab === 'upload' && <UploadPage devices={me.devices} refreshDevices={load} />}
      {tab === 'settings' && <Settings user={me.user} onSignOut={signOut} onImported={refreshPhotos} />}
    </>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
