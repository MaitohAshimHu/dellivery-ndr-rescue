import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ApiError,
  getConversation,
  getMessages,
  getTimeline,
  listConversations,
  logoutOperator,
  sendTemplateReply,
  sendTextReply,
  takeOverConversation, reconcileConversation, syncTms,
  type ListFilters,
} from '../api.ts'
import type {
  OpsConversationDetail,
  OpsConversationSummary,
  OpsLanguage,
  OpsMessageItem,
  OpsQueue,
  OpsQueueCounts,
  OpsSessionInfo,
  OpsTemplateId,
  OpsTimelineItem,
} from '../../shared/ops.ts'
import { policyRejectionMessage } from '../format.ts'
import {
  compareBigIntStrings,
  maxBigIntString,
  mergeInboxPage,
  minBigIntString,
  type InboxPageState,
} from '../inbox-state.ts'
import { ContextPanel } from './ContextPanel.tsx'
import { ConversationList } from './ConversationList.tsx'
import { ConversationPanel } from './ConversationPanel.tsx'
import { OpsOverview } from './OpsOverview.tsx'
import { startMetricsPolling, type MetricsState } from '../metrics.ts'
import { QueueSidebar } from './QueueSidebar.tsx'

const emptyCounts: OpsQueueCounts = {
  all: 0,
  needs_review: 0,
  unassigned_handoffs: 0,
  mine: 0,
  waiting_customer: 0,
  resolved: 0,
  suppressed: 0,
}

const basePollMs = 3000
const idlePollMs = 10_000
const idleThresholdMs = 60_000
const maxErrorBackoffMs = 30_000

type MobilePane = 'list' | 'chat' | 'context'

export function OpsConsole({
  session,
  overview,
  routeConversationId,
  onNavigate,
  onSessionExpired,
  onLoggedOut,
}: {
  session: OpsSessionInfo | null
  overview: boolean
  routeConversationId: string | null
  onNavigate: (path: string) => void
  onSessionExpired: () => void
  onLoggedOut: () => void
}) {
  const [filters, setFilters] = useState<ListFilters>({ queue: 'all' })
  const [inbox, setInbox] = useState<InboxPageState<OpsConversationSummary>>({
    items: [],
    nextCursor: null,
    hasMore: false,
    paginated: false,
  })
  const [brands, setBrands] = useState<string[]>([])
  const [counts, setCounts] = useState<OpsQueueCounts>(emptyCounts)
  const [listLoading, setListLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState('')

  const [selectedId, setSelectedId] = useState<string | null>(routeConversationId)
  const [loadedDetail, setDetail] = useState<OpsConversationDetail | null>(null)
  const detail = loadedDetail?.conversation_id === selectedId ? loadedDetail : null
  const [messages, setMessages] = useState<OpsMessageItem[]>([])
  const [timeline, setTimeline] = useState<OpsTimelineItem[]>([])
  const [hasOlder, setHasOlder] = useState(false)
  const [oldestSeq, setOldestSeq] = useState<string | null>(null)
  const [newestSeq, setNewestSeq] = useState<string | null>(null)
  const [newestEventId, setNewestEventId] = useState<string | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailNotice, setDetailNotice] = useState('')
  const [takingOver, setTakingOver] = useState(false)
  const [sending, setSending] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [connectionState, setConnectionState] = useState<'live' | 'reconnecting' | 'paused'>('live')
  const [mobilePane, setMobilePane] = useState<MobilePane>(routeConversationId ? 'chat' : 'list')
  const [contextOpenTablet, setContextOpenTablet] = useState(false)

  const [metrics, setMetrics] = useState<MetricsState>({ status: 'loading', snapshot: null })
  const polling = useRef<ReturnType<typeof startMetricsPolling> | null>(null)
  const deskPath = routeConversationId ? `/ops/conversations/${routeConversationId}` : '/ops'

  const filtersRef = useRef(filters)
  const selectedIdRef = useRef(selectedId)
  const newestSeqRef = useRef(newestSeq)
  const newestEventIdRef = useRef(newestEventId)
  const lastActivityRef = useRef(Date.now())
  const errorStreakRef = useRef(0)
  const listInFlightRef = useRef(false)
  const detailInFlightRef = useRef(false)
  const listEpochRef = useRef(0)
  const detailEpochRef = useRef(0)
  const selectionEpoch = useRef(0)
  const listAbortRef = useRef<AbortController | null>(null)
  const detailAbortRef = useRef<AbortController | null>(null)
  const unmountedRef = useRef(false)

  filtersRef.current = filters
  selectedIdRef.current = selectedId
  newestSeqRef.current = newestSeq
  newestEventIdRef.current = newestEventId

  const clearSensitiveState = useCallback(() => {
    polling.current?.stop()
    setMetrics({ status: 'loading', snapshot: null })
    listAbortRef.current?.abort()
    detailAbortRef.current?.abort()
    listEpochRef.current++
    detailEpochRef.current++
    listInFlightRef.current = false
    detailInFlightRef.current = false
    selectedIdRef.current = null
    newestSeqRef.current = null
    newestEventIdRef.current = null
    setInbox({ items: [], nextCursor: null, hasMore: false, paginated: false })
    setBrands([])
    setCounts(emptyCounts)
    setSelectedId(null)
    setDetail(null)
    setMessages([])
    setTimeline([])
    setHasOlder(false)
    setOldestSeq(null)
    setNewestSeq(null)
    setNewestEventId(null)
    setDrafts({})
    setDetailError('')
    setDetailNotice('')
    setListError('')
  }, [])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      listAbortRef.current?.abort()
      detailAbortRef.current?.abort()
    }
  }, [])

  useLayoutEffect(() => {
    setContextOpenTablet(false)
    setSelectedId(routeConversationId)
    if (routeConversationId) setMobilePane('chat')
    else setMobilePane('list')
  }, [routeConversationId])

  const handleUnauthorized = useCallback(() => {
    clearSensitiveState()
    onSessionExpired()
  }, [clearSensitiveState, onSessionExpired])

  useEffect(() => {
    const poll = startMetricsPolling(setMetrics, handleUnauthorized)
    polling.current = poll
    return () => poll.stop()
  }, [session, handleUnauthorized])

  const fetchList = useCallback(async (opts: { reset?: boolean; silent?: boolean } = {}): Promise<boolean> => {
    if (listInFlightRef.current && opts.silent) return true
    if (!opts.silent) {
      listAbortRef.current?.abort()
      setListLoading(true)
    }
    const epoch = ++listEpochRef.current
    const controller = new AbortController()
    listAbortRef.current = controller
    listInFlightRef.current = true
    try {
      const response = await listConversations({ ...filtersRef.current, cursor: undefined }, controller.signal)
      if (unmountedRef.current || epoch !== listEpochRef.current) return false
      setCounts(response.queue_counts)
      setBrands(response.brands)
      setInbox(prev => mergeInboxPage(prev, {
        conversations: response.conversations,
        nextCursor: response.next_cursor,
        hasMore: response.has_more,
        reset: Boolean(opts.reset),
      }))
      setListError('')
      errorStreakRef.current = 0
      setConnectionState(document.hidden ? 'paused' : 'live')
      return true
    } catch (err) {
      if (unmountedRef.current || epoch !== listEpochRef.current) return false
      if (err instanceof ApiError && err.kind === 'aborted') return false
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return false
      }
      errorStreakRef.current = Math.min(errorStreakRef.current + 1, 5)
      setConnectionState('reconnecting')
      if (!opts.silent) {
        setListError(err instanceof ApiError && err.kind === 'network'
          ? 'Network error while loading conversations.'
          : 'Unable to load conversations. Please retry.')
      }
      return true
    } finally {
      if (epoch === listEpochRef.current) {
        listInFlightRef.current = false
        setListLoading(false)
      }
    }
  }, [handleUnauthorized])

  const loadMore = useCallback(async () => {
    const cursor = inbox.nextCursor
    if (!cursor || loadingMore) return
    listAbortRef.current?.abort()
    const epoch = ++listEpochRef.current
    const controller = new AbortController()
    listAbortRef.current = controller
    listInFlightRef.current = true
    setLoadingMore(true)
    try {
      const response = await listConversations({ ...filtersRef.current, cursor }, controller.signal)
      if (unmountedRef.current || epoch !== listEpochRef.current) return
      setInbox(prev => {
        const seen = new Set(prev.items.map(i => i.conversation_id))
        return {
          items: [...prev.items, ...response.conversations.filter(i => !seen.has(i.conversation_id))],
          nextCursor: response.next_cursor,
          hasMore: response.has_more,
          paginated: true,
        }
      })
      setCounts(response.queue_counts)
      setListError('')
    } catch (err) {
      if (unmountedRef.current || epoch !== listEpochRef.current) return
      if (err instanceof ApiError && err.kind === 'aborted') return
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return
      }
      setListError('Unable to load more conversations. Retry when ready.')
    } finally {
      if (epoch === listEpochRef.current) {
        listInFlightRef.current = false
        setLoadingMore(false)
      }
    }
  }, [inbox.nextCursor, loadingMore, handleUnauthorized])

  const fetchSelected = useCallback(async (id: string, opts: { full?: boolean; silent?: boolean } = {}) => {
    if (detailInFlightRef.current && opts.silent) return
    if (opts.full) {
      detailAbortRef.current?.abort()
      setDetailLoading(true)
      setDetailError('')
    }
    const epoch = ++detailEpochRef.current
    const controller = new AbortController()
    detailAbortRef.current = controller
    detailInFlightRef.current = true
    try {
      const afterSeq = opts.full ? undefined : newestSeqRef.current ?? undefined
      const afterEventId = opts.full ? undefined : newestEventIdRef.current ?? undefined
      const [detailRes, messagesRes, timelineRes] = await Promise.all([
        getConversation(id, controller.signal),
        getMessages(id, afterSeq ? { after_seq: afterSeq } : {}, controller.signal),
        getTimeline(id, afterEventId ? { after_event_id: afterEventId } : {}, controller.signal),
      ])
      if (unmountedRef.current || epoch !== detailEpochRef.current || selectedIdRef.current !== id) return
      if (detailRes.conversation?.conversation_id !== id) throw Error('Mismatched conversation')
      setDetail(detailRes.conversation)
      if (opts.full) {
        setMessages(messagesRes.messages)
        setHasOlder(messagesRes.has_older)
        setOldestSeq(messagesRes.oldest_seq)
        setNewestSeq(messagesRes.newest_seq)
        setTimeline(timelineRes.events)
        setNewestEventId(timelineRes.newest_event_id)
      } else {
        if (messagesRes.messages.length > 0) {
          setMessages(prev => {
            const seen = new Set(prev.map(m => m.sequence))
            return [...prev, ...messagesRes.messages.filter(m => !seen.has(m.sequence))]
              .sort((a, b) => compareBigIntStrings(a.sequence, b.sequence))
          })
          setNewestSeq(curr => maxBigIntString(curr, messagesRes.newest_seq))
        }
        if (timelineRes.events.length > 0) {
          setTimeline(prev => {
            const seen = new Set(prev.map(e => e.event_id))
            return [...prev, ...timelineRes.events.filter(e => !seen.has(e.event_id))]
              .sort((a, b) => compareBigIntStrings(a.event_id, b.event_id))
          })
        }
        setNewestEventId(curr => maxBigIntString(curr, timelineRes.newest_event_id))
      }
      setDetailError('')
      errorStreakRef.current = 0
      setConnectionState(document.hidden ? 'paused' : 'live')
    } catch (err) {
      if (unmountedRef.current || epoch !== detailEpochRef.current || selectedIdRef.current !== id) return
      if (err instanceof ApiError && err.kind === 'aborted') return
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return
      }
      if (err instanceof ApiError && err.kind === 'missing') {
        setDetail(null)
        setMessages([])
        setTimeline([])
        setDetailError('Conversation not found or unavailable in your tenant.')
        return
      }
      errorStreakRef.current = Math.min(errorStreakRef.current + 1, 5)
      setConnectionState('reconnecting')
      if (!opts.silent) setDetailError('Unable to load conversation details. Please retry.')
    } finally {
      if (epoch === detailEpochRef.current) {
        detailInFlightRef.current = false
        setDetailLoading(false)
      }
    }
  }, [handleUnauthorized])

  const loadOlderMessages = useCallback(async () => {
    const id = selectedIdRef.current
    if (!id || !oldestSeq || loadingOlder) return
    setLoadingOlder(true)
    const epoch = selectionEpoch.current
    try {
      const res = await getMessages(id, { before_seq: oldestSeq })
      if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
      setMessages(prev => {
        const seen = new Set(prev.map(m => m.sequence))
        return [...res.messages.filter(m => !seen.has(m.sequence)), ...prev]
          .sort((a, b) => compareBigIntStrings(a.sequence, b.sequence))
      })
      setHasOlder(res.has_older)
      setOldestSeq(curr => minBigIntString(curr, res.oldest_seq))
    } catch (err) {
      if (unmountedRef.current || selectionEpoch.current !== epoch) return
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return
      }
      setDetailError('Unable to load older messages. Retry shortly.')
    } finally {
      if (selectionEpoch.current === epoch) setLoadingOlder(false)
    }
  }, [oldestSeq, loadingOlder, handleUnauthorized])

  useEffect(() => {
    void fetchList({ reset: true })
  }, [filters, fetchList])

  useLayoutEffect(() => {
    newestSeqRef.current = null
    newestEventIdRef.current = null
    selectionEpoch.current++
    setSending(false)
    setTakingOver(false)
    setLoadingOlder(false)
    setDetail(null)
    setMessages([])
    setTimeline([])
    setHasOlder(false)
    setOldestSeq(null)
    setNewestSeq(null)
    setNewestEventId(null)
    setDetailError('')
    setDetailNotice('')
    if (selectedId) {
      void fetchSelected(selectedId, { full: true })
    } else {
      detailAbortRef.current?.abort()
      detailEpochRef.current++
    }
  }, [selectedId, fetchSelected])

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

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false

    const schedule = () => {
      if (stopped || document.hidden) return
      const idle = Date.now() - lastActivityRef.current > idleThresholdMs
      const base = idle ? idlePollMs : basePollMs
      const delay = errorStreakRef.current > 0
        ? Math.min(maxErrorBackoffMs, basePollMs * 2 ** errorStreakRef.current)
        : base
      timer = setTimeout(async () => {
        if (stopped || document.hidden || unmountedRef.current) return
        const ok = await fetchList({ silent: true })
        if (!ok || stopped || document.hidden || unmountedRef.current) return
        if (selectedIdRef.current) {
          await fetchSelected(selectedIdRef.current, { silent: true })
        }
        if (!stopped && !document.hidden && !unmountedRef.current) schedule()
      }, delay)
    }

    const onVisibility = () => {
      if (timer) clearTimeout(timer)
      if (document.hidden) {
        setConnectionState('paused')
        return
      }
      lastActivityRef.current = Date.now()
      setConnectionState(errorStreakRef.current > 0 ? 'reconnecting' : 'live')
      void fetchList({ silent: true }).then(ok => {
        if (!ok || stopped || document.hidden || unmountedRef.current) return
        if (selectedIdRef.current) void fetchSelected(selectedIdRef.current, { silent: true })
      })
      schedule()
    }

    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [fetchList, fetchSelected])

  const handleSelectQueue = (queue: OpsQueue) => {
    if (overview) onNavigate(deskPath)
    setContextOpenTablet(false)
    setFilters(prev => ({ ...prev, queue, cursor: undefined }))
    setMobilePane('list')
  }

  const handleChangeFilters = (patch: Partial<ListFilters>) => {
    setFilters(prev => ({ ...prev, ...patch, cursor: undefined }))
  }

  const handleClearFilters = () => {
    setFilters(prev => ({ queue: prev.queue }))
  }

  const handleSelectConversation = (id: string) => {
    setContextOpenTablet(false)
    setSelectedId(id)
    setMobilePane('chat')
    onNavigate(`/ops/conversations/${id}`)
  }

  const [syncing, setSyncing] = useState(false)
  const [syncStatus, setSyncStatus] = useState('')
  async function handleSync() {
    if (syncing) return
    setSyncing(true)
    setSyncStatus('')
    try {
      const summary = await syncTms()
      setSyncStatus(`${summary.inserted} new reports`)
      await fetchList({ silent: true })
      void polling.current?.refresh()
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return handleUnauthorized()
      if (error instanceof ApiError && error.status === 409) await fetchList({ silent: true })
      setSyncStatus(error instanceof ApiError && error.status === 429 ? 'Try again in a minute.' : 'Sync unavailable.')
    } finally { setSyncing(false) }
  }

  const handleTakeOver = async (target?: import('../../shared/ops.ts').ReleaseTarget | 'reconcile') => {
    if (!detail || takingOver) return
    const epoch = selectionEpoch.current
    const id = detail.conversation_id
    setTakingOver(true)
    setDetailError('')
    setDetailNotice('')
    try {
      if (target === 'reconcile') {
        const { results } = await reconcileConversation(id, detail.version)
        if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
        setDetailNotice('TMS check · ' + results.map(r => r.reason.replaceAll('_', ' ')).join(', '))
        await Promise.all([fetchList({ silent: true }), fetchSelected(id, { silent: true })])
        return
      }
      const res = await takeOverConversation(id, detail.version, target)
      if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
      if (res.conversation.conversation_id !== id) throw Error('Mismatched conversation')
      setDetail(res.conversation)
      setDetailNotice(target === 'bot' ? 'Returned to bot.' : target ? 'Released to queue.' :
        res.changed ? 'You now own this conversation.' : 'You already own this conversation.')
      await Promise.all([fetchList({ silent: true }), fetchSelected(id, { silent: true })])
    } catch (err) {
      if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return
      }
      if (err instanceof ApiError && err.kind === 'conflict') {
        if (err.code === 'already_assigned') {
          setDetailNotice('Another operator already took over this conversation. View refreshed.')
        } else if (err.code === 'suppressed') {
          setDetailNotice('Customer sent STOP. Conversation is suppressed and read-only.')
        } else if (err.code === 'closed') {
          setDetailNotice('Conversation is already closed. View refreshed.')
        } else {
          setDetailNotice('Conversation changed. Check the refreshed view.')
        }
        await Promise.all([fetchList({ silent: true }), fetchSelected(id, { silent: true })])
      } else {
        setDetailError('Could not verify the update. Refresh before retrying.')
        await fetchSelected(id, { silent: true })
      }
    } finally {
      if (selectionEpoch.current === epoch) setTakingOver(false)
    }
  }

  const sendReply = async (action: { kind: 'text'; text: string } | { kind: 'template'; templateId: OpsTemplateId; language: OpsLanguage }) => {
    if (!detail || sending) return
    const epoch = selectionEpoch.current
    const id = detail.conversation_id
    setSending(true)
    setDetailError('')
    setDetailNotice('')
    try {
      const res = action.kind === 'text'
        ? await sendTextReply(id, detail.version, action.text)
        : await sendTemplateReply(id, detail.version, action.templateId, action.language)
      if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
      setMessages(prev => prev.some(m => m.sequence === res.message.sequence)
        ? prev
        : [...prev, res.message].sort((a, b) => compareBigIntStrings(a.sequence, b.sequence)))
      setNewestSeq(curr => maxBigIntString(curr, res.message.sequence))
      setDetail(prev => prev && prev.conversation_id === id
        ? { ...prev, version: res.conversation_version, state: res.conversation_state }
        : prev)
      if (action.kind === 'text') {
        setDrafts(prev => ({ ...prev, [id]: '' }))
      }
      await Promise.all([fetchList({ silent: true }), fetchSelected(id, { silent: true })])
    } catch (err) {
      if (unmountedRef.current || selectedIdRef.current !== id || selectionEpoch.current !== epoch) return
      if (err instanceof ApiError && err.kind === 'unauthorized') {
        handleUnauthorized()
        return
      }
      if (err instanceof ApiError && err.kind === 'policy_rejected') {
        setDetailError(policyRejectionMessage(err.reason))
      } else if (err instanceof ApiError && err.kind === 'forbidden') {
        setDetailNotice('Another operator owns this conversation. You cannot send replies here.')
        await fetchSelected(id, { silent: true })
      } else if (err instanceof ApiError && err.kind === 'conflict') {
        if (err.code === 'suppressed') {
          setDetailNotice('Reply blocked: customer sent STOP. No message was sent.')
        } else if (err.code === 'version_conflict') {
          setDetailNotice('Conversation updated before your message sent. Your draft was kept—review the latest messages before resending.')
        } else {
          setDetailNotice('Ownership or state changed before sending. View refreshed.')
        }
        await Promise.all([fetchList({ silent: true }), fetchSelected(id, { silent: true })])
      } else if (err instanceof ApiError && err.kind === 'network') {
        setDetailError('Network outcome unknown. Do not blindly resend—refreshing conversation to check whether your reply saved.')
        await fetchSelected(id, { silent: true })
      } else {
        setDetailError('Reply could not be sent. Your draft was kept; refresh before retrying.')
        await fetchSelected(id, { silent: true })
      }
    } finally {
      if (selectionEpoch.current === epoch) setSending(false)
    }
  }

  const handleLogout = async () => {
    if (loggingOut) return
    polling.current?.stop()
    setMetrics({ status: 'loading', snapshot: null })
    setLoggingOut(true)
    try {
      await logoutOperator()
    } catch {
      // Clear local state regardless of network failure.
    } finally {
      clearSensitiveState()
      setLoggingOut(false)
      onLoggedOut()
    }
  }

  return (
    <div className={`ops-shell ${overview ? 'show-overview' : ''} pane-${mobilePane} ${contextOpenTablet ? 'tablet-context-open' : ''}`}>
      <QueueSidebar
        overview={overview}
        onOverview={() => onNavigate(overview ? deskPath : deskPath + '#overview')}
        activeQueue={filters.queue}
        counts={counts}
        session={session}
        connectionState={connectionState}
        onSelectQueue={handleSelectQueue}
        onLogout={handleLogout}
        loggingOut={loggingOut} onSync={handleSync} syncing={syncing} syncStatus={syncStatus}
      />

      {overview && (
        <OpsOverview guest={!session} state={metrics} refresh={() => void polling.current?.refresh()} />
      )}

      <nav className="mobile-tabs" aria-label="Workspace view">
        <button
          type="button"
          aria-pressed={mobilePane === 'list'}
          onClick={() => setMobilePane('list')}
        >
          Inbox
        </button>
        <button
          type="button"
          aria-pressed={mobilePane === 'chat'}
          disabled={!selectedId}
          onClick={() => setMobilePane('chat')}
        >
          Conversation
        </button>
        <button
          type="button"
          aria-pressed={mobilePane === 'context'}
          disabled={!selectedId}
          onClick={() => setMobilePane('context')}
        >
          Context
        </button>
      </nav>

      <ConversationList
        queue={filters.queue}
        filters={filters}
        brands={brands}
        items={inbox.items}
        selectedId={selectedId}
        loading={listLoading}
        loadingMore={loadingMore}
        hasMore={inbox.hasMore}
        error={listError}
        onChangeFilters={handleChangeFilters}
        onClearFilters={handleClearFilters}
        onSelectConversation={handleSelectConversation}
        onLoadMore={loadMore}
        onRetry={() => void fetchList({ reset: true })}
      />

      <ConversationPanel key={'chat-' + selectedId}
        review={session === null}
        conversation={detail}
        messages={detail ? messages : []}
        hasOlder={hasOlder}
        loading={detailLoading}
        loadingOlder={loadingOlder}
        error={detailError}
        notice={detailNotice}
        takingOver={takingOver}
        sending={sending}
        draft={selectedId ? drafts[selectedId] ?? '' : ''}
        onChangeDraft={text => {
          if (!selectedId) return
          setDrafts(prev => ({ ...prev, [selectedId]: text }))
        }}
        onOpenContext={() => {
          setContextOpenTablet(open => !open)
        }}
        onRetry={() => { if (selectedId) void fetchSelected(selectedId, { full: true }) }}
        onLoadOlder={() => void loadOlderMessages()}
        onTakeOver={() => void handleTakeOver()} onRelease={handleTakeOver}
        onSendText={text => void sendReply({ kind: 'text', text })}
        onSendTemplate={(templateId, language) => void sendReply({ kind: 'template', templateId, language })}
      />

      <ContextPanel key={'context-' + selectedId}
        conversation={detail}
        timeline={detail ? timeline : []}
        busy={sending || takingOver} onReconcile={session ? () => void handleTakeOver('reconcile') : undefined}
        onCloseMobile={() => setContextOpenTablet(false)}
      />
    </div>
  )
}
