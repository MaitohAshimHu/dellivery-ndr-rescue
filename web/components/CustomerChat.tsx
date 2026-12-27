import { Mark } from './Identity.tsx'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  customerGrantPattern,
  customerJsonMaxBytes,
  customerMessageMaxLength,
  defaultCustomerMessagesLimit,
  type CustomerMessage,
} from '../../shared/customer.ts'
import {
  CustomerApiError,
  exchangeCustomerGrant,
  getCustomerHistory,
  logoutCustomer,
  sendCustomerMessage,
  sendCustomerStop,
} from '../customer-api.ts'
import {
  customerSenderLabel,
  customerStateLabel,
  customerSupportLabel,
  draftValidationMessage,
  getCustomerCopy,
  reconciliationMessage,
  type CustomerUiLanguage,
} from '../customer-i18n.ts'
import {
  applyHistoryPage,
  replyView, type PendingReply,
  computeAnchoredScrollTop,
  computePollDelayMs,
  computeVisibilityResumeAction,
  customerIdleThresholdMs,
  customerMaxCatchUpPages,
  emptyCustomerTimelineState,
  formatCustomerClock,
  formatCustomerDayLabel,
  formatCustomerTimestamp,
  isLikelyStopPhrase,
  istDateKey,
  measureMessageJsonBytes,
  newMessagesForAnnouncement,
  reconcileUncertainSend,
  shouldGroupMessages,
  validateCustomerDraft,
  type CustomerTimelineState,
  type ReconciliationResult,
} from '../customer-state.ts'
import { CustomerAccess } from './CustomerAccess.tsx'

type ViewMode = 'access' | 'chat' | 'stopped'

type UncertainSendState = {
  baselineSeq: string | null
  draftSnapshot: string
  reconciling: boolean
  outcome: ReconciliationResult | null
  reconcileFailed: boolean
}

type AccessNoticeKey =
  | ''
  | 'expired'
  | 'changed'
  | 'changed_logout'
  | 'signed_out'
  | 'sign_out_unconfirmed'
  | 'stop_or_expired'

function resolveNoticeText(copy: ReturnType<typeof getCustomerCopy>, key: AccessNoticeKey): string {
  switch (key) {
    case 'expired': return copy.noticeExpired
    case 'changed': return copy.noticeChanged
    case 'changed_logout': return copy.noticeChangedLogout
    case 'signed_out': return copy.noticeSignedOut
    case 'sign_out_unconfirmed': return copy.noticeSignOutUnconfirmed
    case 'stop_or_expired': return copy.noticeStopOrExpired
    default: return ''
  }
}

export function CustomerChat({ onNavigate, demo = false, staff = false }: {
  demo?: boolean
  staff?: boolean
  onNavigate: (path: string) => void
}) {
  const [view, setView] = useState<ViewMode>('access')
  const [fallbackLanguage, setFallbackLanguage] = useState<CustomerUiLanguage>('en')
  const [checking, setChecking] = useState(true)
  const [bootstrapError, setBootstrapError] = useState('')
  const [accessNoticeKey, setAccessNoticeKey] = useState<AccessNoticeKey>('')
  const [accessError, setAccessError] = useState('')
  const [exchanging, setExchanging] = useState(false)

  const [timeline, setTimeline] = useState<CustomerTimelineState>(emptyCustomerTimelineState)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [olderError, setOlderError] = useState('')
  const [pollError, setPollError] = useState('')
  const [connectionState, setConnectionState] = useState<'live' | 'reconnecting' | 'paused'>('live')

  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<PendingReply | null>(null)
  const pendingRef = useRef<PendingReply | null>(null)
  const cancelReply = useCallback(() => {
    pendingRef.current = null
    setPending(null)
  }, [])
  const visible = replyView(timeline, pending, performance.now())
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [sendNotice, setSendNotice] = useState('')
  const [uncertainSend, setUncertainSend] = useState<UncertainSendState | null>(null)
  const [rateLimitUntil, setRateLimitUntil] = useState<number>(0)
  const [rateLimitSeconds, setRateLimitSeconds] = useState<number>(0)

  const [stopping, setStopping] = useState(false)
  const [stopUncertain, setStopUncertain] = useState(false)
  const [stopError, setStopError] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)

  const [newBelow, setNewBelow] = useState(false)
  const [announcement, setAnnouncement] = useState('')

  const activeLanguage: CustomerUiLanguage = timeline.language ?? fallbackLanguage
  const copy = getCustomerCopy(activeLanguage)

  const epochRef = useRef(0)
  const historyReqIdRef = useRef(0)
  const olderReqIdRef = useRef(0)
  const bindingRef = useRef<string | null>(null)
  const timelineRef = useRef<CustomerTimelineState>(timeline)
  const historyAbortRef = useRef<AbortController | null>(null)
  const olderAbortRef = useRef<AbortController | null>(null)
  const writeAbortRef = useRef<AbortController | null>(null)
  const historyInFlightRef = useRef(false)
  const olderInFlightRef = useRef(false)
  const sendInFlightRef = useRef(false)
  const stopInFlightRef = useRef(false)
  const logoutInFlightRef = useRef(false)
  const exchangeInFlightRef = useRef(false)
  const unmountedRef = useRef(false)
  const lastActivityRef = useRef(Date.now())
  const errorStreakRef = useRef(0)
  const retryAfterRef = useRef<number | undefined>(undefined)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const deferredReconcileRef = useRef<UncertainSendState | null>(null)
  const deferredReconcileDueAtRef = useRef<number>(0)
  const schedulePollRef = useRef<(() => void) | null>(null)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const stickBottomRef = useRef(true)
  const prependAnchorRef = useRef<{ seq: string; offsetTop: number; fallbackHeight: number; fallbackTop: number } | null>(null)
  const lastConvRef = useRef<string | null>(null)
  const lastFirstSeqRef = useRef<string | null>(null)
  const lastLastSeqRef = useRef<string | null>(null)

  timelineRef.current = timeline

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const clearReconcileTimer = useCallback(() => {
    if (reconcileTimerRef.current !== null) {
      clearTimeout(reconcileTimerRef.current)
      reconcileTimerRef.current = null
    }
  }, [])

  const abortAllAndInvalidate = useCallback(() => {
    cancelReply()
    epochRef.current += 1
    historyReqIdRef.current += 1
    olderReqIdRef.current += 1
    clearPollTimer()
    clearReconcileTimer()
    deferredReconcileRef.current = null
    deferredReconcileDueAtRef.current = 0
    historyAbortRef.current?.abort()
    olderAbortRef.current?.abort()
    writeAbortRef.current?.abort()
    historyAbortRef.current = null
    olderAbortRef.current = null
    writeAbortRef.current = null
    historyInFlightRef.current = false
    olderInFlightRef.current = false
    sendInFlightRef.current = false
    stopInFlightRef.current = false
    logoutInFlightRef.current = false
    exchangeInFlightRef.current = false
  }, [clearPollTimer, clearReconcileTimer, cancelReply])

  const wipeSession = useCallback((target: ViewMode, noticeKey: AccessNoticeKey = '') => {
    abortAllAndInvalidate()
    bindingRef.current = null
    errorStreakRef.current = 0
    retryAfterRef.current = undefined
    const empty = emptyCustomerTimelineState()
    timelineRef.current = empty
    setTimeline(empty)
    if (noticeKey === 'signed_out' || noticeKey === 'changed_logout' || noticeKey === 'sign_out_unconfirmed') {
      setFallbackLanguage('en')
    }
    setDraft('')
    setSending(false)
    setStopping(false)
    setLoggingOut(false)
    setExchanging(false)
    setLoadingOlder(false)
    setOlderError('')
    setPollError('')
    setSendError('')
    setSendNotice('')
    setUncertainSend(null)
    setStopUncertain(false)
    setStopError('')
    setRateLimitUntil(0)
    setRateLimitSeconds(0)
    setNewBelow(false)
    setAnnouncement('')
    setAccessError('')
    setBootstrapError('')
    setConnectionState('live')
    setAccessNoticeKey(noticeKey)
    setChecking(false)
    stickBottomRef.current = true
    prependAnchorRef.current = null
    setView(target)
  }, [abortAllAndInvalidate])

  const announceAdded = useCallback((prevNewest: string | null, added: CustomerMessage[]) => {
    const shown = replyView(timelineRef.current, pendingRef.current, performance.now())
    const fresh = newMessagesForAnnouncement(prevNewest, added).filter(m => shown.messages.includes(m))
    if (fresh.length === 0) return
    const latest = fresh.at(-1)!
    const langCopy = getCustomerCopy(timelineRef.current.language ?? fallbackLanguage)
    const sender = customerSenderLabel(langCopy, latest.sender)
    const body = latest.retention === 'expired'
      ? langCopy.retentionExpired
      : latest.retention === 'unavailable'
        ? langCopy.retentionUnavailable
        : (latest.text ?? '').slice(0, 180)
    // Toggle trailing zero-width space only if identical text arrives sequentially? No—use distinct count.
    setAnnouncement(`${langCopy.announcementPrefix(sender)}${body}`)
  }, [fallbackLanguage])

  useLayoutEffect(() => {
    if (!pending) return
    if (timeline.conversationId !== pending.binding || pollError) {
      cancelReply()
      return
    }
    if (timeline.support === 'human' || timeline.support === 'waiting' || timeline.state === 'processing') {
      if (!sending || !visible.optimistic) cancelReply()
      return
    }
    const delay = pending.revealAt - performance.now()
    if (delay <= 0 && sending && visible.typing) return
    const timer = window.setTimeout(() => {
      if (pendingRef.current !== pending) return
      const current = timelineRef.current
      const before = replyView(current, pending, pending.revealAt - 1)
      if (sending && before.typing && before.messages === current.messages) return
      cancelReply()
      if (before.messages !== current.messages)
        announceAdded(pending.baseline, current.messages.slice(before.messages.length))
    }, Math.max(0, delay))
    return () => window.clearTimeout(timer)
  }, [pending, timeline, sending, visible.typing, visible.optimistic, pollError, cancelReply, announceAdded])

  const handleSessionBoundaryError = useCallback((
    err: CustomerApiError,
    stopHint = false,
    unauthorizedNotice: AccessNoticeKey = 'expired',
  ) => {
    if (err.kind === 'conversation_changed') {
      wipeSession('access', 'changed')
      return true
    }
    if (err.kind === 'unauthorized') {
      if (stopHint) wipeSession('stopped')
      else wipeSession('access', unauthorizedNotice)
      return true
    }
    return false
  }, [wipeSession])

  const runBoundFetch = useCallback(async (
    binding: string,
    epoch: number,
    options: {
      mode: 'incremental' | 'recent_refresh'
      overrideAfterSeq?: string | null
      supersede?: boolean
      stopHintOn401?: boolean
      unauthorizedNotice?: AccessNoticeKey
      silent?: boolean
    },
  ): Promise<'ok' | 'stopped' | 'error'> => {
    if (unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) {
      return 'stopped'
    }
    if (historyInFlightRef.current && !options.supersede) return 'ok'
    if (options.supersede) historyAbortRef.current?.abort()
    const reqId = ++historyReqIdRef.current
    const controller = new AbortController()
    historyAbortRef.current = controller
    historyInFlightRef.current = true
    let effectiveMode = options.mode
    let closedFromOpen = false
    let cursor = options.overrideAfterSeq !== undefined ? options.overrideAfterSeq : timelineRef.current.newestSeq
    if (effectiveMode === 'incremental' && cursor === null) effectiveMode = 'recent_refresh'

    const isStillCurrent = () =>
      !unmountedRef.current &&
      epoch === epochRef.current &&
      reqId === historyReqIdRef.current &&
      bindingRef.current === binding

    try {
      if (effectiveMode === 'recent_refresh') {
        const page = await getCustomerHistory({ binding, limit: defaultCustomerMessagesLimit }, controller.signal)
        if (!isStillCurrent()) return 'stopped'
        const prevNewest = timelineRef.current.newestSeq
        const applied = applyHistoryPage(timelineRef.current, page, 'recent_refresh')
        if (!applied.ok) {
          wipeSession('access', 'changed')
          return 'stopped'
        }
        timelineRef.current = applied.state
        setTimeline(applied.state)
        if (applied.state.language) setFallbackLanguage(applied.state.language)
        if (!options.silent || applied.added.length > 0) announceAdded(prevNewest, applied.added)
        setPollError('')
        errorStreakRef.current = 0
        retryAfterRef.current = undefined
        setConnectionState(document.hidden ? 'paused' : 'live')
        return 'ok'
      }

      let pages = 0
      let currentCursor = cursor!
      while (pages < customerMaxCatchUpPages) {
        const page = await getCustomerHistory(
          { binding, after_seq: currentCursor, limit: defaultCustomerMessagesLimit },
          controller.signal,
        )
        if (!isStillCurrent()) return 'stopped'
        const prevState = timelineRef.current.state
        const prevNewest = timelineRef.current.newestSeq
        const applied = applyHistoryPage(timelineRef.current, page, 'incremental')
        if (!applied.ok) {
          wipeSession('access', 'changed')
          return 'stopped'
        }
        timelineRef.current = applied.state
        setTimeline(applied.state)
        if (applied.state.language) setFallbackLanguage(applied.state.language)
        announceAdded(prevNewest, applied.added)
        if (prevState !== null && prevState !== 'closed' && applied.state.state === 'closed') {
          closedFromOpen = true
        }
        pages++
        const nextNewest = applied.state.newestSeq
        const progressed = nextNewest !== null && (prevNewest === null || BigInt(nextNewest) > BigInt(prevNewest))
        if (!page.has_more || !nextNewest || !progressed) break
        currentCursor = nextNewest
      }

      // On ordinary closure, always refresh the recent page once so any verified terminal receipt is visible.
      if (closedFromOpen && isStillCurrent()) {
        const recent = await getCustomerHistory({ binding, limit: defaultCustomerMessagesLimit }, controller.signal)
        if (!isStillCurrent()) return 'stopped'
        const prevNewest = timelineRef.current.newestSeq
        const applied = applyHistoryPage(timelineRef.current, recent, 'recent_refresh')
        if (!applied.ok) {
          wipeSession('access', 'changed')
          return 'stopped'
        }
        timelineRef.current = applied.state
        setTimeline(applied.state)
        if (applied.state.language) setFallbackLanguage(applied.state.language)
        announceAdded(prevNewest, applied.added)
      }

      setPollError('')
      errorStreakRef.current = 0
      retryAfterRef.current = undefined
      setConnectionState(document.hidden ? 'paused' : 'live')
      return 'ok'
    } catch (err) {
      if (!isStillCurrent()) return 'stopped'
      if (err instanceof CustomerApiError) {
        if (err.kind === 'aborted') return 'stopped'
        if (handleSessionBoundaryError(err, options.stopHintOn401, options.unauthorizedNotice)) return 'stopped'
        if (err.kind === 'rate_limit') retryAfterRef.current = err.retryAfterSeconds
      }
      errorStreakRef.current = Math.min(errorStreakRef.current + 1, 5)
      setConnectionState('reconnecting')
      if (!options.silent || closedFromOpen || timelineRef.current.state === 'closed') {
        setPollError(getCustomerCopy(timelineRef.current.language ?? fallbackLanguage).historyError)
      }
      return 'error'
    } finally {
      if (reqId === historyReqIdRef.current) {
        historyInFlightRef.current = false
      }
    }
  }, [announceAdded, fallbackLanguage, handleSessionBoundaryError, wipeSession])

  const bootstrapSession = useCallback(async () => {
    abortAllAndInvalidate()
    const epoch = epochRef.current
    const controller = new AbortController()
    historyAbortRef.current = controller
    historyInFlightRef.current = true
    setChecking(true)
    setBootstrapError('')
    setAccessError('')
    try {
      // Single unbound GET /api/customer/messages restores active and ordinarily closed conversations.
      const page = await getCustomerHistory({ limit: defaultCustomerMessagesLimit }, controller.signal)
      if (unmountedRef.current || epoch !== epochRef.current) return
      bindingRef.current = page.conversation_id
      const applied = applyHistoryPage(emptyCustomerTimelineState(), page, 'bootstrap')
      if (!applied.ok) return
      timelineRef.current = applied.state
      setTimeline(applied.state)
      if (applied.state.language) setFallbackLanguage(applied.state.language)
      setAccessNoticeKey('')
      setPollError('')
      setConnectionState(document.hidden ? 'paused' : 'live')
      stickBottomRef.current = true
      setView('chat')
    } catch (err) {
      if (unmountedRef.current || epoch !== epochRef.current) return
      if (err instanceof CustomerApiError) {
        if (err.kind === 'aborted') return
        if (err.kind === 'unauthorized') {
          bindingRef.current = null
          setBootstrapError('')
          setView('access')
          return
        }
      }
      setBootstrapError(getCustomerCopy(fallbackLanguage).bootstrapError)
      setView('access')
    } finally {
      if (epoch === epochRef.current) {
        historyInFlightRef.current = false
        setChecking(false)
      }
    }
  }, [abortAllAndInvalidate, fallbackLanguage])

  useEffect(() => {
    unmountedRef.current = false
    void bootstrapSession()
    return () => {
      unmountedRef.current = true
      abortAllAndInvalidate()
    }
  }, [abortAllAndInvalidate, bootstrapSession])

  // Track user interaction for active (3 s) vs idle (10 s) polling.
  useEffect(() => {
    const markActive = () => { lastActivityRef.current = Date.now() }
    window.addEventListener('pointerdown', markActive, { passive: true })
    window.addEventListener('keydown', markActive, { passive: true })
    window.addEventListener('scroll', markActive, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', markActive)
      window.removeEventListener('keydown', markActive)
      window.removeEventListener('scroll', markActive)
    }
  }, [])

  // Handle bfcache restoration conservatively by verifying the pinned conversation binding immediately.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      const binding = bindingRef.current
      if (binding && view === 'chat') {
        void runBoundFetch(binding, epochRef.current, { mode: 'recent_refresh', supersede: true })
      }
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [runBoundFetch, view])

  // Countdown timer for Retry-After on rate-limited sends.
  useEffect(() => {
    if (rateLimitUntil <= Date.now()) {
      setRateLimitSeconds(0)
      return
    }
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((rateLimitUntil - Date.now()) / 1000))
      setRateLimitSeconds(remaining)
      if (remaining === 0) setRateLimitUntil(0)
    }
    tick()
    const id = setInterval(tick, 500)
    return () => clearInterval(id)
  }, [rateLimitUntil])

  const reconcileAfterUncertainSend = useCallback(async (binding: string, epoch: number, pending: UncertainSendState) => {
    setUncertainSend({ ...pending, reconciling: true, reconcileFailed: false })
    const result = await runBoundFetch(binding, epoch, {
      mode: pending.baselineSeq === null ? 'recent_refresh' : 'incremental',
      overrideAfterSeq: pending.baselineSeq,
      supersede: true,
    })
    if (result === 'stopped' || unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) {
      return result
    }
    if (result === 'error') {
      setUncertainSend({ ...pending, reconciling: false, outcome: null, reconcileFailed: true })
      return result
    }
    const outcome = reconcileUncertainSend(pending.baselineSeq, pending.draftSnapshot, timelineRef.current.messages)
    setUncertainSend({ ...pending, reconciling: false, outcome, reconcileFailed: false })
    return result
  }, [runBoundFetch])

  const scheduleDeferredReconcile = useCallback((binding: string, epoch: number, pending: UncertainSendState, delayMs: number) => {
    clearReconcileTimer()
    deferredReconcileRef.current = pending
    deferredReconcileDueAtRef.current = Date.now() + Math.max(0, delayMs)
    reconcileTimerRef.current = setTimeout(() => {
      reconcileTimerRef.current = null
      if (unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) return
      if (timelineRef.current.state === 'closed') {
        deferredReconcileRef.current = null
        deferredReconcileDueAtRef.current = 0
        return
      }
      if (document.hidden) {
        // Keep deferredReconcileRef set so visibilitychange triggers reconciliation on return.
        return
      }
      const next = deferredReconcileRef.current ?? pending
      deferredReconcileRef.current = null
      deferredReconcileDueAtRef.current = 0
      void reconcileAfterUncertainSend(binding, epoch, next).then(result => {
        if (result !== 'stopped' && !unmountedRef.current && epoch === epochRef.current &&
            bindingRef.current === binding && !document.hidden && timelineRef.current.state !== 'closed') {
          schedulePollRef.current?.()
        }
      })
    }, Math.max(0, delayMs))
  }, [clearReconcileTimer, reconcileAfterUncertainSend])

  // Visibility-aware polling; stops automatically after terminal state=closed, STOP, logout, 401 or 409.
  useEffect(() => {
    if (view !== 'chat' || timeline.state === 'closed' || !timeline.conversationId) {
      clearPollTimer()
      schedulePollRef.current = null
      return
    }
    const binding = timeline.conversationId
    const epoch = epochRef.current
    const isClosed = () => timelineRef.current.state === 'closed'
    let stopped = false

    const schedule = () => {
      if (stopped || document.hidden || unmountedRef.current || epoch !== epochRef.current) return
      if (bindingRef.current !== binding || isClosed()) return
      if (deferredReconcileRef.current !== null && reconcileTimerRef.current !== null) return
      const idle = Date.now() - lastActivityRef.current > customerIdleThresholdMs
      const delay = computePollDelayMs({
        idle,
        errorStreak: errorStreakRef.current,
        retryAfterSeconds: retryAfterRef.current,
      })
      clearPollTimer()
      pollTimerRef.current = setTimeout(async () => {
        pollTimerRef.current = null
        if (stopped || document.hidden || unmountedRef.current || epoch !== epochRef.current) return
        if (bindingRef.current !== binding || isClosed()) return
        if (deferredReconcileRef.current !== null && reconcileTimerRef.current !== null) return
        const result = await runBoundFetch(binding, epoch, { mode: 'incremental', silent: true })
        if (result === 'stopped' || stopped || document.hidden || isClosed()) return
        schedule()
      }, delay)
    }
    schedulePollRef.current = schedule

    const onVisibility = () => {
      const action = computeVisibilityResumeAction({
        hidden: document.hidden,
        hasDeferredReconcile: deferredReconcileRef.current !== null,
        deferredDueAtMs: deferredReconcileDueAtRef.current,
        nowMs: Date.now(),
      })
      clearPollTimer()
      if (action.kind === 'pause') {
        setConnectionState('paused')
        return
      }
      lastActivityRef.current = Date.now()
      setConnectionState(errorStreakRef.current > 0 ? 'reconnecting' : 'live')
      if (bindingRef.current !== binding || isClosed()) return
      if (action.kind === 'wait_reconcile') {
        const pending = deferredReconcileRef.current
        if (pending) scheduleDeferredReconcile(binding, epoch, pending, action.delayMs)
        return
      }
      if (action.kind === 'run_reconcile') {
        clearReconcileTimer()
        const pending = deferredReconcileRef.current
        deferredReconcileRef.current = null
        deferredReconcileDueAtRef.current = 0
        if (pending) {
          void reconcileAfterUncertainSend(binding, epoch, pending).then(result => {
            if (result !== 'stopped' && !stopped && !document.hidden && !isClosed()) {
              schedule()
            }
          })
          return
        }
      }
      void runBoundFetch(binding, epoch, { mode: 'incremental', supersede: true }).then(result => {
        if (result !== 'stopped' && !stopped && !document.hidden && !isClosed()) {
          schedule()
        }
      })
    }

    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      stopped = true
      clearPollTimer()
      if (schedulePollRef.current === schedule) schedulePollRef.current = null
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [clearPollTimer, clearReconcileTimer, reconcileAfterUncertainSend, runBoundFetch, scheduleDeferredReconcile, timeline.conversationId, timeline.state, view])

  // Maintain scroll position on older-history prepend using the exact previously visible message element.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const convId = timeline.conversationId
    const firstSeq = timeline.messages[0]?.sequence ?? null
    const lastSeq = timeline.messages.at(-1)?.sequence ?? null
    const switching = lastConvRef.current !== convId
    const prevFirst = lastFirstSeqRef.current
    const prevLast = lastLastSeqRef.current
    lastConvRef.current = convId
    lastFirstSeqRef.current = firstSeq
    lastLastSeqRef.current = lastSeq

    if (!el || view !== 'chat') return
    if (switching) {
      prependAnchorRef.current = null
      el.scrollTop = el.scrollHeight
      stickBottomRef.current = true
      setNewBelow(false)
      return
    }
    const anchor = prependAnchorRef.current
    const prepended = Boolean(firstSeq && prevFirst && BigInt(firstSeq) < BigInt(prevFirst))
    const tailAdded = Boolean(lastSeq && (!prevLast || BigInt(lastSeq) > BigInt(prevLast)))
    if (anchor && prepended) {
      prependAnchorRef.current = null
      const target = el.querySelector<HTMLElement>(`li[data-seq="${anchor.seq}"]`)
      if (target) {
        el.scrollTop = computeAnchoredScrollTop({
          currentScrollTop: el.scrollTop,
          elementTop: target.getBoundingClientRect().top,
          containerTop: el.getBoundingClientRect().top,
          savedOffsetTop: anchor.offsetTop,
        })
      } else if (!tailAdded) {
        el.scrollTop = anchor.fallbackTop + (el.scrollHeight - anchor.fallbackHeight)
      }
      if (tailAdded && !stickBottomRef.current) setNewBelow(true)
      return
    }
    if (stickBottomRef.current) {
      el.scrollTop = el.scrollHeight
      stickBottomRef.current = true
      setNewBelow(false)
      return
    }
    if (tailAdded) setNewBelow(true)
  }, [timeline.conversationId, timeline.messages, view, pending])

  const handleExchangeCode = async (rawCode: string) => {
    if (exchangeInFlightRef.current) return
    setAccessError('')
    setAccessNoticeKey('')
    setBootstrapError('')
    if (!customerGrantPattern.test(rawCode)) {
      setAccessError(copy.errInvalidCodeFormat)
      return
    }
    abortAllAndInvalidate()
    const epoch = epochRef.current
    const controller = new AbortController()
    writeAbortRef.current = controller
    exchangeInFlightRef.current = true
    setExchanging(true)
    try {
      const exchanged = await exchangeCustomerGrant(rawCode, controller.signal)
      if (unmountedRef.current || epoch !== epochRef.current) return
      // Pin the returned conversation_id BEFORE issuing the first history request.
      const pinnedId = exchanged.conversation_id.toLowerCase()
      bindingRef.current = pinnedId
      const page = await getCustomerHistory({ binding: pinnedId, limit: defaultCustomerMessagesLimit }, controller.signal)
      if (unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== pinnedId) return
      const applied = applyHistoryPage(emptyCustomerTimelineState(), page, 'bootstrap')
      if (!applied.ok) {
        wipeSession('access', 'changed')
        return
      }
      timelineRef.current = applied.state
      setTimeline(applied.state)
      if (applied.state.language) setFallbackLanguage(applied.state.language)
      setDraft('')
      setSendError('')
      setSendNotice('')
      setUncertainSend(null)
      setStopUncertain(false)
      setStopError('')
      setPollError('')
      setOlderError('')
      errorStreakRef.current = 0
      retryAfterRef.current = undefined
      setConnectionState(document.hidden ? 'paused' : 'live')
      stickBottomRef.current = true
      setView('chat')
    } catch (err) {
      if (unmountedRef.current || epoch !== epochRef.current) return
      if (err instanceof CustomerApiError && err.kind === 'aborted') return
      bindingRef.current = null
      const activeCopy = getCustomerCopy(fallbackLanguage)
      if (err instanceof CustomerApiError) {
        if (err.kind === 'invalid_grant' || err.kind === 'unauthorized') setAccessError(activeCopy.errInvalidGrant)
        else if (err.kind === 'conversation_changed') setAccessNoticeKey('changed')
        else if (err.kind === 'origin_denied') setAccessError(activeCopy.errOrigin)
        else if (err.kind === 'rate_limit') setAccessError(activeCopy.errRateLimit(err.retryAfterSeconds))
        else if (err.kind === 'invalid_input') setAccessError(activeCopy.errInvalidCodeFormat)
        else if (err.kind === 'network') setAccessError(activeCopy.errNetwork)
        else setAccessError(activeCopy.errUnavailable)
      } else {
        setAccessError(activeCopy.errUnavailable)
      }
      setView('access')
    } finally {
      if (epoch === epochRef.current) {
        exchangeInFlightRef.current = false
        setExchanging(false)
      }
    }
  }

  const handleLoadOlder = async () => {
    const binding = bindingRef.current
    const oldest = timelineRef.current.oldestSeq
    if (!binding || !oldest || olderInFlightRef.current) return
    const el = scrollRef.current
    if (el) {
      const containerTop = el.getBoundingClientRect().top
      const items = el.querySelectorAll<HTMLElement>('li[data-seq]')
      let anchorEl: HTMLElement | null = null
      for (const item of items) {
        if (item.getBoundingClientRect().bottom > containerTop) {
          anchorEl = item
          break
        }
      }
      const seq = anchorEl?.dataset.seq ?? oldest
      const offsetTop = anchorEl ? anchorEl.getBoundingClientRect().top - containerTop : 0
      prependAnchorRef.current = { seq, offsetTop, fallbackHeight: el.scrollHeight, fallbackTop: el.scrollTop }
    }
    const epoch = epochRef.current
    const reqId = ++olderReqIdRef.current
    const controller = new AbortController()
    olderAbortRef.current = controller
    olderInFlightRef.current = true
    setLoadingOlder(true)
    setOlderError('')
    try {
      const page = await getCustomerHistory(
        { binding, before_seq: oldest, limit: defaultCustomerMessagesLimit },
        controller.signal,
      )
      if (unmountedRef.current || epoch !== epochRef.current || reqId !== olderReqIdRef.current || bindingRef.current !== binding) {
        return
      }
      const applied = applyHistoryPage(timelineRef.current, page, 'older')
      if (!applied.ok) {
        wipeSession('access', 'changed')
        return
      }
      timelineRef.current = applied.state
      setTimeline(applied.state)
    } catch (err) {
      if (unmountedRef.current || epoch !== epochRef.current || reqId !== olderReqIdRef.current || bindingRef.current !== binding) {
        return
      }
      prependAnchorRef.current = null
      if (err instanceof CustomerApiError) {
        if (err.kind === 'aborted') return
        if (handleSessionBoundaryError(err)) return
      }
      setOlderError(getCustomerCopy(timelineRef.current.language ?? fallbackLanguage).loadOlderError)
    } finally {
      if (reqId === olderReqIdRef.current) {
        olderInFlightRef.current = false
        setLoadingOlder(false)
      }
    }
  }

  const submitMessage = async () => {
    const binding = bindingRef.current
    if (!binding || !timelineRef.current.canSend) return
    if (sendInFlightRef.current || stopInFlightRef.current || logoutInFlightRef.current) return
    if (uncertainSend && (uncertainSend.reconciling || uncertainSend.reconcileFailed)) return
    if (rateLimitUntil > Date.now()) return

    const draftText = draft
    const maybeStop = isLikelyStopPhrase(draftText)
    if (pendingRef.current && !maybeStop) return
    const validationErr = validateCustomerDraft(draftText)
    if (validationErr) {
      if (validationErr !== 'blank') {
        setSendError(draftValidationMessage(copy, validationErr, measureMessageJsonBytes(draftText)))
      }
      return
    }

    const epoch = epochRef.current
    const baselineSeq = timelineRef.current.newestSeq
    const controller = new AbortController()
    writeAbortRef.current = controller
    sendInFlightRef.current = true
    clearReconcileTimer()
    deferredReconcileRef.current = null
    deferredReconcileDueAtRef.current = 0
    lastActivityRef.current = Date.now()
    stickBottomRef.current = true
    if (!maybeStop) {
      const item = { binding, baseline: baselineSeq, text: draftText,
        revealAt: performance.now() + (timelineRef.current.support === 'automated' ? 2400 : 0) }
      pendingRef.current = item
      setPending(item)
    } else cancelReply()
    setSending(true)
    setSendError('')
    setSendNotice('')
    setUncertainSend(null)

    try {
      await sendCustomerMessage(binding, draftText, controller.signal)
      if (controller !== writeAbortRef.current || unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) return
      // Accepted by the server (200 or 204). Clear draft and reconcile canonically via GET (never double-append POST rows).
      setDraft('')
      await runBoundFetch(binding, epoch, {
        mode: baselineSeq === null ? 'recent_refresh' : 'incremental',
        overrideAfterSeq: baselineSeq,
        supersede: true,
        stopHintOn401: maybeStop,
      })
    } catch (err) {
      if (controller !== writeAbortRef.current || unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) return
      cancelReply()
      if (!(err instanceof CustomerApiError)) {
        await reconcileAfterUncertainSend(binding, epoch, {
          baselineSeq,
          draftSnapshot: draftText,
          reconciling: true,
          outcome: null,
          reconcileFailed: false,
        })
        return
      }
      if (err.kind === 'aborted') return
      if (handleSessionBoundaryError(err)) return
      const activeCopy = getCustomerCopy(timelineRef.current.language ?? fallbackLanguage)
      if (err.kind === 'human_ownership_required') {
        setSendNotice(activeCopy.humanConflictNotice)
        await runBoundFetch(binding, epoch, { mode: 'incremental', overrideAfterSeq: baselineSeq, supersede: true })
      } else if (err.kind === 'conflict') {
        setSendNotice(activeCopy.generalConflictNotice)
        await runBoundFetch(binding, epoch, { mode: 'incremental', overrideAfterSeq: baselineSeq, supersede: true })
      } else if (err.kind === 'origin_denied') {
        setSendError(activeCopy.errOrigin)
      } else if (err.kind === 'forbidden') {
        setSendError(activeCopy.errUnavailable)
      } else if (err.kind === 'invalid_input' || err.kind === 'too_large') {
        setSendError(activeCopy.sendInvalidError)
      } else if (err.kind === 'rate_limit') {
        const waitSec = Math.min(300, Math.max(1, err.retryAfterSeconds ?? 5))
        retryAfterRef.current = waitSec
        errorStreakRef.current = Math.min(errorStreakRef.current + 1, 5)
        setConnectionState('reconnecting')
        setRateLimitUntil(Date.now() + waitSec * 1000)
        setRateLimitSeconds(waitSec)
        setSendError(activeCopy.sendRateLimited(waitSec))
        const pending: UncertainSendState = {
          baselineSeq,
          draftSnapshot: draftText,
          reconciling: false,
          outcome: null,
          reconcileFailed: true,
        }
        setUncertainSend(pending)
        clearPollTimer()
        scheduleDeferredReconcile(binding, epoch, pending, waitSec * 1000)
      } else {
        // 502 provider, 503 unavailable, 504 timeout, network interruption, or malformed response:
        // Outcome is unknown — never blindly retry, reconcile through bound history first.
        await reconcileAfterUncertainSend(binding, epoch, {
          baselineSeq,
          draftSnapshot: draftText,
          reconciling: true,
          outcome: null,
          reconcileFailed: false,
        })
      }
    } finally {
      if (epoch === epochRef.current && writeAbortRef.current === controller) {
        sendInFlightRef.current = false
        setSending(false)
      }
    }
  }

  const handleStop = async () => {
    const binding = bindingRef.current
    if (!binding || stopInFlightRef.current || logoutInFlightRef.current) return
    cancelReply()
    const wasSending = sendInFlightRef.current
    const interruptedBaseline = timelineRef.current.newestSeq
    const interruptedDraft = draft
    historyReqIdRef.current += 1
    olderReqIdRef.current += 1
    clearPollTimer()
    clearReconcileTimer()
    deferredReconcileRef.current = null
    deferredReconcileDueAtRef.current = 0
    historyAbortRef.current?.abort()
    olderAbortRef.current?.abort()
    writeAbortRef.current?.abort()
    historyInFlightRef.current = false
    olderInFlightRef.current = false
    sendInFlightRef.current = false
    setSending(false)
    const epoch = epochRef.current
    const controller = new AbortController()
    writeAbortRef.current = controller
    stopInFlightRef.current = true
    setStopping(true)
    setStopError('')
    try {
      await sendCustomerStop(binding, 'STOP', controller.signal)
      if (unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) return
      wipeSession('stopped')
    } catch (err) {
      if (unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) return
      const activeCopy = getCustomerCopy(timelineRef.current.language ?? fallbackLanguage)
      if (err instanceof CustomerApiError) {
        if (err.kind === 'aborted') return
        if (err.kind === 'conversation_changed') {
          wipeSession('access', 'changed')
          return
        }
        if (err.kind === 'unauthorized') {
          wipeSession('access', 'stop_or_expired')
          return
        }
        if (err.kind === 'origin_denied') {
          setStopError(activeCopy.errOrigin)
          if (wasSending) {
            setUncertainSend({
              baselineSeq: interruptedBaseline,
              draftSnapshot: interruptedDraft,
              reconciling: false,
              outcome: null,
              reconcileFailed: true,
            })
          }
          if (!document.hidden && timelineRef.current.state !== 'closed') schedulePollRef.current?.()
          return
        }
        if (err.kind === 'rate_limit') {
          const waitSec = Math.min(300, Math.max(1, err.retryAfterSeconds ?? 5))
          retryAfterRef.current = waitSec
          errorStreakRef.current = Math.min(errorStreakRef.current + 1, 5)
          setConnectionState('reconnecting')
          setStopUncertain(true)
          setStopError(activeCopy.errRateLimit(waitSec))
          if (wasSending) {
            const pending: UncertainSendState = {
              baselineSeq: interruptedBaseline,
              draftSnapshot: interruptedDraft,
              reconciling: false,
              outcome: null,
              reconcileFailed: true,
            }
            setUncertainSend(pending)
            scheduleDeferredReconcile(binding, epoch, pending, waitSec * 1000)
          } else if (!document.hidden && timelineRef.current.state !== 'closed') {
            schedulePollRef.current?.()
          }
          return
        }
      }
      setStopUncertain(true)
      setStopError(activeCopy.stopUnconfirmed)
      // Conservatively check bound history; a 401 here means expired OR already stopped.
      const res = await runBoundFetch(binding, epoch, {
        mode: 'recent_refresh',
        supersede: true,
        unauthorizedNotice: 'stop_or_expired',
      })
      if (res === 'stopped' || unmountedRef.current || epoch !== epochRef.current || bindingRef.current !== binding) {
        return
      }
      if (wasSending) {
        // Aborting a pending browser request does not prove the server failed to persist it.
        if (res === 'ok') {
          const outcome = reconcileUncertainSend(interruptedBaseline, interruptedDraft, timelineRef.current.messages)
          setUncertainSend({
            baselineSeq: interruptedBaseline,
            draftSnapshot: interruptedDraft,
            reconciling: false,
            outcome,
            reconcileFailed: false,
          })
        } else {
          setUncertainSend({
            baselineSeq: interruptedBaseline,
            draftSnapshot: interruptedDraft,
            reconciling: false,
            outcome: null,
            reconcileFailed: true,
          })
        }
      }
      if (!document.hidden && timelineRef.current.state !== 'closed') schedulePollRef.current?.()
    } finally {
      if (epoch === epochRef.current && writeAbortRef.current === controller) {
        stopInFlightRef.current = false
        setStopping(false)
      }
    }
  }

  const handleLogout = async () => {
    const binding = bindingRef.current
    if (logoutInFlightRef.current) return
    cancelReply()
    historyReqIdRef.current += 1
    olderReqIdRef.current += 1
    clearPollTimer()
    clearReconcileTimer()
    deferredReconcileRef.current = null
    deferredReconcileDueAtRef.current = 0
    historyAbortRef.current?.abort()
    olderAbortRef.current?.abort()
    writeAbortRef.current?.abort()
    historyInFlightRef.current = false
    olderInFlightRef.current = false
    sendInFlightRef.current = false
    stopInFlightRef.current = false
    setSending(false)
    setStopping(false)
    const epoch = epochRef.current
    const controller = new AbortController()
    writeAbortRef.current = controller
    logoutInFlightRef.current = true
    setLoggingOut(true)
    try {
      await logoutCustomer(binding ?? undefined, controller.signal)
      if (unmountedRef.current || epoch !== epochRef.current) return
      wipeSession('access', 'signed_out')
    } catch (err) {
      if (unmountedRef.current || epoch !== epochRef.current) return
      if (err instanceof CustomerApiError) {
        if (err.kind === 'aborted') return
        if (err.kind === 'conversation_changed') {
          wipeSession('access', 'changed_logout')
          return
        }
        if (err.kind === 'unauthorized') {
          wipeSession('access', 'expired')
          return
        }
      }
      wipeSession('access', 'sign_out_unconfirmed')
    }
  }

  const handleComposerSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submitMessage()
  }

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    void submitMessage()
  }

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickBottomRef.current = nearBottom
    if (nearBottom) setNewBelow(false)
  }

  const jumpToBottom = () => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    stickBottomRef.current = true
    setNewBelow(false)
  }

  if ((demo || staff) && view !== 'chat') {
    return <main className="demo-notice">
      <h2 role="status">{view === 'stopped' ? copy.stopScreenTitle : checking ? copy.demoOpeningChat :
        bootstrapError || (staff ? copy.staffUnavailableNotice : copy.demoUnavailableNotice)}</h2>
      {bootstrapError ? <button className="btn btn-secondary" onClick={() => void bootstrapSession()}>{copy.bootstrapRetry}</button> :
        !checking && <p>{staff ? copy.staffUnavailableHelp : copy.demoUnavailableHelp}</p>}
    </main>
  }

  if (view === 'access') {
    return (
      <CustomerAccess
        language={fallbackLanguage}
        onChangeLanguage={setFallbackLanguage}
        checking={checking}
        bootstrapError={bootstrapError}
        notice={resolveNoticeText(getCustomerCopy(fallbackLanguage), accessNoticeKey)}
        error={accessError}
        submitting={exchanging}
        onRetryBootstrap={() => void bootstrapSession()}
        onSubmitCode={code => void handleExchangeCode(code)}
        onNavigateHome={() => onNavigate('/')}
      />
    )
  }

  if (view === 'stopped') {
    return (
      <div className="customer-shell" lang={copy.htmlLang}>
        <header className="customer-access-header">
          <div className="customer-access-header-inner">
            <div className="brand-lockup">
              <Mark />
              <span className="brand-title">{copy.brandName}</span>
              <span className="brand-divider">{copy.supportSubtitle}</span>
            </div>
            <a
              href="/"
              className="btn btn-secondary btn-sm"
              onClick={e => { e.preventDefault(); onNavigate('/') }}
            >
              {copy.backHome}
            </a>
          </div>
        </header>
        <main className="customer-access-main">
          <section className="customer-access-card customer-stopped-card" aria-labelledby="stop-heading" role="status">
            <div className="customer-stopped-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M5.6 5.6l12.8 12.8" />
              </svg>
            </div>
            <h1 id="stop-heading">{copy.stopScreenTitle}</h1>
            <p className="customer-access-intro">{copy.stopScreenBody}</p>
            <p className="muted-note">{copy.stopScreenNote}</p>
            <div className="customer-stopped-actions">
              <button
                type="button"
                className="btn btn-primary customer-touch-btn"
                onClick={() => wipeSession('access', '')}
              >
                {copy.enterNewCode}
              </button>
              <a
                href="/"
                className="btn btn-secondary customer-touch-btn"
                onClick={e => { e.preventDefault(); onNavigate('/') }}
              >
                {copy.backHome}
              </a>
            </div>
          </section>
        </main>
      </div>
    )
  }

  const supportLabel = customerSupportLabel(copy, timeline.support)
  const stateLabel = timeline.state ? customerStateLabel(copy, timeline.state) : ''
  const draftBytes = measureMessageJsonBytes(draft)
  const draftErr = validateCustomerDraft(draft)
  const draftErrText = draftErr && draftErr !== 'blank' ? draftValidationMessage(copy, draftErr, draftBytes) : ''
  const sendBlockedByUncertainty = Boolean(uncertainSend && (uncertainSend.reconciling || uncertainSend.reconcileFailed))
  const sendDisabled =
    !timeline.canSend ||
    sending || (pending !== null && !isLikelyStopPhrase(draft)) ||
    stopping ||
    loggingOut ||
    sendBlockedByUncertainty ||
    rateLimitSeconds > 0 ||
    draftErr !== null

  const showByteWarning = draftBytes > 3200
  const humanSupport = timeline.support === 'waiting' || timeline.support === 'human'
  const showStateBanner = timeline.state !== 'closed' && (timeline.support === 'unavailable' || humanSupport)

  return (
    <div className="customer-chat-backdrop" lang={copy.htmlLang}>
      <div className="customer-chat-frame">
        <header className="customer-chat-header">
          <div className="customer-chat-header-top">
            <div className="customer-brand">
              <Mark />
              <div className="customer-brand-text">
                <h1 className="customer-title">{copy.brandName} {copy.supportSubtitle}</h1>
                {timeline.awb && (
                  <p className="customer-awb-line">
                    <span className="customer-awb-label">{copy.shipmentRefLabel}:</span>{' '}
                    <span className="mono">{timeline.awb}</span>
                  </p>
                )}
              </div>
            </div>
            {!demo && !staff && <div className="customer-header-actions">
              <button
                type="button"
                className="btn btn-secondary btn-xs customer-header-btn"
                disabled={loggingOut || stopping}
                onClick={() => void handleLogout()}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <path d="M16 17l5-5-5-5" />
                  <path d="M21 12H9" />
                </svg>
                <span>{loggingOut ? copy.signingOut : copy.signOut}</span>
              </button>
            </div>}
          </div>

          <div className="customer-context-strip">
            <div className="customer-badges">
              {timeline.state && (
                <span className={`badge ${
                  timeline.state === 'closed'
                    ? 'badge-neutral'
                    : timeline.state === 'awaiting_confirmation' || timeline.state === 'processing'
                      ? 'badge-warning'
                      : 'badge-info'
                }`}>
                  {stateLabel}
                </span>
              )}
              {supportLabel && (
                <span className={`badge ${
                  timeline.support === 'human' || timeline.support === 'automated'
                    ? 'badge-neutral'
                    : 'badge-warning'
                }`}>
                  {supportLabel}
                </span>
              )}
              {timeline.state !== 'closed' && connectionState === 'reconnecting' && (
                <span className="customer-conn-note" role="status">{copy.reconnecting}</span>
              )}
              {timeline.state !== 'closed' && connectionState === 'paused' && (
                <span className="customer-conn-note">{copy.paused}</span>
              )}
            </div>
            <button
              type="button"
              className="customer-stop-btn"
              disabled={stopping || loggingOut}
              onClick={() => void handleStop()}
            >
              {stopping ? copy.stoppingButton : stopUncertain ? copy.retryStopButton : copy.stopButton}
            </button>
          </div>
        </header>

        {(showStateBanner || stopError || pollError || sendNotice) && (
          <div className="customer-banners">
            {timeline.state !== 'closed' && timeline.support === 'unavailable' && (
              <div className="banner banner-warning" role="status">{copy.unavailableNote}</div>
            )}
            {timeline.state !== 'closed' && humanSupport && (
              <div className="banner customer-banner-human" role="status">
                {timeline.support === 'waiting' ? copy.humanWaitingNote : copy.humanOwnedNote}
              </div>
            )}
            {stopError && (
              <div className="banner banner-danger" role="alert">
                <span>{stopError}</span>
                {stopUncertain && (
                  <button type="button" className="btn btn-secondary btn-xs" disabled={stopping} onClick={() => void handleStop()}>
                    {copy.retryStopButton}
                  </button>
                )}
              </div>
            )}
            {sendNotice && (
              <div className="banner banner-warning" role="status">{sendNotice}</div>
            )}
            {pollError && (
              <div className="banner banner-warning" role="status">
                <span>{pollError}</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => {
                    const binding = bindingRef.current
                    if (binding) {
                      void runBoundFetch(binding, epochRef.current, {
                        mode: timelineRef.current.state === 'closed' ? 'recent_refresh' : 'incremental',
                        supersede: true,
                      })
                    }
                  }}
                >
                  {copy.refreshHistoryButton}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="sr-only" aria-live="polite" aria-atomic="false">
          {announcement}
        </div>

        <main
          className="customer-timeline"
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label={copy.supportSubtitle}
        >
          {timeline.hasOlder && (
            <div className="customer-older-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-xs customer-older-btn"
                disabled={loadingOlder}
                onClick={() => void handleLoadOlder()}
              >
                {loadingOlder ? copy.loadingOlder : copy.loadOlder}
              </button>
              {olderError && <p className="inline-error" role="alert">{olderError}</p>}
            </div>
          )}

          {timeline.messages.length === 0 ? (
            <div className="customer-empty-state">{copy.emptyMessages}</div>
          ) : (
            <ol className="customer-message-list">
              {visible.messages.map((msg, index) => {
                const prev = index > 0 ? visible.messages[index - 1] : undefined
                const showDay = !prev || istDateKey(prev.created_at) !== istDateKey(msg.created_at)
                const grouped = Boolean(prev && !showDay && shouldGroupMessages(prev, msg))
                const senderLabel = customerSenderLabel(copy, msg.sender)
                return (
                  <li key={msg.sequence} data-seq={msg.sequence} className="customer-message-item">
                    {showDay && (
                      <div className="customer-day-sep">
                        <span>{formatCustomerDayLabel(msg.created_at)}</span>
                      </div>
                    )}
                    <article
                      className={`customer-msg customer-msg-${msg.sender} ${grouped ? 'is-grouped' : ''}`}
                      aria-label={`${senderLabel}, ${formatCustomerTimestamp(msg.created_at)}`}
                    >
                      {!grouped ? (
                        <div className="customer-msg-sender">{senderLabel}</div>
                      ) : (
                        <span className="sr-only">{senderLabel}</span>
                      )}
                      <div className={`customer-bubble customer-bubble-${msg.sender}`}>
                        {msg.retention === 'expired' ? (
                          <p className="customer-msg-placeholder">{copy.retentionExpired}</p>
                        ) : msg.retention === 'unavailable' ? (
                          <p className="customer-msg-placeholder">{copy.retentionUnavailable}</p>
                        ) : (
                          <p className="customer-msg-text">{msg.text}</p>
                        )}
                      </div>
                      <time
                        className="customer-msg-time"
                        dateTime={msg.created_at}
                        title={formatCustomerTimestamp(msg.created_at)}
                      >
                        {formatCustomerClock(msg.created_at)}
                      </time>
                    </article>
                  </li>
                )
              })}
            </ol>
          )}
          {visible.optimistic && (
            <div className="customer-msg customer-msg-customer" aria-busy="true">
              <div className="customer-bubble customer-bubble-customer"><p className="customer-msg-text">{visible.optimistic}</p></div>
            </div>
          )}
          {visible.typing && <div role="status" className="customer-typing">
            {{ en: 'Typing', hi: 'लिख रहे हैं', ta: 'தட்டச்சு செய்கிறோம்', hinglish: 'Likh rahe hain' }[activeLanguage]}
            <span aria-hidden="true"> …</span>
          </div>}
        </main>

        {newBelow && (
          <div className="customer-new-bar">
            <button type="button" className="customer-new-pill" onClick={jumpToBottom}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 9l6 6 6-6" />
              </svg>
              <span>{copy.newMessageBelow}</span>
            </button>
          </div>
        )}

        <footer className="customer-composer">
          {uncertainSend && (
            <div className="banner banner-warning customer-reconcile-banner" role="alert">
              <span>
                {uncertainSend.reconciling
                  ? copy.uncertainSending
                  : uncertainSend.reconcileFailed
                    ? copy.uncertainPendingCheck
                    : uncertainSend.outcome
                      ? reconciliationMessage(copy, uncertainSend.outcome)
                      : copy.uncertainPendingCheck}
              </span>
              <div className="customer-reconcile-actions">
                {uncertainSend.reconcileFailed && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={uncertainSend.reconciling}
                    onClick={() => {
                      const binding = bindingRef.current
                      if (!binding) return
                      clearReconcileTimer()
                      deferredReconcileRef.current = null
                      deferredReconcileDueAtRef.current = 0
                      const epoch = epochRef.current
                      void reconcileAfterUncertainSend(binding, epoch, uncertainSend).then(result => {
                        if (result !== 'stopped' && !unmountedRef.current && epoch === epochRef.current &&
                            bindingRef.current === binding && !document.hidden && timelineRef.current.state !== 'closed') {
                          schedulePollRef.current?.()
                        }
                      })
                    }}
                  >
                    {copy.checkConversationButton}
                  </button>
                )}
                {!uncertainSend.reconciling && draft && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => { setDraft(''); setUncertainSend(null); setSendError('') }}
                  >
                    {copy.clearDraftButton}
                  </button>
                )}
              </div>
            </div>
          )}

          {sendError && (
            <div className="banner banner-danger customer-composer-alert" role="alert">{sendError}</div>
          )}
          {!sendError && draftErrText && (
            <div className="banner banner-danger customer-composer-alert" role="alert">{draftErrText}</div>
          )}

          {timeline.canSend ? (
            <form className="customer-composer-form" onSubmit={handleComposerSubmit} noValidate>
              <label htmlFor="customer-message-input" className="sr-only">{copy.composerLabel}</label>
              <div className="customer-composer-row">
                <textarea
                  ref={composerRef}
                  id="customer-message-input"
                  rows={2}
                  enterKeyHint="send"
                  placeholder={copy.composerPlaceholder}
                  aria-describedby="customer-composer-meta"
                  aria-invalid={draftErrText ? 'true' : undefined}
                  value={sending && pending ? '' : draft}
                  disabled={sending || stopping || loggingOut}
                  onKeyDown={handleComposerKeyDown}
                  onChange={e => {
                    setDraft(e.target.value)
                    if (sendError) setSendError('')
                  }}
                />
                <button
                  type="submit"
                  className="btn btn-primary customer-send-btn"
                  disabled={sendDisabled}
                  aria-busy={sending}
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M22 2L11 13" />
                    <path d="M22 2l-7 20-4-9-9-4 20-7z" />
                  </svg>
                  <span>{sending ? copy.sendingButton : copy.sendButton}</span>
                </button>
              </div>
              <div id="customer-composer-meta" className="customer-composer-meta">
                <span className="customer-composer-help">{copy.composerHelp}</span>
                <span className={`customer-count ${draft.length > customerMessageMaxLength || draftBytes > customerJsonMaxBytes ? 'is-over' : ''}`}>
                  {draft.length}/{customerMessageMaxLength}
                  {showByteWarning ? ` · ${copy.bytesLabel(draftBytes, customerJsonMaxBytes)}` : ''}
                </span>
              </div>
            </form>
          ) : (
            <div className="customer-composer-readonly" role="status">
              {timeline.state === 'closed' ? copy.closedReadOnlyNote : copy.unavailableNote}
            </div>
          )}
        </footer>
      </div>
    </div>
  )
}
