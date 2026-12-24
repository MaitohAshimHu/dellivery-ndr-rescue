import { getEventListeners } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import { ConversationError, conversationService, interpret } from '../server/conversation.ts'
import * as conversationRecords from '../server/persistence/conversations.ts'
import * as proposals from '../server/persistence/proposals.ts'
import * as records from '../server/persistence/records.ts'
import type { Conversation, Store } from '../server/persistence/records.ts'
import { expect, it, vi } from 'vitest'
import { createApp } from '../server/app.ts'

const id = 'a'.repeat(43)
const path = '/api/eval/conversations'
const messages = path + '/' + id + '/messages'
const start = { awb: '001', tms_api_key: 'PRIVATE_SENTINEL' }
const service = {
  start: vi.fn(async () => ({ conversation_id: id, messages: [{ text: 'Hello' }] })),
  message: vi.fn(async () => ({ messages: [{ text: 'When?' }] })),
}
const app = createApp(undefined, { enabled: true, service })

it.each([
  ['2026-12-25T23:59:59+05:30', 'in 2 days morning', undefined],
  ['2026-12-26T23:59:59+05:30', 'tomorrow morning', undefined],
  ['2026-12-27T23:59:59+05:30', 'tomorrow morning', '2026-12-28'],
  ['2026-12-25T23:59:59+05:30', 'in 3 days morning', '2026-12-28'],
  ['2026-12-25T23:59:59+05:30', 'in 4 days morning', undefined],
  ['2026-04-30T23:59:59+05:30', 'tomorrow morning', '2026-05-01'],
  ['2026-12-31T23:59:59+05:30', 'tomorrow morning', '2027-01-01'],
])('evaluates %s and %s in the customer conversation window', (clock, text, date) => {
  expect(interpret(text, new Date(clock))).toEqual(date === undefined
    ? { kind: 'invalid', slot: 'morning' } : { kind: 'choice', choice: { date, slot: 'morning' } })
})
function post(url: string, data: unknown, type = 'application/json') {
  return app.request(url, {
    method: 'POST', headers: { 'Content-Type': type },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  })
}

it('supports both exact evaluator envelopes with JSON alone', async () => {
  const response = await post(path, start)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(await response.json()).toEqual({ conversation_id: id, messages: [{ text: 'Hello' }] })
  expect(await (await post(messages, { text: 'Tomorrow' })).json()).toEqual({ messages: [{ text: 'When?' }] })
})

it('bounds inputs and rejects malformed requests before service access', async () => {
  vi.clearAllMocks()
  for (const data of ['{', {}, { ...start, awb: ' 001' }, { ...start, scope: 'demo' },
    { ...start, tms_api_key: 'bad key' }, { ...start, awb: 1 }]) {
    expect((await post(path, data)).status).toBe(400)
  }
  for (const data of [{ text: '' }, { text: 'x'.repeat(8193) }, { text: 'yes', version: 2 }]) {
    expect((await post(messages, data)).status).toBe(400)
  }
  expect((await post(path, start, 'text/plain')).status).toBe(415)
  expect((await post(path, 'x'.repeat(70000))).status).toBe(413)
  expect((await post(path + '/bad/messages', { text: 'yes' })).status).toBe(404)
  expect(service.start).not.toHaveBeenCalled()
  expect(service.message).not.toHaveBeenCalled()
})

it('requires the literal true flag and skips all dependencies when disabled', async () => {
  try {
    for (const flag of [undefined, 'false', '1', 'TRUE']) {
      vi.stubEnv('EVAL_ENABLED', flag)
      const disabled = createApp()
      for (const url of [path, messages]) {
        expect((await disabled.request(url, { method: 'POST', body: '{' })).status).toBe(404)
      }
    }
    vi.stubEnv('EVAL_ENABLED', 'true')
    expect((await createApp().request(path, { method: 'POST' })).status).toBe(415)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('keeps thrown credentials, bearer paths and customer text out of errors and logs', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const secret = new Error(start.tms_api_key + messages + 'CUSTOMER_SENTINEL')
    service.start.mockRejectedValueOnce(secret)
    service.message.mockRejectedValueOnce(secret)
    for (const response of [await post(path, start), await post(messages, { text: 'CUSTOMER_SENTINEL' })]) {
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'unavailable' })
    }
    expect(log).not.toHaveBeenCalled()
    expect(diagnostic.mock.calls).toEqual([
      [JSON.stringify({ evaluator: 'start', result: 'application_or_persistence_failure' })],
      [JSON.stringify({ evaluator: 'message', result: 'application_or_persistence_failure' })],
    ])
  } finally {
    log.mockRestore()
    diagnostic.mockRestore()
  }
})

it.each([
  [new ConversationError('unavailable', undefined, 'tms_unavailable'), 503, 'tms_unavailable'],
  [new ConversationError('rate_limit', 14, 'tms_rate_limit'), 429, 'tms_rate_limit'],
  [new ConversationError('unavailable', undefined, 'quota_coordination_unavailable'), 503, 'quota_coordination_unavailable'],
  [Object.assign(new Error('PRIVATE_DATABASE_ERROR'), { code: 'ECONNREFUSED' }), 503, 'database_unavailable'],
])('distinguishes upstream, cooldown and database failures without changing evaluator error envelopes',
  async (failure, status, classification) => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      service.start.mockRejectedValueOnce(failure)
      const response = await post(path, start)
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual({ error: status === 429 ? 'rate_limit' : 'unavailable' })
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ evaluator: 'start', result: classification }))
    } finally {
      log.mockRestore()
    }
  })

it('ends the request and aborts slow work within the same turn budget', async () => {
  let observed: AbortSignal | undefined
  const slow = createApp(undefined, {
    enabled: true, timeoutMs: 25,
    service: {
      ...service,
      start: async (_, budget) => {
        observed = budget.signal
        return new Promise<never>(() => {})
      },
    },
  })
  const response = await slow.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(start),
  })
  expect(response.status).toBe(504)
  expect(observed?.aborted).toBe(true)
})

it('releases the request deadline timer and abort listener when a fast turn succeeds or fails', async () => {
  vi.useFakeTimers()
  try {
    const signals: AbortSignal[] = []
    const fast = createApp(undefined, {
      enabled: true, timeoutMs: 60000,
      service: {
        ...service,
        message: async (_, text, budget) => {
          signals.push(budget.signal)
          if (text === 'fail') throw new ConversationError('conflict')
          return { messages: [] }
        },
      },
    })
    for (const [text, status] of [['yes', 200], ['fail', 409]] as const) {
      const response = await fast.request(messages, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      })
      expect(response.status).toBe(status)
      expect(vi.getTimerCount()).toBe(0)
      expect(getEventListeners(signals.at(-1)!, 'abort')).toHaveLength(0)
    }
    await vi.advanceTimersByTimeAsync(60000)
    expect(signals.every(signal => !signal.aborted)).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('propagates caller cancellation and releases the deadline resources', async () => {
  vi.useFakeTimers()
  try {
    const caller = new AbortController()
    let observed: AbortSignal | undefined
    const slow = createApp(undefined, {
      enabled: true, timeoutMs: 60000,
      service: {
        ...service,
        message: async (_, __, budget) => {
          observed = budget.signal
          caller.abort()
          return new Promise<never>(() => {})
        },
      },
    })
    const response = await slow.request(messages, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'yes' }),
      signal: caller.signal,
    })
    expect(response.status).toBe(504)
    expect(observed?.aborted).toBe(true)
    expect(getEventListeners(observed!, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('returns a safe rate-limit status and only a known retry interval', async () => {
  service.start.mockRejectedValueOnce(new ConversationError('rate_limit', 90))
  service.start.mockRejectedValueOnce(new ConversationError('rate_limit'))
  for (const interval of ['90', null]) {
    const response = await post(path, start)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(interval)
    expect(await response.json()).toEqual({ error: 'rate_limit' })
  }
})

it('resolves calendar days in IST and treats ambiguous or unsupported wording conservatively', () => {
  const friday = new Date('2026-12-25T18:29:59Z')
  expect(interpret('day after tomorrow morning', friday).kind).toBe('invalid')
  expect(interpret('in 3 days afternoon', friday)).toEqual({
    kind: 'choice', choice: { date: '2026-12-28', slot: 'afternoon' },
  })
  expect(interpret('tomorrow evening', new Date('2026-12-25T18:30:00Z')).kind).toBe('invalid')
  expect(interpret('tomorrow', new Date('2026-12-27T10:00:00Z'))).toEqual({
    kind: 'choice', choice: { date: '2026-12-28' },
  })
  for (const text of ['yes?', 'yes but cancel', 'do not confirm', 'confirm prepaid', 'stop wasting my time',
    'kal morning', 'not tomorrow', 'morning or evening', '2026-12-32', 'in 4 days']) {
    expect(['unknown', 'invalid']).toContain(interpret(text, friday).kind)
  }
})

it('recognizes polite confirmations without interpreting unrelated numeric text as a date correction', () => {
  const friday = new Date('2026-12-25T10:00:00+05:30')
  for (const text of ['please confirm 2026-12-25 morning', 'yes, 2026-12-25 morning',
    'confirm 2026-12-25 in the morning, please']) {
    expect(interpret(text, friday)).toEqual({ kind: 'confirm', choice: { date: '2026-12-25', slot: 'morning' } })
  }
  expect(interpret('yes please', friday)).toEqual({ kind: 'confirm', choice: {} })
  for (const text of ['yes, but cancel order 123', 'order 123 costs too much', '2026-12-25 morning?',
    'do not confirm 2026-12-25 morning', 'yes, 2026-12-27 morning']) {
    expect(interpret(text, friday).kind).toBe('unknown')
  }
})

it('fails a turn when saving the replacement draft is refused', async () => {
  const pool = {} as Pool
  const client = {} as PoolClient
  const store = { pool, config: {} as Store['config'] }
  const row: Conversation = {
    tenant: 'synthetic', scope: 'demo', id, ndr: 'fixture', reasonCode: 'CUSTOMER_NOT_REACHABLE',
    version: '2', actionVersion: null, databaseTime: new Date('2026-12-25T10:00:00+05:30'),
    state: 'awaiting_confirmation', owner: 'bot', ownerRef: null, proposal: 1, sequence: '3',
    authorized: true, closed: false, hasInbound: true, identified: true, suppressed: false,
  }
  const reply = vi.fn(async () => true)
  const chat = conversationRecords.conversations(pool, store.config)
  const save = vi.spyOn(proposals, 'saveProposal').mockResolvedValue(null)
  vi.spyOn(proposals, 'loadProposal').mockResolvedValue({
    version: 1, status: 'presented', value: { kind: 'reattempt', date: '2026-12-25', slot: 'morning' }, corrected: false,
  })
  vi.spyOn(conversationRecords, 'conversations').mockReturnValue({
    ...chat, load: async () => row, inbound: async () => ({ accepted: true, suppressed: false, acknowledgementReserved: false }), reply,
  })
  vi.spyOn(records, 'locked').mockImplementation(async (_, __, work) => work(client, row))
  vi.spyOn(records, 'readConversation').mockResolvedValue(row)
  try {
    const service = conversationService(store, { lookupNdr: async () => ({ kind: 'not_found' }) })
    await expect(service.turn(row, '2026-12-27', {
      signal: new AbortController().signal, deadlineMs: Date.now() + 22000,
    })).rejects.toMatchObject({ code: 'conflict' })
    expect(save).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
  }
})
