import { useState } from 'react'
import { api, errorText } from '../api'

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <main className="login">
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          setBusy(true)
          try {
            await api('/api/login', { body: { username: form.get('username'), password: form.get('password') } })
            onSignedIn()
          } catch (err) {
            setError(errorText(err))
            setBusy(false)
          }
        }}
      >
        <img src="/icon.svg" alt="" width="56" height="56" />
        <h1>Self Transfer</h1>
        <div className="field">
          <label htmlFor="username">Username</label>
          <input id="username" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" required />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>Sign in</button>
      </form>
    </main>
  )
}
