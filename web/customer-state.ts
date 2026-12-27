import {
  customerForbiddenCharPattern,
  customerJsonMaxBytes,
  customerMessageMaxLength,
  type CustomerHistory,
  type CustomerMessage,
} from '../shared/customer.ts'
import type { OpsLanguage } from '../shared/ops.ts'
import { compareBigIntStrings, maxBigIntString, minBigIntString } from './inbox-state.ts'

export const customerActivePollMs = 3000
export const customerIdlePollMs = 10_000
export const customerIdleThresholdMs = 60_000
export const customerMaxBackoffMs = 30_000
export const customerMaxCatchUpPages = 10

const utf8Encoder = new TextEncoder()

const istDateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const istDayLabelFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
})

const istClockFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
})

const istFullFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
})

export function istDateKey(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return istDateKeyFormatter.format(date)
}

export function formatCustomerDayLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return istDayLabelFormatter.format(date)
}

export function formatCustomerClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return `${istClockFormatter.format(date)} IST`
}

export function formatCustomerTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return `${istFullFormatter.format(date)} IST`
}

export function shouldGroupMessages(prev: CustomerMessage, next: CustomerMessage): boolean {
  if (prev.sender !== next.sender) return false
  if (istDateKey(prev.created_at) !== istDateKey(next.created_at)) return false
  const prevMs = Date.parse(prev.created_at)
  const nextMs = Date.parse(next.created_at)
  if (Number.isNaN(prevMs) || Number.isNaN(nextMs)) return false
  const delta = nextMs - prevMs
  return delta >= 0 && delta <= 5 * 60_000
}

export type CustomerTimelineState = {
  conversationId: string | null
  awb: string | null
  language: OpsLanguage | null
  state: CustomerHistory['state'] | null
  support: CustomerHistory['support']
  canSend: boolean
  messages: CustomerMessage[]
  hasOlder: boolean
  hasMore: boolean
  oldestSeq: string | null
  newestSeq: string | null
}

export function emptyCustomerTimelineState(): CustomerTimelineState {
  return {
    conversationId: null,
    awb: null,
    language: null,
    state: null,
    support: null,
    canSend: false,
    messages: [],
    hasOlder: false,
    hasMore: false,
    oldestSeq: null,
    newestSeq: null,
  }
}

export function mergeCustomerMessages(
  existing: readonly CustomerMessage[],
  incoming: readonly CustomerMessage[],
): CustomerMessage[] {
  const bySeq = new Map<string, CustomerMessage>()
  for (const item of existing) bySeq.set(item.sequence, item)
  for (const item of incoming) bySeq.set(item.sequence, item)
  return [...bySeq.values()].sort((a, b) => compareBigIntStrings(a.sequence, b.sequence))
}

export type ApplyHistoryMode = 'bootstrap' | 'incremental' | 'older' | 'recent_refresh'

export type ApplyHistoryResult =
  | { ok: true; state: CustomerTimelineState; added: CustomerMessage[] }
  | { ok: false; reason: 'conversation_changed' }

export function applyHistoryPage(
  prev: CustomerTimelineState,
  page: CustomerHistory,
  mode: ApplyHistoryMode,
): ApplyHistoryResult {
  const pageId = page.conversation_id.toLowerCase()
  if (prev.conversationId !== null && prev.conversationId.toLowerCase() !== pageId) {
    return { ok: false, reason: 'conversation_changed' }
  }

  const prevSeqs = new Set(prev.messages.map(m => m.sequence))
  const added = page.messages.filter(m => !prevSeqs.has(m.sequence))

  if (mode === 'bootstrap') {
    const messages = mergeCustomerMessages([], page.messages)
    return {
      ok: true,
      added: [],
      state: {
        conversationId: pageId,
        awb: page.shipment.awb,
        language: page.language,
        state: page.state,
        support: page.support,
        canSend: page.can_send,
        messages,
        hasOlder: page.has_older,
        hasMore: page.has_more,
        oldestSeq: messages[0]?.sequence ?? null,
        newestSeq: messages.at(-1)?.sequence ?? null,
      },
    }
  }

  if (mode === 'older') {
    // Older pages must NEVER overwrite newer state, support, can_send, language, shipment or newest cursor.
    const messages = mergeCustomerMessages(prev.messages, page.messages)
    const nextOldest = page.messages.length > 0 ? minBigIntString(prev.oldestSeq, page.oldest_seq) : prev.oldestSeq
    return {
      ok: true,
      added: [],
      state: {
        ...prev,
        conversationId: prev.conversationId ?? pageId,
        messages,
        hasOlder: page.messages.length > 0 ? page.has_older : false,
        oldestSeq: nextOldest,
      },
    }
  }

  if (mode === 'incremental') {
    const messages = mergeCustomerMessages(prev.messages, page.messages)
    const nextNewest = maxBigIntString(prev.newestSeq, page.newest_seq)
    const nextOldest = prev.oldestSeq ?? page.oldest_seq
    return {
      ok: true,
      added,
      state: {
        ...prev,
        conversationId: prev.conversationId ?? pageId,
        awb: page.shipment.awb,
        language: page.language,
        state: page.state,
        support: page.support,
        canSend: page.can_send,
        messages,
        hasMore: page.has_more,
        oldestSeq: nextOldest,
        newestSeq: nextNewest,
      },
    }
  }

  // recent_refresh: update metadata and merge overlapping tail without dropping already-loaded older history
  // unless there is an unbridged sequence gap between existing tail and refreshed page.
  const hasGap = Boolean(
    prev.messages.length > 0 &&
    prev.newestSeq !== null &&
    page.oldest_seq !== null &&
    BigInt(page.oldest_seq) > BigInt(prev.newestSeq) + 1n,
  )
  if (hasGap) {
    const messages = mergeCustomerMessages([], page.messages)
    return {
      ok: true,
      added,
      state: {
        conversationId: pageId,
        awb: page.shipment.awb,
        language: page.language,
        state: page.state,
        support: page.support,
        canSend: page.can_send,
        messages,
        hasOlder: page.has_older,
        hasMore: false,
        oldestSeq: messages[0]?.sequence ?? null,
        newestSeq: messages.at(-1)?.sequence ?? null,
      },
    }
  }

  const messages = mergeCustomerMessages(prev.messages, page.messages)
  const adoptOlderBoundary =
    prev.oldestSeq === null ||
    (page.oldest_seq !== null && BigInt(page.oldest_seq) <= BigInt(prev.oldestSeq))
  return {
    ok: true,
    added,
    state: {
      conversationId: pageId,
      awb: page.shipment.awb,
      language: page.language,
      state: page.state,
      support: page.support,
      canSend: page.can_send,
      messages,
      hasOlder: adoptOlderBoundary ? page.has_older : prev.hasOlder,
      hasMore: false,
      oldestSeq: adoptOlderBoundary ? page.oldest_seq : prev.oldestSeq,
      newestSeq: maxBigIntString(prev.newestSeq, page.newest_seq),
    },
  }
}

export function measureMessageJsonBytes(text: string): number {
  return utf8Encoder.encode(JSON.stringify({ text })).byteLength
}

export type DraftValidationError = 'blank' | 'too_long_chars' | 'too_long_bytes' | 'invalid_chars'

export function validateCustomerDraft(text: string): DraftValidationError | null {
  if (text.trim().length === 0) return 'blank'
  if (text.length > customerMessageMaxLength) return 'too_long_chars'
  if (customerForbiddenCharPattern.test(text)) return 'invalid_chars'
  if (measureMessageJsonBytes(text) > customerJsonMaxBytes) return 'too_long_bytes'
  return null
}

export type ReconciliationResult = 'matched_text' | 'new_activity' | 'not_observed'

export function reconcileUncertainSend(
  baselineNewestSeq: string | null,
  draftText: string,
  messages: readonly CustomerMessage[],
): ReconciliationResult {
  const baseline = baselineNewestSeq !== null ? BigInt(baselineNewestSeq) : null
  const fresh = messages.filter(m => baseline === null || BigInt(m.sequence) > baseline)
  if (fresh.length === 0) return 'not_observed'
  const target = draftText.trim()
  if (fresh.some(m => m.sender === 'customer' && m.text !== null && m.text.trim() === target)) {
    return 'matched_text'
  }
  return 'new_activity'
}

export function newMessagesForAnnouncement(
  prevNewestSeq: string | null,
  added: readonly CustomerMessage[],
): CustomerMessage[] {
  if (prevNewestSeq === null || added.length === 0) return []
  const cutoff = BigInt(prevNewestSeq)
  return added
    .filter(m => BigInt(m.sequence) > cutoff)
    .sort((a, b) => compareBigIntStrings(a.sequence, b.sequence))
}

export function computePollDelayMs(options: {
  idle: boolean
  errorStreak: number
  retryAfterSeconds?: number
}): number {
  let delay = options.errorStreak > 0
    ? Math.min(customerMaxBackoffMs, customerActivePollMs * 2 ** Math.min(options.errorStreak, 4))
    : options.idle
      ? customerIdlePollMs
      : customerActivePollMs
  if (options.retryAfterSeconds !== undefined && options.retryAfterSeconds > 0) {
    delay = Math.max(delay, Math.min(300_000, options.retryAfterSeconds * 1000))
  }
  return delay
}

export type VisibilityResumeAction =
  | { kind: 'pause' }
  | { kind: 'wait_reconcile'; delayMs: number }
  | { kind: 'run_reconcile' }
  | { kind: 'poll' }

export function computeVisibilityResumeAction(options: {
  hidden: boolean
  hasDeferredReconcile: boolean
  deferredDueAtMs: number
  nowMs: number
}): VisibilityResumeAction {
  if (options.hidden) return { kind: 'pause' }
  if (options.hasDeferredReconcile) {
    const remaining = options.deferredDueAtMs - options.nowMs
    if (remaining > 0) return { kind: 'wait_reconcile', delayMs: remaining }
    return { kind: 'run_reconcile' }
  }
  return { kind: 'poll' }
}

export function computeAnchoredScrollTop(options: {
  currentScrollTop: number
  elementTop: number
  containerTop: number
  savedOffsetTop: number
}): number {
  const currentOffset = options.elementTop - options.containerTop
  return options.currentScrollTop + (currentOffset - options.savedOffsetTop)
}

export { isStop as isLikelyStopPhrase } from '../shared/withdrawal.ts'

export type PendingReply = { binding: string; baseline: string | null; text: string; revealAt: number }

// Project only the chat view. The canonical timeline and both cursors always
// advance, even when a poll beats the POST or fetches the same page twice.
export function replyView(state: CustomerTimelineState, pending: PendingReply | null, now: number) {
  const { messages, support } = state
  if (!pending || pending.binding !== state.conversationId)
    return { messages, typing: false, optimistic: null }
  const inbound = messages.findIndex(m => m.sender === 'customer' && m.text === pending.text &&
    (!pending.baseline || BigInt(m.sequence) > BigInt(pending.baseline)))
  if (support === 'human' || support === 'waiting' || state.state === 'processing')
    return { messages, typing: false, optimistic: inbound < 0 ? pending.text : null }
  const reply = inbound < 0 ? -1 : messages.findIndex((m, index) => index > inbound && m.sender === 'assistant')
  const hide = reply >= 0 && now < pending.revealAt && !messages.slice(reply).some(m => m.sender === 'human')
  return {
    messages: hide ? messages.slice(0, reply) : messages,
    typing: hide || (reply < 0 && support === 'automated'),
    optimistic: inbound < 0 ? pending.text : null,
  }
}
