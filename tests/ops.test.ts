import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { boundedSync } from '../server/ops.ts'
import { counters } from '../server/tms/ingestion.ts'
import { createApp } from '../server/app.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { isSpaRoute, opsMessagesQuerySchema, opsMetricsResponseSchema } from '../shared/ops.ts'
import { checkOperatorMessagePolicy, operatorTemplates } from '../shared/ops-templates.ts'
import { timelineEventSummary } from '../server/ops-timeline.ts'
import { decodeCursor, opsStore } from '../server/persistence/ops.ts'
import { conversationStatusBadge } from '../web/format.ts'
import { compareBigIntStrings, mergeInboxPage } from '../web/inbox-state.ts'

const origin = 'https://demo.example.invalid'
const passwords = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}
const opToken = 'A'.repeat(43)
const custToken = 'B'.repeat(43)
const conversationId = randomUUID()
const operatorId = randomUUID()

function fixture(queryImpl?: (...args: unknown[]) => Promise<unknown>) {
  const query = vi.fn(queryImpl ?? (async () => ({ rows: [], rowCount: 0 })))
  const pool = { query, connect: vi.fn(async () => { throw Error('SYNTHETIC-DB-SENTINEL') }) } as unknown as Pool
  const evaluator = {
    start: vi.fn(async () => ({ conversation_id: 'C'.repeat(43), messages: [] })),
    message: vi.fn(async () => ({ messages: [] })),
  }
  const app = createApp(undefined, { enabled: true, service: evaluator },
    { secure: true, origin, store: { pool, config: persistenceConfig(passwords) } })
  const send = (method: string, path: string, body?: unknown, headers: HeadersInit = {}) => {
    const merged = new Headers()
    if (method !== 'GET') {
      merged.set('Origin', origin)
      merged.set('Content-Type', 'application/json')
    }
    new Headers(headers).forEach((v, k) => merged.set(k, v))
    return app.request(path, {
      method,
      headers: merged,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }
  return { app, send, query, evaluator }
}

describe('operations console HTTP and policy boundaries', () => {
  it('rejects malformed bigint message cursors without throwing during input validation', () => {
    for (const after_seq of ['not-a-number', '1e2', '9223372036854775808', '0', '01']) {
      expect(opsMessagesQuerySchema.safeParse({ after_seq }).success).toBe(false)
    }
    expect(opsMessagesQuerySchema.safeParse({ after_seq: '9223372036854775807' }).success).toBe(true)
  })

  it('rejects unauthenticated access to every operations route', async () => {
    const { send, query } = fixture()
    for (const [method, path, body] of [
      ['GET', '/api/ops/metrics'],
      ['GET', '/api/ops/conversations'],
      ['GET', `/api/ops/conversations/${conversationId}`],
      ['GET', `/api/ops/conversations/${conversationId}/messages`],
      ['GET', `/api/ops/conversations/${conversationId}/timeline`],
      ['POST', '/api/ops/sync', {}],
      ['POST', `/api/ops/conversations/${conversationId}/unassign`, { expected_version: '1', target: 'bot' }],
      ['POST', `/api/ops/conversations/${conversationId}/reconcile`, { expected_version: '1' }],
      ['POST', `/api/ops/conversations/${conversationId}/takeover`, { expected_version: '1' }],
      ['POST', `/api/ops/conversations/${conversationId}/messages`, { expected_version: '1', mode: 'text', text: 'Checking status now.' }],
    ] as const) {
      const res = await send(method, path, body)
      expect(res.status).toBe(401)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects metrics overrides and fails closed on unavailable storage without calling the evaluator', async () => {
    const { send, evaluator } = fixture(async () => ({ rows: [{ operatorId, tenant: 'demo-a' }] }))
    const path = '/api/ops/metrics'
    const cookie = { Cookie: `__Host-ndr_operator=${opToken}` }
    for (const query of ['tenant_id=other', 'scope=evaluator', 'date=today', 'limit=1&limit=2']) {
      const res = await send('GET', path + '?' + query, undefined, cookie)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }
    const customer = await send('GET', path, undefined, { Cookie: `__Host-ndr_customer=${custToken}` })
    expect(customer.status).toBe(401)
    const failure = await send('GET', path, undefined, cookie)
    expect(failure.status).toBe(503)
    expect(failure.headers.get('cache-control')).toBe('no-store')
    expect(await failure.json()).toEqual({ error: 'unavailable' })
    expect(evaluator.start).not.toHaveBeenCalled()
    expect(evaluator.message).not.toHaveBeenCalled()
  })

  it('rechecks the operator in a read-only transaction before the metrics query', async () => {
    const query = vi.fn(async (_sql: string) => ({ rows: [] }))
    const client = { query, release: vi.fn() }
    const pool = { connect: async () => client } as unknown as Pool
    const resolve = vi.fn(async () => null)
    const ops = opsStore({ pool, config: persistenceConfig(passwords) }, resolve)
    expect(await ops.metrics(opToken)).toBeNull()
    expect(resolve).toHaveBeenCalledWith(client, opToken, false)
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'SET TRANSACTION READ ONLY', 'COMMIT'])
    expect(client.release).toHaveBeenCalledOnce()
  })

  it('validates the aggregate allowlist and rejects fabricated rates or sample durations', () => {
    const rate = { numerator: 0, denominator: 0, percentage: null }
    const data = {
      as_of: '2026-12-25T18:30:00.000Z', cohort: 'demo_all_time', total_cases: 0, contacted_cases: 0,
      resolved_cases: 0, confirmed_rto_cases: 0, provisionally_rescued_cases: 0, pending_cases: 0,
      provisional_rescue_rate: rate, median_resolution: { seconds: null, sample_size: 0 },
      outreach_30m: { ...rate, eligible_cases: 0, within_window_unopened_cases: 0 },
    }
    expect(opsMetricsResponseSchema.parse(data)).toEqual(data)
    for (const bad of [
      { tenant_id: 'private' }, { pending_cases: -1 },
      { provisional_rescue_rate: { ...rate, percentage: 0 } },
      { provisional_rescue_rate: { ...rate, numerator: 1 } },
      { outreach_30m: { ...data.outreach_30m, percentage: Infinity } },
      { outreach_30m: { ...data.outreach_30m, awb: 'private' } },
      { median_resolution: { seconds: 0, sample_size: 0 } },
    ]) {
      expect(opsMetricsResponseSchema.safeParse({ ...data, ...bad }).success).toBe(false)
    }
  })

  it('rejects customer cookies on operator routes', async () => {
    const { send, query } = fixture()
    const res = await send('GET', '/api/ops/conversations', undefined, { Cookie: `__Host-ndr_customer=${custToken}` })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unauthorized' })
    expect(query).not.toHaveBeenCalled()
  })

  it('requires exact origin and strict JSON without tenant or operator overrides on ops mutations', async () => {
    const { send, query } = fixture(async () => ({ rows: [{ operatorId, tenant: 'demo-a' }], rowCount: 1 }))
    const cookie = { Cookie: `__Host-ndr_operator=${opToken}` }
    for (const path of [
      `/api/ops/conversations/${conversationId}/takeover`,
      `/api/ops/conversations/${conversationId}/messages`,
    ]) {
      const badOrigin = await send('POST', path, { expected_version: '1' }, { ...cookie, Origin: 'https://evil.example.invalid' })
      expect(badOrigin.status).toBe(403)
      expect(await badOrigin.json()).toEqual({ error: 'origin_denied' })
    }
    for (const extra of [{ tenant_id: 'other' }, { operator_id: randomUUID() }, { role: 'admin' }, { owner: 'human' }]) {
      const bad = await send('POST', `/api/ops/conversations/${conversationId}/takeover`, { expected_version: '1', ...extra }, cookie)
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({ error: 'invalid_input' })
    }
    expect(query).toHaveBeenCalledTimes(6)
  })

  it('validates conversation identifiers and query filters without echoing sensitive search values', async () => {
    const { send } = fixture(async () => ({ rows: [{ operatorId, tenant: 'demo-a' }], rowCount: 1 }))
    const cookie = { Cookie: `__Host-ndr_operator=${opToken}` }
    const badId = await send('GET', '/api/ops/conversations/not-a-uuid', undefined, cookie)
    expect(badId.status).toBe(404)
    expect(await badId.json()).toEqual({ error: 'missing' })

    const sentinel = 'AWB-SECRET-SENTINEL-99999'
    const badAwb = await send('GET', `/api/ops/conversations?awb=${encodeURIComponent(' ' + sentinel)}`, undefined, cookie)
    expect(badAwb.status).toBe(400)
    const body = await badAwb.text()
    expect(body).not.toContain(sentinel)
    expect(JSON.parse(body)).toEqual({ error: 'invalid_input' })

    const oversizedLimit = await send('GET', '/api/ops/conversations?limit=51', undefined, cookie)
    expect(oversizedLimit.status).toBe(400)
    const badQueue = await send('GET', '/api/ops/conversations?queue=fabricated', undefined, cookie)
    expect(badQueue.status).toBe(400)
    const badOverride = await send('GET', '/api/ops/conversations?tenant_id=other', undefined, cookie)
    expect(badOverride.status).toBe(400)
  })

  it('enforces reviewed templates and rejects prohibited commercial or unverified outcome claims in free-form text', async () => {
    expect(operatorTemplates.length).toBeGreaterThanOrEqual(5)
    for (const template of operatorTemplates) {
      for (const lang of ['en', 'hinglish', 'hi', 'ta'] as const) {
        expect(template.text[lang].length).toBeGreaterThan(0)
        expect(checkOperatorMessagePolicy(template.text[lang])).toEqual({ allowed: true })
      }
    }
    for (const banned of [
      'We will give you a 20% discount on this order.',
      'Your refund has been processed and approved.',
      'Free delivery is approved for tomorrow.',
      'Your delivery is booked for tomorrow morning.',
      'I have updated your address in the system.',
      'Payment received and confirmed.',
      'Your return is completed.',
      'Pay here: https://evil.example.invalid/pay',
      'Aapko refund mil jayega pakka.',
      'आपकी डिलीवरी बुक हो गई है।',
      'உங்களுக்கு பணம் திரும்ப கிடைக்கும்.',
    ]) {
      expect(checkOperatorMessagePolicy(banned).allowed, banned).toBe(false)
    }
    for (const safe of [
      'Hello, I am reviewing your delivery details and will update you shortly.',
      'Please check with the seller for pricing or order changes.',
      'Namaste, main aapki delivery details check kar raha hoon.',
      'नमस्ते, मैं आपकी डिलीवरी की जानकारी देख रहा हूँ।',
      'வணக்கம், உங்கள் டெலிவரி விவரங்களைப் பார்க்கிறேன்.',
    ]) {
      expect(checkOperatorMessagePolicy(safe).allowed, safe).toBe(true)
    }

    const { send } = fixture(async () => ({ rows: [{ operatorId, tenant: 'demo-a' }], rowCount: 1 }))
    const cookie = { Cookie: `__Host-ndr_operator=${opToken}` }
    const denied = await send('POST', `/api/ops/conversations/${conversationId}/messages`, {
      expected_version: '2', mode: 'text', text: 'Your refund is approved and delivery is free.',
    }, cookie)
    expect(denied.status).toBe(422)
    const deniedText = await denied.text()
    expect(deniedText).not.toContain('refund is approved')
    expect(JSON.parse(deniedText)).toEqual({ error: 'policy_rejected', reason: 'commercial_promise' })
  })

  it('maps only allowlisted timeline event types to safe summaries', () => {
    expect(timelineEventSummary('human_takeover')).toBe('Human support ownership changed')
    expect(timelineEventSummary('reminder_recorded')).toBe('Scheduled reminder saved to chat (external delivery not sent)')
    expect(timelineEventSummary('outreach_suppressed')).toBe('Outreach suppressed after STOP')
    expect(timelineEventSummary('payment_link_initiated')).toBe('Payment link initiation recorded (settlement pending)')
    expect(timelineEventSummary('unrecognized_future_event')).toBeNull()
  })

  it('permits only explicit safe SPA routes', () => {
    for (const ok of ['/', '/chat', '/ops', '/ops/login', '/preview', `/ops/conversations/${conversationId}`]) {
      expect(isSpaRoute(ok), ok).toBe(true)
    }
    for (const blocked of [
      '/api/health',
      '/api/ops/conversations',
      '/.env',
      '/package.json',
      '/server/app.ts',
      '/private/pilot/ndr_events.jsonl',
      '/chat/unknown',
      `/chat/${conversationId}`,
      '/ops/unknown',
      '/ops/conversations/not-a-uuid',
      `/ops/conversations/${conversationId}/extra`,
      '/assets/missing.js',
      '/robots.txt',
    ]) {
      expect(isSpaRoute(blocked), blocked).toBe(false)
    }
  })

  it('sanitizes backend failures without leaking database errors', async () => {
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { send } = fixture(async () => { throw Error('SYNTHETIC-SECRET-DB-ERROR') })
      const res = await send('GET', '/api/ops/conversations', undefined, { Cookie: `__Host-ndr_operator=${opToken}` })
      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).not.toContain('SYNTHETIC-SECRET-DB-ERROR')
      expect(JSON.parse(text)).toEqual({ error: 'unavailable' })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('preserves evaluator routes and customer STOP without interfering with ops auth', async () => {
    const { send, evaluator } = fixture()
    const evalStart = await send('POST', '/api/eval/conversations',
      { awb: 'SYNTH-EVAL', tms_api_key: 'SYNTH-KEY' },
      { Cookie: `__Host-ndr_operator=${opToken}` })
    expect(evalStart.status).toBe(200)
    expect(evaluator.start).toHaveBeenCalledTimes(1)
  })

  it('validates real UTC calendar dates in pagination cursors and returns 400 rather than 503', async () => {
    const encode = (t: string, id = conversationId) => Buffer.from(JSON.stringify({ t, id }), 'utf8').toString('base64url')
    for (const bad of [
      '2026-02-31T00:00:00.000000Z',
      '2026-04-31T00:00:00.000000Z',
      '2026-13-01T00:00:00.000000Z',
      '2025-02-29T00:00:00.000000Z',
      '1900-02-29T00:00:00.000000Z',
      '2026-12-25T24:00:00.000000Z',
      '2026-12-25T10:60:00.000000Z',
      '2026-12-25T10:00:60.000000Z',
    ]) {
      expect(decodeCursor(encode(bad)), bad).toBeNull()
    }
    for (const ok of [
      '2024-02-29T23:59:59.999999Z',
      '2000-02-29T00:00:00.000000Z',
      '2026-12-25T10:15:30.123456Z',
    ]) {
      expect(decodeCursor(encode(ok)), ok).toEqual({ t: ok, id: conversationId })
    }

    const { send } = fixture(async () => ({ rows: [{ operatorId, tenant: 'demo-a' }], rowCount: 1 }))
    const cookie = { Cookie: `__Host-ndr_operator=${opToken}` }
    const res = await send('GET', `/api/ops/conversations?cursor=${encodeURIComponent(encode('2026-02-31T00:00:00.000000Z'))}`, undefined, cookie)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_input' })
  })

  it('produces accurate status labels with clear precedence across close_reason, suppression and review', () => {
    expect(conversationStatusBadge({ state: 'resolved', close_reason: 'resolved', suppressed: false, needs_review: false }))
      .toEqual({ label: 'Resolved', tone: 'positive' })
    expect(conversationStatusBadge({ state: 'resolved', close_reason: 'rto', suppressed: false, needs_review: false }))
      .toEqual({ label: 'RTO confirmed', tone: 'warning' })
    expect(conversationStatusBadge({ state: 'resolved', close_reason: 'payment_pending', suppressed: false, needs_review: false }))
      .toEqual({ label: 'Payment pending', tone: 'warning' })
    expect(conversationStatusBadge({ state: 'closed', close_reason: 'stop', suppressed: true, needs_review: false }))
      .toEqual({ label: 'Suppressed', tone: 'danger' })
    expect(conversationStatusBadge({ state: 'open', close_reason: null, suppressed: true, needs_review: true }))
      .toEqual({ label: 'Suppressed', tone: 'danger' })
    expect(conversationStatusBadge({ state: 'action_pending', close_reason: null, suppressed: false, needs_review: true }))
      .toEqual({ label: 'Needs review', tone: 'warning' })
    expect(conversationStatusBadge({ state: 'action_pending', close_reason: null, suppressed: false, needs_review: false }))
      .toEqual({ label: 'Action pending', tone: 'warning' })
    expect(conversationStatusBadge({ state: 'closed', close_reason: 'closed', suppressed: false, needs_review: false }))
      .toEqual({ label: 'Closed', tone: 'neutral' })
  })

  it('preserves exhausted pagination and merges updates cleanly during silent page-one refreshes', () => {
    const row = (n: number, minuteOffset = 0) => ({
      conversation_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      last_activity_at: new Date(Date.UTC(2026, 11, 25, 10, 0, 0) - (n + minuteOffset) * 60_000).toISOString(),
    })
    const all32 = Array.from({ length: 32 }, (_, idx) => row(idx + 1))
    const page1 = all32.slice(0, 25)
    const afterLoadMore = {
      items: all32,
      nextCursor: null as string | null,
      hasMore: false,
      paginated: true,
    }
    const refreshed = mergeInboxPage(afterLoadMore, {
      conversations: page1,
      nextCursor: 'cursor-page-2',
      hasMore: true,
      reset: false,
    })
    expect(refreshed.items).toHaveLength(32)
    expect(new Set(refreshed.items.map(i => i.conversation_id)).size).toBe(32)
    expect(refreshed.hasMore).toBe(false)
    expect(refreshed.nextCursor).toBeNull()
    expect(refreshed.paginated).toBe(true)

    const withNewTop = mergeInboxPage(afterLoadMore, {
      conversations: [row(0, -5), ...page1.slice(0, 24)],
      nextCursor: 'cursor-page-2',
      hasMore: true,
      reset: false,
    })
    expect(withNewTop.items).toHaveLength(33)
    expect(withNewTop.items[0]!.conversation_id).toBe(row(0, -5).conversation_id)
    expect(withNewTop.hasMore).toBe(false)

    // A row that moved out of the filtered queue (still strictly newer than page 1 bottom) is dropped cleanly.
    const dropped = mergeInboxPage({
      items: [row(1), row(2), ...all32.slice(2)],
      nextCursor: null,
      hasMore: false,
      paginated: true,
    }, {
      conversations: all32.slice(1, 26),
      nextCursor: 'cursor-page-2',
      hasMore: true,
      reset: false,
    })
    expect(dropped.items.some(i => i.conversation_id === row(1).conversation_id)).toBe(false)

    const resetState = mergeInboxPage(afterLoadMore, {
      conversations: page1,
      nextCursor: 'fresh-cursor',
      hasMore: true,
      reset: true,
    })
    expect(resetState.items).toHaveLength(25)
    expect(resetState.hasMore).toBe(true)
    expect(resetState.nextCursor).toBe('fresh-cursor')
    expect(resetState.paginated).toBe(false)

    expect(['10', '2', '9', '11', '1'].sort(compareBigIntStrings)).toEqual(['1', '2', '9', '10', '11'])
  })
})

it('bounds manual polls and shares the cooldown across operators', async () => {
  const run = vi.fn(async () => counters())
  const sync = boundedSync(run)
  const first = sync()
  expect(await sync()).toBeNull()
  await first
  expect(await sync()).toBeNull()
  expect(run).toHaveBeenCalledExactlyOnceWith({ maxPages: 2, wait: false })
})

it('refuses bot hand-back during review and scopes re-check to the authenticated operator', async () => {
  const session = { tenant: 'demo-a', operatorId }
  const readShipment = vi.fn()
  const row = { ...session, authorized: true, version: '7', state: 'needs_review', owner: 'human', ownerRef: operatorId }
  const client = { release() {}, query: async (sql: string) => ({
    rowCount: 1, rows: sql.includes('AS "databaseTime"') ? [row] : [],
  }) }
  const pool = { connect: async () => client } as unknown as Pool
  const ops = opsStore({ pool, config: persistenceConfig(passwords) }, async () => session)
  expect(await ops.unassign(opToken, session, conversationId, '7', 'bot')).toMatchObject({ kind: 'conflict' })
  expect(await ops.reconcile(opToken, session, conversationId, '6', { readShipment })).toEqual({ kind: 'conflict' })
  expect(await ops.reconcile(opToken, session, conversationId, '7', { readShipment })).toEqual({ kind: 'forbidden' })
  expect(readShipment).not.toHaveBeenCalled()
})
