import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, errorText, type User } from '../api'

function useForm(submit: (data: FormData) => Promise<string>) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    try {
      setMessage({ ok: true, text: await submit(new FormData(form)) })
      form.reset()
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) })
    }
  }
  return { onSubmit, note: message && <p className={message.ok ? 'hint' : 'error'} role={message.ok ? 'status' : 'alert'}>{message.text}</p> }
}

function ChangePassword() {
  const { onSubmit, note } = useForm(async (data) => {
    await api('/api/me/password', { body: { current: data.get('current'), password: data.get('password') } })
    return 'Password changed. Your other devices were signed out.'
  })
  return (
    <form onSubmit={onSubmit}>
      <h2>Change password</h2>
      <div className="field"><label htmlFor="current">Current password</label><input id="current" name="current" type="password" autoComplete="current-password" required /></div>
      <div className="field"><label htmlFor="new">New password</label><input id="new" name="password" type="password" autoComplete="new-password" minLength={10} required /></div>
      {note}
      <button>Change password</button>
    </form>
  )
}

function Accounts() {
  const [users, setUsers] = useState<User[]>([])
  const refresh = useCallback(() => api<User[]>('/api/admin/users').then(setUsers, () => {}), [])
  useEffect(() => void refresh(), [refresh])
  const create = useForm(async (data) => {
    const user = await api<User>('/api/admin/users', { body: { username: data.get('username'), password: data.get('password') } })
    await refresh()
    return `Created "${user.username}".`
  })
  const reset = useForm(async (data) => {
    await api(`/api/admin/users/${data.get('id')}/password`, { body: { password: data.get('password') } })
    return 'Password reset.'
  })
  return (
    <>
      <form onSubmit={create.onSubmit}>
        <h2>Add a family member</h2>
        <p className="hint">Each person has a private library in the app. Anyone who can use this PC can still open the files on its drive.</p>
        <div className="field"><label htmlFor="member">Username</label><input id="member" name="username" autoCapitalize="none" autoComplete="off" required /></div>
        <div className="field"><label htmlFor="member-password">Password, at least 10 characters</label><input id="member-password" name="password" type="password" autoComplete="new-password" minLength={10} required /></div>
        {create.note}
        <button>Add account</button>
      </form>
      <form onSubmit={reset.onSubmit}>
        <h2>Reset a password</h2>
        <div className="field"><label htmlFor="account">Account</label><select id="account" name="id">{users.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}</select></div>
        <div className="field"><label htmlFor="reset-password">New password</label><input id="reset-password" name="password" type="password" autoComplete="new-password" minLength={10} required /></div>
        {reset.note}
        <button>Reset password</button>
      </form>
    </>
  )
}

interface Report {
  run: null | {
    status: 'running' | 'finished' | 'stopped' | 'failed'
    total: number
    imported: number
    duplicate: number
    unchanged: number
    unsupported: number
    failed: number
    error: string | null
  }
  problems: { path: string; error: string }[]
  unsupported: string[]
}

function UsbImport({ onImported }: { onImported: () => void }) {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const refresh = useCallback(() => api<Report>('/api/admin/import').then(setReport, (err) => setError(errorText(err))), [])
  useEffect(() => void refresh(), [refresh])
  const run = report?.run
  const running = run?.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(refresh, 1500)
    return () => {
      clearInterval(timer)
      onImported()
    }
  }, [running, refresh, onImported])
  const act = (action: 'start' | 'stop') =>
    api(`/api/admin/import/${action}`, { body: {} }).then(() => (setError(''), refresh()), (err) => setError(errorText(err)))
  const processed = run ? run.imported + run.duplicate + run.unchanged + run.unsupported + run.failed : 0

  return (
    <section>
      <h2>USB import</h2>
      <p className="hint">Copy each iPhone's files into <code>username/phone name</code> inside the import folder, then scan. The copies there are never changed.</p>
      {run && (
        <div role="status">
          <p>
            <strong>{{ running: 'Importing', finished: 'Import finished', stopped: 'Import stopped', failed: 'Import failed' }[run.status]}</strong>
            {run.total > 0 && `: ${processed} of ${run.total} files checked`}
          </p>
          {running && <progress value={processed} max={run.total || 1} aria-label="Import progress" />}
          {run.error && <p className="error">{run.error}</p>}
          <p className="hint">{run.imported} imported, {run.duplicate + run.unchanged} already in the library, {run.unsupported} unsupported, {run.failed} failed</p>
        </div>
      )}
      {!!report?.problems.length && <details open><summary>Failed files</summary><ul>{report.problems.map((p) => <li key={p.path}>{p.path}: {p.error}</li>)}</ul></details>}
      {!!report?.unsupported.length && <details><summary>Unsupported files</summary><ul>{report.unsupported.map((p) => <li key={p}>{p}</li>)}</ul></details>}
      {error && <p className="error" role="alert">{error}</p>}
      {running ? <button onClick={() => act('stop')}>Stop</button> : <button onClick={() => act('start')}>Scan import folder</button>}
    </section>
  )
}

export function Settings(props: { user: User; onSignOut: () => void; onImported: () => void }) {
  return (
    <main className="page settings">
      <h1>Settings</h1>
      <section className="row"><span>Signed in as <strong>{props.user.username}</strong></span><span className="spacer" /><button onClick={props.onSignOut}>Sign out</button></section>
      {props.user.isAdmin && <UsbImport onImported={props.onImported} />}
      {props.user.isAdmin && <Accounts />}
      <ChangePassword />
    </main>
  )
}
