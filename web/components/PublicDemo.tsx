import { useCallback, useEffect, useRef, useState } from 'react'
import { changeExercise, currentExercise } from '../public-demo.ts'
import { CustomerChat } from './CustomerChat.tsx'
import { Icon, PublicHeader } from './Identity.tsx'
import { OpsConsole } from './OpsConsole.tsx'

export function DemoEntry() {
  const [enabled, setEnabled] = useState(false)
  const [sandbox, setSandbox] = useState(false)
  const [starting, setStarting] = useState(false)
  const [notice, setNotice] = useState('')
  const pending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/demo/config', { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) return
        const config = await response.json()
        setSandbox(config.sandbox === true)
        setEnabled(config.enabled === true)
      })
      .catch(() => {})
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return
      pending.current = false
      setStarting(false)
    }
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pageshow', restore)
      controller.abort()
    }
  }, [])
  if (!enabled) return null

  async function start() {
    if (pending.current) return
    pending.current = true
    setStarting(true)
    setNotice('')
    try {
      const response = await changeExercise('start', sandbox)
      if (response.ok) {
        location.assign('/demo/ops')
        return
      }
      if (response.status === 404) setEnabled(false)
      else setNotice(sandbox ? 'The sandbox desk is unavailable. Please try again in a minute.' :
        'Offline workspaces are busy. Please try again in a minute.')
    } catch {
      setNotice('Couldn’t open the review workspace. Check your connection and try again.')
    }
    pending.current = false
    setStarting(false)
  }

  return (
    <div className="demo-entry">
      <p className="eyebrow">{sandbox ? 'Hackathon evaluation' : 'Offline verification'}</p>
      <p className="muted-note">{sandbox ? 'TMS sandbox · Use fictional details only.' : 'Sample shipments · External updates disabled'}</p>
      <button className="preview-link"  type="button" disabled={starting} onClick={start}>
        {starting ? 'Opening…' : 'Continue as operator'} <Icon name="arrow" />
      </button>
      {notice && <p className="inline-error" role="status">{notice}</p>}
    </div>
  )
}

export function PublicDemo({ desk }: { desk: boolean }) {
  const [exercise, setExercise] = useState<Awaited<ReturnType<typeof currentExercise>>>()
  const [error, setError] = useState('')
  const [ending, setEnding] = useState(false)
  const [selection, setSelection] = useState<string>()
  const [overview, setOverview] = useState(false)
  const expired = useCallback(() => setExercise(null), [])

  useEffect(() => {
    let live = true
    let checking = false
    let timer: number | undefined
    async function check() {
      if (checking || !live) return
      checking = true
      try {
        const state = await currentExercise()
        if (!live) return
        if (!state) {
          expired()
          return
        }
        setError('')
        setExercise(previous => previous === undefined ? state : previous)
        clearTimeout(timer)
        timer = window.setTimeout(expired, Math.max(0, state.remaining))
      } catch {
        if (live) setError('Couldn’t check your review workspace. Refresh to try again.')
      } finally {
        checking = false
      }
    }
    function visible() { if (!document.hidden) void check() }
    function restored(event: PageTransitionEvent) { if (event.persisted) void check() }
    let channel: BroadcastChannel | undefined
    try {
      channel = new BroadcastChannel('ndr-demo')
      channel.onmessage = () => void check()
    } catch { /* Polling and server checks remain authoritative. */ }
    void check()
    window.addEventListener('pageshow', restored)
    document.addEventListener('visibilitychange', visible)
    return () => {
      live = false
      clearTimeout(timer)
      channel?.close()
      window.removeEventListener('pageshow', restored)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [expired])

  async function end() {
    if (ending) return
    setEnding(true)
    setError('')
    try {
      const response = await changeExercise('end')
      if (!response.ok && response.status !== 401) throw Error()
      try {
        const channel = new BroadcastChannel('ndr-demo')
        channel.postMessage('ended')
        channel.close()
      } catch { /* Other tabs also recheck on focus. */ }
      location.replace('/ops/login')
    } catch {
      setError('Couldn’t confirm the end of this review. Please try again.')
      setEnding(false)
    }
  }

  if (!exercise) return (
    <div className="public-shell">
      <PublicHeader />
      <main className="public-main">
        <h2 role="status">{exercise === null ? 'This review has ended or expired.' : error || 'Opening review workspace…'}</h2>
        <a className="preview-link" href="/">Return home</a>
        {exercise === null && <DemoEntry />}
      </main>
    </div>
  )

  return (
    <div className="demo-workspace">
      <header className="demo-bar">
        <div>{exercise.sandbox ? <strong>TMS sandbox</strong> :
            <><strong>Offline verification</strong> · Sample shipments · External updates disabled</>}
          {!desk && ' · Use fictional details only'}
        </div>
        <nav aria-label="Review controls">
          {!desk &&
            <a href="/demo/ops" target="_blank" rel="noopener" aria-label="Operations desk (new tab)">
              <Icon name="inbox" />Operations desk
            </a>}
          <button type="button" disabled={ending} onClick={end}>{ending ? 'Ending…' : 'End review'}</button>
        </nav>
        {error && <p role="alert" className="inline-error">{error}</p>}
      </header>
      {desk ? <OpsConsole session={null} overview={overview} routeConversationId={selection ?? exercise.id}
        onNavigate={path => {
          const [base, hash] = path.split('#')
          setOverview(hash === 'overview')
          setSelection(base?.split('/').at(3))
        }}
        onSessionExpired={expired} onLoggedOut={expired} /> :
        <CustomerChat demo onNavigate={() => location.assign('/')} />}
    </div>
  )
}
