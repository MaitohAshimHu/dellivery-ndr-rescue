import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  customerConversationHeader,
  customerHistorySchema,
  type CustomerHistory,
  type CustomerMessage,
} from '../shared/customer.ts'
import {
  CustomerApiError,
  exchangeCustomerGrant,
  getCustomerHistory,
  logoutCustomer,
  parseRetryAfterSeconds,
  sendCustomerMessage,
  sendCustomerStop,
} from '../web/customer-api.ts'
import { customerSupportLabel, getCustomerCopy } from '../web/customer-i18n.ts'
import {
  applyHistoryPage,
  computeAnchoredScrollTop,
  computePollDelayMs,
  computeVisibilityResumeAction,
  emptyCustomerTimelineState,
  formatCustomerClock,
  isLikelyStopPhrase,
  measureMessageJsonBytes,
  mergeCustomerMessages,
  newMessagesForAnnouncement,
  reconcileUncertainSend,
  shouldGroupMessages,
  validateCustomerDraft,
} from '../web/customer-state.ts'

const convA = '11111111-1111-4111-8111-111111111111'
const convB = '22222222-2222-4222-8222-222222222222'
const grantA = 'G'.repeat(43)

function msg(
  sequence: string,
  sender: CustomerMessage['sender'] = 'assistant',
  text: string | null = `Message ${sequence}`,
  createdAt = '2026-12-25T10:00:00.000Z',
  retention: CustomerMessage['retention'] = text === null ? 'expired' : 'available',
): CustomerMessage {
  return { sequence, sender, created_at: createdAt, text, retention }
}

function page(overrides: Partial<CustomerHistory> = {}): CustomerHistory {
  const messages = overrides.messages ?? [msg('10')]
  return {
    conversation_id: convA,
    shipment: { awb: 'AWBDEMO001' },
    language: 'en',
    state: 'open',
    support: 'automated',
    can_send: true,
    messages,
    has_older: false,
    has_more: false,
    oldest_seq: messages[0]?.sequence ?? null,
    newest_seq: messages.at(-1)?.sequence ?? null,
    ...overrides,
  }
}

describe('customer chat shared schemas and state helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('validates the 20A customer history schema strictly including retention and bounds', () => {
    const valid = page({
      messages: [
        msg('9', 'customer', null, '2026-12-25T10:00:00.000Z', 'expired'),
        msg('10', 'human', 'Checking your slot now', '2026-12-25T10:01:00.000Z', 'available'),
        msg('9007199254740993', 'assistant', null, '2026-12-25T10:02:00.000Z', 'unavailable'),
      ],
      has_older: true,
    })
    expect(customerHistorySchema.safeParse(valid).success).toBe(true)

    // Reject extra internal fields.
    expect(customerHistorySchema.safeParse({ ...valid, tenant_id: 'demo-a' }).success).toBe(false)
    // Reject invalid actor.
    expect(customerHistorySchema.safeParse(page({ messages: [msg('1', 'system' as CustomerMessage['sender'])] })).success).toBe(false)
    // Reject inconsistent retention/text pairing.
    expect(customerHistorySchema.safeParse(page({ messages: [msg('1', 'assistant', 'leaked', '2026-12-25T10:00:00.000Z', 'expired')] })).success).toBe(false)
    expect(customerHistorySchema.safeParse(page({ messages: [msg('1', 'assistant', null, '2026-12-25T10:00:00.000Z', 'available')] })).success).toBe(false)
    // Reject inconsistent oldest_seq/newest_seq.
    expect(customerHistorySchema.safeParse({ ...valid, oldest_seq: '10' }).success).toBe(false)
    expect(customerHistorySchema.safeParse(page({ messages: [], oldest_seq: '1', newest_seq: '1' })).success).toBe(false)
    // Reject malformed bigint sequence.
    expect(customerHistorySchema.safeParse(page({ messages: [msg('9223372036854775808')] })).success).toBe(false)
  })

  it('merges and deduplicates messages chronologically using BigInt sequence comparison', () => {
    const merged = mergeCustomerMessages(
      [msg('9'), msg('10'), msg('9007199254740992')],
      [msg('2'), msg('10', 'assistant', 'Updated retention', '2026-12-25T10:00:00.000Z'), msg('9007199254740993'), msg('9007199254740991')],
    )
    expect(merged.map(m => m.sequence)).toEqual([
      '2',
      '9',
      '10',
      '9007199254740991',
      '9007199254740992',
      '9007199254740993',
    ])
    expect(merged[2]?.text).toBe('Updated retention')
  })

  it('prevents older-history pages from overwriting newer state, support or can_send', () => {
    const initial = applyHistoryPage(
      emptyCustomerTimelineState(),
      page({
        state: 'processing',
        support: 'human',
        can_send: true,
        language: 'hi',
        messages: [msg('10'), msg('11')],
        has_older: true,
      }),
      'bootstrap',
    )
    expect(initial.ok).toBe(true)
    if (!initial.ok) return

    const older = applyHistoryPage(
      initial.state,
      page({
        state: 'open',
        support: 'automated',
        can_send: false,
        language: 'en',
        messages: [msg('8'), msg('9')],
        has_older: true,
        has_more: false,
      }),
      'older',
    )
    expect(older.ok).toBe(true)
    if (!older.ok) return
    expect(older.state.state).toBe('processing')
    expect(older.state.support).toBe('human')
    expect(older.state.canSend).toBe(true)
    expect(older.state.language).toBe('hi')
    expect(older.state.oldestSeq).toBe('8')
    expect(older.state.newestSeq).toBe('11')
    expect(older.state.hasOlder).toBe(true)
    expect(older.state.messages.map(m => m.sequence)).toEqual(['8', '9', '10', '11'])
    expect(older.added).toEqual([])
  })

  it.each(['en', 'hinglish', 'hi', 'ta'] as const)('distinguishes waiting and assigned support in %s', language => {
    const copy = getCustomerCopy(language)
    expect(copy.humanWaitingNote).toBeTruthy()
    expect(copy.humanWaitingNote).not.toEqual(copy.humanOwnedNote)
    expect(customerSupportLabel(copy, 'waiting')).toBeTruthy()
    expect(customerSupportLabel(copy, 'waiting')).not.toEqual(customerSupportLabel(copy, 'human'))
    expect(customerSupportLabel(copy, null)).toBeNull()
  })

  it('updates ownership/state on empty incremental polls while preserving newest_seq and has_older', () => {
    const boot = applyHistoryPage(
      emptyCustomerTimelineState(),
      page({
        state: 'open',
        support: 'automated',
        can_send: true,
        messages: [msg('10'), msg('11')],
        has_older: true,
      }),
      'bootstrap',
    )
    if (!boot.ok) throw Error('expected ok')

    const waiting = applyHistoryPage(boot.state, customerHistorySchema.parse(page({
      support: 'waiting', messages: [],
    })), 'incremental')
    if (!waiting.ok) throw Error('expected waiting state')
    expect(waiting.state.support).toBe('waiting')
    expect(waiting.state.canSend).toBe(true)
    const poll = applyHistoryPage(
      waiting.state,
      page({
        state: 'open',
        support: 'human',
        can_send: true,
        messages: [],
        oldest_seq: null,
        newest_seq: null,
        has_older: false,
        has_more: false,
      }),
      'incremental',
    )
    expect(poll.ok).toBe(true)
    if (!poll.ok) return
    expect(poll.state.support).toBe('human')
    expect(poll.state.newestSeq).toBe('11')
    expect(poll.state.oldestSeq).toBe('10')
    expect(poll.state.hasOlder).toBe(true)
    expect(poll.state.messages.map(m => m.sequence)).toEqual(['10', '11'])
  })

  it('handles recent_refresh with overlap and gap detection, and rejects mismatched conversation_id', () => {
    const boot = applyHistoryPage(
      emptyCustomerTimelineState(),
      page({ messages: [msg('1'), msg('2'), msg('3')], has_older: true }),
      'bootstrap',
    )
    if (!boot.ok) throw Error('expected ok')

    const wrongConv = applyHistoryPage(boot.state, page({ conversation_id: convB }), 'incremental')
    expect(wrongConv).toEqual({ ok: false, reason: 'conversation_changed' })

    const overlap = applyHistoryPage(
      boot.state,
      page({
        state: 'closed',
        support: null,
        can_send: false,
        messages: [msg('2'), msg('3'), msg('4', 'assistant', 'Verified receipt saved.')],
        has_older: true,
      }),
      'recent_refresh',
    )
    expect(overlap.ok).toBe(true)
    if (!overlap.ok) return
    expect(overlap.state.messages.map(m => m.sequence)).toEqual(['1', '2', '3', '4'])
    expect(overlap.state.oldestSeq).toBe('1')
    expect(overlap.state.state).toBe('closed')
    expect(overlap.state.canSend).toBe(false)

    // Large jump replaces scrollback cleanly instead of leaving an invisible hole.
    const gapped = applyHistoryPage(
      boot.state,
      page({ messages: [msg('100'), msg('101')], has_older: true }),
      'recent_refresh',
    )
    expect(gapped.ok).toBe(true)
    if (!gapped.ok) return
    expect(gapped.state.messages.map(m => m.sequence)).toEqual(['100', '101'])
    expect(gapped.state.oldestSeq).toBe('100')
    expect(gapped.state.newestSeq).toBe('101')
  })

  it('validates drafts for blank, 2000-char limit, control chars and 4 KiB JSON byte limit (Tamil/Hindi)', () => {
    expect(validateCustomerDraft('   \n\t ')).toBe('blank')
    expect(validateCustomerDraft('Tomorrow morning')).toBeNull()
    expect(validateCustomerDraft('a'.repeat(2000))).toBeNull()
    expect(validateCustomerDraft('a'.repeat(2001))).toBe('too_long_chars')
    expect(validateCustomerDraft('hello\u0007world')).toBe('invalid_chars')

    // 1500 Tamil characters is <= 2000 UTF-16 code units, yet > 4096 UTF-8 JSON bytes!
    const tamilLong = 'த'.repeat(1500)
    expect(tamilLong.length).toBe(1500)
    expect(measureMessageJsonBytes(tamilLong)).toBeGreaterThan(4096)
    expect(validateCustomerDraft(tamilLong)).toBe('too_long_bytes')
  })

  it('reconciles uncertain sends conservatively against canonical messages after baseline sequence', () => {
    expect(reconcileUncertainSend('10', 'Tomorrow morning', [msg('10', 'customer', 'Tomorrow morning')]))
      .toBe('not_observed')
    expect(reconcileUncertainSend('10', 'Tomorrow morning', [
      msg('10', 'assistant', 'Hi'),
      msg('11', 'customer', 'Tomorrow morning'),
    ])).toBe('matched_text')
    expect(reconcileUncertainSend('10', 'Tomorrow morning', [
      msg('11', 'human', 'Checking now'),
    ])).toBe('new_activity')
    expect(reconcileUncertainSend(null, 'First note', [
      msg('1', 'customer', 'First note'),
    ])).toBe('matched_text')
  })

  it('computes polling backoff with Retry-After, IST formatting, grouping, announcements and STOP hints', () => {
    expect(computePollDelayMs({ idle: false, errorStreak: 0 })).toBe(3000)
    expect(computePollDelayMs({ idle: true, errorStreak: 0 })).toBe(10_000)
    expect(computePollDelayMs({ idle: false, errorStreak: 2 })).toBe(12_000)
    expect(computePollDelayMs({ idle: false, errorStreak: 9 })).toBe(30_000)
    expect(computePollDelayMs({ idle: false, errorStreak: 1, retryAfterSeconds: 45 })).toBe(45_000)

    expect(parseRetryAfterSeconds('15')).toBe(15)
    expect(parseRetryAfterSeconds('999999')).toBe(86_400)
    expect(parseRetryAfterSeconds('bad-header')).toBeUndefined()
    const future = new Date(Date.now() + 20_000).toUTCString()
    const parsedDate = parseRetryAfterSeconds(future)
    expect(parsedDate).toBeGreaterThanOrEqual(18)
    expect(parsedDate).toBeLessThanOrEqual(22)

    expect(formatCustomerClock('2026-12-25T12:00:00.000Z')).toContain('IST')

    expect(shouldGroupMessages(
      msg('1', 'assistant', 'a', '2026-12-25T10:00:00.000Z'),
      msg('2', 'assistant', 'b', '2026-12-25T10:04:00.000Z'),
    )).toBe(true)
    expect(shouldGroupMessages(
      msg('1', 'assistant', 'a', '2026-12-25T10:00:00.000Z'),
      msg('2', 'human', 'b', '2026-12-25T10:01:00.000Z'),
    )).toBe(false)
    expect(shouldGroupMessages(
      msg('1', 'assistant', 'a', '2026-12-25T18:29:00.000Z'), // 23:59 IST
      msg('2', 'assistant', 'b', '2026-12-25T18:31:00.000Z'), // 00:01 IST next day
    )).toBe(false)

    // Initial history never announces; incremental polls announce only newer messages.
    expect(newMessagesForAnnouncement(null, [msg('1'), msg('2')])).toEqual([])
    expect(newMessagesForAnnouncement('10', [msg('10'), msg('11'), msg('12')]).map(m => m.sequence))
      .toEqual(['11', '12'])

    expect(isLikelyStopPhrase('STOP')).toBe(true)
    expect(isLikelyStopPhrase('please stop')).toBe(true)
    expect(isLikelyStopPhrase('message band karo')).toBe(true)
    expect(isLikelyStopPhrase('मुझे संदेश मत भेजो')).toBe(true)
    expect(isLikelyStopPhrase('எனக்கு செய்தி அனுப்பாதீர்கள்')).toBe(true)
    expect(isLikelyStopPhrase('stop wasting my time')).toBe(false)

    for (const lang of ['en', 'hinglish', 'hi', 'ta'] as const) {
      const copy = getCustomerCopy(lang)
      expect(copy.stopButton.length).toBeGreaterThan(0)
      expect(copy.signOut.length).toBeGreaterThan(0)
      expect(copy.sendButton.length).toBeGreaterThan(0)
      expect(copy.demoOpeningChat.length).toBeGreaterThan(0)
      expect(copy.demoUnavailableNotice.length).toBeGreaterThan(0)
      expect(copy.demoUnavailableHelp.length).toBeGreaterThan(0)
      expect(copy.staffUnavailableNotice.length).toBeGreaterThan(0)
      expect(copy.staffUnavailableHelp.length).toBeGreaterThan(0)
      expect(copy.staffUnavailableNotice).not.toBe(copy.demoUnavailableNotice)
      expect(copy.staffUnavailableHelp).not.toBe(copy.demoUnavailableHelp)
    }
    expect(getCustomerCopy('en').staffUnavailableNotice.toLowerCase()).not.toContain('review')
    expect(getCustomerCopy('en').staffUnavailableHelp.toLowerCase()).not.toContain('review')
    expect(getCustomerCopy('hinglish').staffUnavailableNotice.toLowerCase()).not.toContain('review')
    expect(getCustomerCopy('hinglish').staffUnavailableHelp.toLowerCase()).not.toContain('review')
    expect(getCustomerCopy('hi').staffUnavailableNotice).not.toContain('समीक्षा')
    expect(getCustomerCopy('hi').staffUnavailableHelp).not.toContain('समीक्षा')
    expect(getCustomerCopy('ta').staffUnavailableNotice).not.toContain('மதிப்பாய்வு')
    expect(getCustomerCopy('ta').staffUnavailableHelp).not.toContain('மதிப்பாய்வு')
  })

  it('describes 409 human_ownership_required accurately without claiming a support executive took over', () => {
    const en = getCustomerCopy('en').humanConflictNotice
    const hinglish = getCustomerCopy('hinglish').humanConflictNotice
    const hi = getCustomerCopy('hi').humanConflictNotice
    const ta = getCustomerCopy('ta').humanConflictNotice

    expect(en.toLowerCase()).not.toContain('support executive')
    expect(en.toLowerCase()).toContain('unavailable')
    expect(hinglish.toLowerCase()).not.toContain('support executive')
    expect(hinglish.toLowerCase()).toContain('available nahi')
    expect(hi).not.toContain('सहायता प्रतिनिधि')
    expect(hi).toContain('उपलब्ध नहीं')
    expect(ta).not.toContain('ஆதரவு அலுவலர்')
    expect(ta).toContain('கிடைக்கவில்லை')
  })

  it('computes visibility resume actions honoring deferred Retry-After reconciliation and element scroll anchors', () => {
    expect(computeVisibilityResumeAction({
      hidden: true,
      hasDeferredReconcile: true,
      deferredDueAtMs: 5000,
      nowMs: 6000,
    })).toEqual({ kind: 'pause' })

    expect(computeVisibilityResumeAction({
      hidden: false,
      hasDeferredReconcile: true,
      deferredDueAtMs: 5000,
      nowMs: 3200,
    })).toEqual({ kind: 'wait_reconcile', delayMs: 1800 })

    expect(computeVisibilityResumeAction({
      hidden: false,
      hasDeferredReconcile: true,
      deferredDueAtMs: 5000,
      nowMs: 5000,
    })).toEqual({ kind: 'run_reconcile' })

    expect(computeVisibilityResumeAction({
      hidden: false,
      hasDeferredReconcile: false,
      deferredDueAtMs: 0,
      nowMs: 5000,
    })).toEqual({ kind: 'poll' })

    // Element shifted down by 420px of prepended older rows (and regardless of bottom appends):
    // new scrollTop adjusts by exact element offset delta to yield 0px drift.
    expect(computeAnchoredScrollTop({
      currentScrollTop: 60,
      elementTop: 500,
      containerTop: 80,
      savedOffsetTop: 0,
    })).toBe(480)
  })

  it('constructs bound customer API requests consistently and maps error statuses safely', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (url === '/api/customer/auth/exchange') {
        return new Response(JSON.stringify({ conversation_id: convA }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.startsWith('/api/customer/messages') && (!init.method || init.method === 'GET')) {
        return new Response(JSON.stringify(page()), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/customer/messages' && init.method === 'POST') {
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)

    expect(await exchangeCustomerGrant(grantA)).toEqual({ conversation_id: convA })
    await getCustomerHistory() // unbound bootstrap allowed without cursor
    await expect(getCustomerHistory({ after_seq: '1' })).rejects.toMatchObject({ kind: 'invalid_input' })
    await getCustomerHistory({ binding: convA, after_seq: '10', limit: 25 })
    await getCustomerHistory({ binding: convA, before_seq: '10', limit: 25 })
    expect(await sendCustomerMessage(convA, 'Hello support')).toEqual({ status: 204, messages: [] })
    await sendCustomerStop(convA)
    await logoutCustomer(convA)

    const headersAt = (idx: number) => calls[idx]!.init.headers as Record<string, string>
    expect(headersAt(0)[customerConversationHeader]).toBeUndefined()
    expect(headersAt(1)[customerConversationHeader]).toBeUndefined()
    expect(headersAt(2)[customerConversationHeader]).toBe(convA)
    expect(headersAt(3)[customerConversationHeader]).toBe(convA)
    expect(headersAt(4)[customerConversationHeader]).toBe(convA)
    expect(headersAt(5)[customerConversationHeader]).toBe(convA)
    expect(headersAt(6)[customerConversationHeader]).toBe(convA)
    for (const call of calls) {
      expect(call.init.credentials).toBe('same-origin')
      expect(call.init.cache).toBe('no-store')
      expect(call.init.referrerPolicy).toBe('no-referrer')
    }

    // Mismatched conversation_id on a 200 history payload fails closed as conversation_changed.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(page({ conversation_id: convB })), { status: 200 }),
    )
    await expect(getCustomerHistory({ binding: convA, after_seq: '1' }))
      .rejects.toMatchObject({ kind: 'conversation_changed', status: 409 })

    // Error mappings including 429 Retry-After, 502, 504, 409 human_ownership_required, malformed JSON.
    const errors: [Response, Partial<CustomerApiError>][] = [
      [new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 }), { kind: 'invalid_grant', status: 401 }],
      [new Response(JSON.stringify({ error: 'conversation_changed' }), { status: 409 }), { kind: 'conversation_changed', status: 409 }],
      [new Response(JSON.stringify({ error: 'human_ownership_required' }), { status: 409 }), { kind: 'human_ownership_required', status: 409 }],
      [new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }), { kind: 'conflict', status: 409 }],
      [new Response(JSON.stringify({ error: 'rate_limit' }), { status: 429, headers: { 'Retry-After': '17' } }), { kind: 'rate_limit', status: 429, retryAfterSeconds: 17 }],
      [new Response('<html>bad gateway</html>', { status: 502 }), { kind: 'provider', status: 502 }],
      [new Response(null, { status: 504 }), { kind: 'timeout', status: 504 }],
      [new Response('not-json', { status: 200 }), { kind: 'malformed', status: 200 }],
    ]
    for (const [response, expected] of errors) {
      fetchMock.mockResolvedValueOnce(response)
      await expect(sendCustomerMessage(convA, 'test')).rejects.toMatchObject(expected)
    }

    // Bound logout surfaces 409 conversation_changed instead of silently treating it as 204.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'conversation_changed' }), { status: 409 }))
    await expect(logoutCustomer(convA)).rejects.toMatchObject({ kind: 'conversation_changed', status: 409 })
  })
})

it('keeps the optimistic echo and hides only the new reply until 2.4 seconds from send', async () => {
  const { replyView } = await import('../web/customer-state.ts')
  vi.useFakeTimers({ now: 0 })
  try {
    const pending = { binding: convA, text: 'hello', baseline: '10', revealAt: 2400 }
    const initial = { ...emptyCustomerTimelineState(), conversationId: convA, support: 'automated' as const, messages: [msg('10')] }
    expect(replyView(initial, pending, Date.now())).toEqual({ typing: true, optimistic: 'hello', messages: initial.messages })
    const incoming = [msg('11', 'customer', 'hello'), msg('12')]
    const polled = { ...initial, messages: mergeCustomerMessages([...initial.messages, ...incoming], incoming) }
    vi.advanceTimersByTime(2399)
    expect(replyView(polled, pending, Date.now())).toEqual({ typing: true, optimistic: null, messages: polled.messages.slice(0, 2) })
    for (const support of ['human','waiting'] as const)
      expect(replyView({ ...polled, support }, pending, Date.now())).toMatchObject({ typing: false, messages: polled.messages })
    expect(replyView({ ...polled, state: 'processing' }, pending, Date.now())).toMatchObject({ typing: false, messages: polled.messages })
    expect(replyView({ ...polled, conversationId: convB }, pending, Date.now())).toMatchObject({ typing: false, optimistic: null })
    expect(replyView(polled, null, Date.now()).typing).toBe(false)
    expect(isLikelyStopPhrase('STOP: remove me')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(replyView(polled, pending, Date.now())).toEqual({ typing: false, optimistic: null, messages: polled.messages })
    vi.advanceTimersByTime(5000)
    expect(replyView(polled, pending, Date.now()).messages).toHaveLength(3)
  } finally { vi.useRealTimers() }
})
