import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, getSession, loginOperator } from '../api.ts'
import type { OpsSessionInfo } from '../../shared/ops.ts'

export function OpsLogin({
  initialNotice,
  onSignedIn,
  onNavigate,
}: {
  initialNotice?: string | null
  onSignedIn: (session: OpsSessionInfo) => void
  onNavigate: (path: string) => void
}) {
  const [checking, setChecking] = useState(true)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    getSession(controller.signal)
      .then(session => onSignedIn(session))
      .catch(err => {
        if (err instanceof ApiError && err.kind === 'aborted') return
        if (err instanceof ApiError && err.kind === 'unavailable') {
          setError('Authentication service is currently unavailable. Check server configuration and database health.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecking(false)
      })
    return () => controller.abort()
  }, [onSignedIn])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    try {
      const session = await loginOperator(username.trim(), password)
      setPassword('')
      onSignedIn(session)
    } catch (err) {
      setPassword('')
      if (err instanceof ApiError) {
        if (err.kind === 'invalid_credentials') {
          setError('Invalid username or password.')
        } else if (err.kind === 'rate_limited') {
          const wait = err.retryAfterSeconds ? ` Wait about ${err.retryAfterSeconds} seconds before retrying.` : ''
          setError(`Too many sign-in attempts.${wait}`)
        } else if (err.kind === 'origin_denied') {
          setError('Sign-in request was rejected due to origin mismatch. Open the console from its configured address.')
        } else if (err.kind === 'invalid_input') {
          setError('Enter a valid operator username and password.')
        } else if (err.kind === 'network') {
          setError('Unable to reach the server. Check your connection and retry.')
        } else {
          setError('Authentication is currently unavailable. Try again shortly.')
        }
      } else {
        setError('Authentication is currently unavailable. Try again shortly.')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="public-shell">
      <header className="site-header">
        <div className="site-header-inner">
          <div className="brand-lockup">
            <span className="brand-mark" aria-hidden="true">D</span>
            <a href="/" className="brand-title" onClick={e => { e.preventDefault(); onNavigate('/') }}>
              Dellivery NDR Rescue
            </a>
            <span className="brand-divider">Operations Console</span>
          </div>
          <a href="/" className="btn btn-secondary btn-sm" onClick={e => { e.preventDefault(); onNavigate('/') }}>
            Overview
          </a>
        </div>
      </header>
      <main className="login-main">
        <section className="login-card" aria-labelledby="login-heading">
          <p className="eyebrow">Operator access</p>
          <h1 id="login-heading">Sign in</h1>
          <p className="muted-note">
            Use your provisioned demo desk account. Access is scoped to your assigned tenant.
          </p>

          {initialNotice && (
            <div className="banner banner-warning" role="status">
              {initialNotice}
            </div>
          )}

          {checking ? (
            <p className="status-text" role="status">Checking existing session…</p>
          ) : (
            <form onSubmit={submit} className="login-form" noValidate>
              <div className="field">
                <label htmlFor="ops-username">Username</label>
                <input
                  id="ops-username"
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  value={username}
                  disabled={busy}
                  onChange={e => setUsername(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="ops-password">Password</label>
                <input
                  id="ops-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  disabled={busy}
                  onChange={e => setPassword(e.target.value)}
                />
              </div>
              {error && (
                <div className="banner banner-danger" role="alert">
                  {error}
                </div>
              )}
              <button type="submit" className="btn btn-primary btn-block" disabled={busy || !username.trim() || !password}>
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          )}
        </section>
      </main>
    </div>
  )
}
