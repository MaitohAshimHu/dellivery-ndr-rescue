import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { uuidPattern, type OpsSessionInfo } from '../shared/ops.ts'
import { ApiError, getSession } from './api.ts'
import { CustomerChat } from './components/CustomerChat.tsx'
import { OpsConsole } from './components/OpsConsole.tsx'
import { OpsLogin } from './components/OpsLogin.tsx'
import { PublicEntry } from './components/PublicEntry.tsx'
import { SchedulingPreview } from './components/SchedulingPreview.tsx'
import './style.css'

type Route =
  | { kind: 'home' }
  | { kind: 'chat' }
  | { kind: 'preview' }
  | { kind: 'login' }
  | { kind: 'ops'; conversationId: string | null }
  | { kind: 'not_found' }

function parseRoute(pathname: string): Route {
  if (pathname === '/') return { kind: 'home' }
  if (pathname === '/chat') return { kind: 'chat' }
  if (pathname === '/preview') return { kind: 'preview' }
  if (pathname === '/ops/login') return { kind: 'login' }
  if (pathname === '/ops') return { kind: 'ops', conversationId: null }
  const match = /^\/ops\/conversations\/([^/]+)$/.exec(pathname)
  if (match && uuidPattern.test(match[1]!)) return { kind: 'ops', conversationId: match[1]!.toLowerCase() }
  return { kind: 'not_found' }
}

function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname)
  const [session, setSession] = useState<OpsSessionInfo | null>(null)
  const [checkingSession, setCheckingSession] = useState(() => parseRoute(window.location.pathname).kind === 'ops')
  const [loginNotice, setLoginNotice] = useState<string | null>(null)

  const navigate = useCallback((nextPath: string, replace = false) => {
    if (window.location.pathname === nextPath) return
    if (replace) window.history.replaceState(null, '', nextPath)
    else window.history.pushState(null, '', nextPath)
    setPathname(nextPath)
  }, [])

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const route = parseRoute(pathname)

  useEffect(() => {
    if (route.kind === 'chat') document.title = 'Delivery Support — Dellivery'
    else if (route.kind === 'ops' || route.kind === 'login') document.title = 'Dellivery NDR Rescue — Operations Console'
    else document.title = 'Dellivery NDR Rescue'
  }, [route.kind])

  useEffect(() => {
    if (route.kind !== 'ops' || session) return
    const controller = new AbortController()
    setCheckingSession(true)
    getSession(controller.signal)
      .then(info => {
        if (controller.signal.aborted) return
        setSession(info)
        setLoginNotice(null)
      })
      .catch(err => {
        if (controller.signal.aborted) return
        if (err instanceof ApiError && err.kind === 'aborted') return
        if (err instanceof ApiError && err.kind === 'unavailable') {
          setLoginNotice('Authentication service is temporarily unavailable.')
        }
        navigate('/ops/login', true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setCheckingSession(false)
      })
    return () => controller.abort()
  }, [route.kind, session, navigate])

  const handleSignedIn = useCallback((info: OpsSessionInfo) => {
    setSession(info)
    setLoginNotice(null)
    navigate('/ops', true)
  }, [navigate])

  const handleSessionExpired = useCallback(() => {
    setSession(null)
    setLoginNotice('Your session expired or was revoked. Please sign in again.')
    navigate('/ops/login', true)
  }, [navigate])

  const handleLoggedOut = useCallback(() => {
    setSession(null)
    setLoginNotice('You have signed out.')
    navigate('/ops/login', true)
  }, [navigate])

  if (route.kind === 'home') return <PublicEntry onNavigate={navigate} />
  if (route.kind === 'chat') return <CustomerChat onNavigate={navigate} />
  if (route.kind === 'preview') return <SchedulingPreview onNavigate={navigate} />
  if (route.kind === 'login') {
    return <OpsLogin initialNotice={loginNotice} onSignedIn={handleSignedIn} onNavigate={navigate} />
  }
  if (route.kind === 'ops') {
    if (!session || checkingSession) {
      return (
        <div className="public-shell">
          <main className="login-main">
            <p className="status-text" role="status">Verifying operator session…</p>
          </main>
        </div>
      )
    }
    return (
      <OpsConsole
        session={session}
        routeConversationId={route.conversationId}
        onNavigate={navigate}
        onSessionExpired={handleSessionExpired}
        onLoggedOut={handleLoggedOut}
      />
    )
  }

  return (
    <div className="public-shell">
      <main className="login-main">
        <section className="login-card">
          <h1>Page not found</h1>
          <p className="muted-note">Return to the Operations Console home page.</p>
          <a href="/" className="btn btn-primary" onClick={e => { e.preventDefault(); navigate('/') }}>Home</a>
        </section>
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
