import { DemoEntry } from './PublicDemo.tsx'
import { PublicHeader } from './Identity.tsx'
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, loginOperator, watchOperatorSession } from '../api.ts'
import type { OpsSessionInfo } from '../../shared/ops.ts'

export function OpsLogin({
  initialNotice,
  onSignedIn,
}: {
  initialNotice?: string | null
  onSignedIn: (session: OpsSessionInfo) => void
}) {
  const [checking, setChecking] = useState(true)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!checking) return
    return watchOperatorSession({
      invalidate: () => setChecking(true),
      success: onSignedIn,
      reject(error) {
        if (error instanceof ApiError && error.kind === 'unavailable') {
          setError('Authentication service is currently unavailable. Please try again shortly.')
        }
        setChecking(false)
      },
    })
  }, [checking, onSignedIn])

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
      <PublicHeader />
      <main className="login-main">
        <section className="login-card" aria-labelledby="login-heading">
          <p className="eyebrow">Operator access</p>
          <h1 id="login-heading">Sign in</h1>
          <p className="muted-note">
            Use your Dellivery operations account. Hackathon reviewers, see <strong>Test logins</strong> in the README for evaluation-only access.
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
          {!checking && <DemoEntry />}
        </section>
      </main>
    </div>
  )
}
