import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { operatorChatId, reviewCaseId, uuidPattern, type OpsSessionInfo } from '../shared/ops.ts'
import { ApiError, watchOperatorSession } from './api.ts'
import { CustomerChat } from './components/CustomerChat.tsx'
import { OpsConsole } from './components/OpsConsole.tsx'
import { OpsLogin } from './components/OpsLogin.tsx'
import { PublicDemo } from './components/PublicDemo.tsx'
import { PublicEntry } from './components/PublicEntry.tsx'
import { SchedulingPreview } from './components/SchedulingPreview.tsx'
import './style.css'

type Route =
  | { kind: 'home' }
  | { kind: 'demo'; desk: boolean }
  | { kind: 'chat' }
  | { kind: 'sandboxChat'; id: string }
  | { kind: 'preview' }
  | { kind: 'login' }
  | { kind: 'ops'; conversationId: string | null }
  | { kind: 'not_found' }

function parseRoute(pathname: string): Route {
  const id = operatorChatId(pathname)
  if (id) return { kind: 'sandboxChat', id }
  if (reviewCaseId(pathname) || pathname === '/demo/chat' || pathname === '/demo/ops') return { kind: 'demo', desk: pathname === '/demo/ops' }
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
  const [location, setLocation] = useState(() => window.location.pathname + window.location.hash)
  const [pathname = '/', hash] = location.split('#')
  const [session, setSession] = useState<OpsSessionInfo | null>(null)
  const [sessionGeneration, setSessionGeneration] = useState(0)
  const [loginNotice, setLoginNotice] = useState<string | null>(null)

  const navigate = useCallback((nextPath: string, replace = false) => {
    if (window.location.pathname + window.location.hash === nextPath) return
    if (replace) window.history.replaceState(null, '', nextPath)
    else window.history.pushState(null, '', nextPath)
    setLocation(nextPath)
  }, [])

  useEffect(() => {
    const onPop = () => setLocation(window.location.pathname + window.location.hash)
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
    if (route.kind === 'sandboxChat') {
      return watchOperatorSession({
        checkImmediately: false,
        invalidate: () => setSessionGeneration(value => value + 1),
        success: () => {},
        reject: () => window.location.replace('/ops/login'),
      })
    }
    if (route.kind !== 'ops') return
    // Keep one watcher for the entire desk, including conversation navigation.
    return watchOperatorSession({
      checkImmediately: !session,
      invalidate() {
        setSession(null)
        // Remount even if a fast recheck returns the same identity in one render.
        setSessionGeneration(value => value + 1)
      },
      success(info) {
        setSession(info)
        setLoginNotice(null)
      },
      reject(error) {
        if (error instanceof ApiError && error.kind === 'unavailable') {
          setLoginNotice('Authentication service is temporarily unavailable.')
        }
        navigate('/ops/login', true)
      },
    })
  }, [route.kind, navigate])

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

  if (route.kind === 'sandboxChat') return (
    <div className="demo-workspace">
      <header className="demo-bar"><strong>TMS sandbox</strong> Use fictional details only.
        <a href={'/ops/conversations/' + route.id}>Operations console</a>
      </header>
      <CustomerChat key={route.id + sessionGeneration} staff onNavigate={() => window.location.assign('/ops')} />
    </div>
  )
  if (route.kind === 'demo') return <PublicDemo desk={route.desk} />
  if (route.kind === 'home') return <PublicEntry />
  if (route.kind === 'chat') return <CustomerChat onNavigate={navigate} />
  if (route.kind === 'preview') return <SchedulingPreview />
  if (route.kind === 'login') {
    return <OpsLogin initialNotice={loginNotice} onSignedIn={handleSignedIn} />
  }
  if (route.kind === 'ops') {
    if (!session) {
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
        key={JSON.stringify([sessionGeneration, session.tenant_id, session.operator_id])}
        overview={hash === 'overview'}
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
