import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'
import { ConversationError, conversationService, interpret } from '../server/conversation.ts'
import * as conversation from '../server/conversation.ts'
import * as database from '../server/db.ts'
import * as protection from '../server/persistence/protection.ts'
import { sharedTmsReliability } from '../server/tms/reliability.ts'
import * as conversationRecords from '../server/persistence/conversations.ts'
import * as proposals from '../server/persistence/proposals.ts'
import * as records from '../server/persistence/records.ts'
import type { Conversation, Store } from '../server/persistence/records.ts'
import { expect, it, vi } from 'vitest'
import { createApp } from '../server/app.ts'
import { chooseLanguage, deliveryReminder, openingCopy } from '../server/conversation-copy.ts'
import { responseLanguage } from '../server/conversation-intent.ts'
import { openingReasons, reattemptReasons } from '../server/ndr-policy.ts'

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
  ['English', 'en', /reply/i], ['Hinglish', 'hinglish', /reply karein/],
  ['हिंदी', 'hi', /जवाब दें/], ['தமிழ்', 'ta', /பதிலளிக்கவும்/],
] as const)('uses deterministic reminder copy for %s', (input, language, prompt) => {
  const copy = deliveryReminder(input)
  expect(copy.language).toBe(language)
  expect(copy.text).toMatch(prompt)
})

it('uses the existing language chooser for a reminder with no supported language', () => {
  for (const input of [null, '', 'unknown']) {
    expect(deliveryReminder(input)).toEqual({ text: chooseLanguage, language: undefined })
  }
})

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

it('interprets a Tamil scheduling request at the IST boundary', () => {
  expect(interpret('நாளை காலை', new Date('2026-12-24T23:59:59+05:30'))).toEqual({
    kind: 'choice', choice: { date: '2026-12-25', slot: 'morning' },
  })
})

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
  [new ConversationError('missing', undefined, 'customer_suppressed'), 404, 'customer_suppressed'],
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
      expect(await response.json()).toEqual({ error: status === 429 ? 'rate_limit' : status === 404 ? 'missing' : 'unavailable' })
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

const reproducedAt = new Date('2026-12-25T21:22:00+05:30')
const deliveryQuestion = 'Can you deliver my parcel tomorrow evening?'

it.each([
  [deliveryQuestion, 'evening'],
  ['Would you please deliver my parcel tomorrow evening?', 'evening'],
  ['Could you deliver the package tomorrow in the morning, please?', 'morning'],
  ['Can you please deliver my order tomorrow afternoon?', 'afternoon'],
  ['Could I get my parcel delivered tomorrow evening?', 'evening'],
  ['Could you reschedule my delivery to tomorrow afternoon?', 'afternoon'],
  ['I’d like delivery tomorrow morning.', 'morning'],
  ['Could you please deliver tomorrow morning?', 'morning'],
  ['Please deliver it tomorrow afternoon.', 'afternoon'],
  ['I would like delivery tomorrow evening.', 'evening'],
  ['Tomorrow morning works for me.', 'morning'],
  ['Tomorrow evening would be convenient.', 'evening'],
  ['Please reschedule it for tomorrow evening.', 'evening'],
  ['Kal shaam deliver kar do', 'evening'],
  ['कृपया कल सुबह डिलीवरी करें।', 'morning'],
  ['நாளை மாலை டெலிவரி செய்ய முடியுமா?', 'evening'],
])('treats the entire delivery request "%s" as a choice only', (text, slot) => {
  expect(interpret(text, reproducedAt)).toEqual({ kind: 'choice', choice: { date: '2026-12-26', slot } })
})

it('checks wrapped requests against the current IST window without picking another date', () => {
  const saturday = new Date('2026-12-26T21:22:00+05:30')
  expect(interpret('Could you reschedule my delivery for 2026-12-28 morning?', reproducedAt))
    .toEqual({ kind: 'choice', choice: { date: '2026-12-28', slot: 'morning' } })
  expect(interpret('Would you deliver my order on 2026-12-27 evening?', reproducedAt))
    .toEqual({ kind: 'invalid', slot: 'evening' })
  expect(interpret('Could I get my parcel delivered in 4 days afternoon?', reproducedAt))
    .toEqual({ kind: 'invalid', slot: 'afternoon' })
  expect(interpret(deliveryQuestion, saturday)).toEqual({ kind: 'invalid', slot: 'evening' })
  const later = 'Can I get it the day after tomorrow?'
  expect(interpret(later, saturday)).toEqual({ kind: 'choice', choice: { date: '2026-12-28' } })
  expect(interpret(later, reproducedAt).kind).toBe('invalid')
  expect(interpret('Please deliver it in 4 days morning.', reproducedAt).kind).toBe('invalid')
  expect(interpret('Can you deliver on 2026-12-24?', reproducedAt).kind).toBe('invalid')
  expect(interpret('Kal shaam deliver kar do', saturday)).toEqual({ kind: 'invalid', slot: 'evening' })
  expect(interpret('कृपया कल सुबह डिलीवरी करें।', saturday)).toEqual({ kind: 'invalid', slot: 'morning' })
  expect(interpret('நாளை மாலை டெலிவரி செய்ய முடியுமா?', saturday)).toEqual({ kind: 'invalid', slot: 'evening' })
  expect(responseLanguage(deliveryQuestion, interpret(deliveryQuestion, reproducedAt), 'ta')).toBe('en')
  expect(responseLanguage('Kal shaam deliver kar do', interpret('Kal shaam deliver kar do', reproducedAt), 'en')).toBe('hinglish')
  expect(responseLanguage('कृपया कल सुबह डिलीवरी करें।', interpret('कृपया कल सुबह डिलीवरी करें।', reproducedAt), 'en')).toBe('hi')
  expect(responseLanguage('நாளை மாலை டெலிவரி செய்ய முடியுமா?', interpret('நாளை மாலை டெலிவரி செய்ய முடியுமா?', reproducedAt), 'en')).toBe('ta')
})

it.each([
  'Do not deliver tomorrow evening.', 'Tomorrow or day after tomorrow.', 'Tomorrow morning or evening.',
  'No delivery tomorrow evening please.',
  'Nahi delivery kal shaam.',
  'नहीं डिलीवरी कल शाम।',
  'இல்லை டெலிவரி நாளை மாலை.',
  'Tomorrow evening works for me?',
  'Please deliver it tomorrow evening?',
  'I would like delivery tomorrow evening?',
  'Kal shaam deliver kar do?',
  'कृपया कल सुबह डिलीवरी करें?',
  'நாளை மாலை டெலிவரி செய்யுங்கள்?',
  'Would you please not deliver my parcel tomorrow evening?',
  'Could I get my parcel delivered today or tomorrow evening?',
  'Could you reschedule my delivery to tomorrow morning or evening?',
  'Would you deliver my order tomorrow evening if I confirm?',
  'Could you confirm my delivery for tomorrow evening?',
  'I cannot receive it tomorrow.', "Why didn’t you deliver my parcel yesterday?", 'Can you deliver on Sunday?',
  "Tomorrow evening, but don't book it yet.", 'I refuse delivery tomorrow evening.',
  'Address: 12 Tomorrow Evening Road, Pune, 411001',
  '12 Tomorrow Evening Road, Near Today Park, Pune, 411001',
  'He said "Can you deliver my parcel tomorrow evening?"',
  '"Tomorrow morning works for me."', 'Can you deliver tomorrow morning or evening?',
  'Please deliver tomorrow morning, no, tomorrow evening.', 'Can you confirm tomorrow evening?',
  'Yes, can you deliver tomorrow evening?', 'Please deliver it tomorrow evening, unless I cancel.',
  'Kal shaam deliver mat karo', 'कल सुबह डिलीवरी मत करें।', 'நாளை மாலை டெலிவரி வேண்டாம்.',
])('does not select or confirm a schedule from "%s"', text => {
  const intent = interpret(text, reproducedAt)
  expect(['choice', 'confirm']).not.toContain(intent.kind)
  if (intent.kind === 'invalid') expect(intent.slot).toBeUndefined()
})

it('keeps STOP ahead of wrapped requests', () => {
  expect(interpret('Stop messaging me. ' + deliveryQuestion, reproducedAt)).toEqual({ kind: 'stop' })
  expect(interpret('No delivery tomorrow evening, stop messaging me.', reproducedAt)).toEqual({ kind: 'stop' })
  expect(interpret('No delivery tomorrow evening, I refuse delivery.', reproducedAt)).toEqual({ kind: 'refusal' })
})

it('preserves comma-separated corrections alongside genuine scheduling questions', () => {
  expect(interpret('No, tomorrow evening', reproducedAt)).toEqual({
    kind: 'choice', choice: { date: '2026-12-26', slot: 'evening' },
  })
  expect(interpret('No, make it tomorrow evening', reproducedAt)).toEqual({
    kind: 'choice', choice: { date: '2026-12-26', slot: 'evening' },
  })
})

it('leaves empty conversations and pending proposals untouched on rejected negated or question-form requests', async () => {
  const pool = {} as Pool
  const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as PoolClient
  const store = { pool, config: {} as Store['config'], businessClock: () => reproducedAt }
  const chat = conversationRecords.conversations(pool, store.config)
  const save = vi.spyOn(proposals, 'saveProposal')
  const confirm = vi.spyOn(proposals, 'confirmProposal')
  vi.spyOn(records, 'locked').mockImplementation(async (_, __, work) => work(client, currentRow))
  vi.spyOn(records, 'readConversation').mockImplementation(async () => currentRow)

  const baseRow: Conversation = {
    tenant: 'synthetic', scope: 'demo', id, ndr: 'fixture', reasonCode: 'CUSTOMER_NOT_REACHABLE',
    ndrStatus: 'open', language: 'en', version: '2', actionVersion: null, databaseTime: reproducedAt,
    state: 'open', owner: 'bot', ownerRef: null, proposal: null, sequence: '3',
    authorized: true, closed: false, hasInbound: true, identified: true, suppressed: false,
  }
  let currentRow: Conversation = baseRow
  const reply = vi.fn(async () => true)
  vi.spyOn(conversationRecords, 'conversations').mockReturnValue({
    ...chat,
    load: async () => currentRow,
    inbound: async () => ({ accepted: true, suppressed: false, acknowledgementReserved: false }),
    reply,
  })
  const rejected = [
    'No delivery tomorrow evening please.',
    'Nahi delivery kal shaam.',
    'नहीं डिलीवरी कल शाम।',
    'இல்லை டெலிவரி நாளை மாலை.',
    'Tomorrow evening works for me?',
    'Please deliver it tomorrow evening?',
    'I would like delivery tomorrow evening?',
    'Kal shaam deliver kar do?',
    'कृपया कल सुबह डिलीवरी करें?',
    'நாளை மாலை டெலிவரி செய்யுங்கள்?',
    "Tomorrow evening, but don't book it yet.",
  ]
  for (const text of rejected) {
    expect(interpret(text, reproducedAt), text).toEqual({ kind: 'unknown' })
  }
  try {
    const service = conversationService(store, { lookupNdr: async () => ({ kind: 'not_found' }) })
    vi.spyOn(proposals, 'loadProposal').mockResolvedValue(null)
    for (const text of rejected) {
      reply.mockClear()
      const res = await service.turn(currentRow, text, {
        signal: new AbortController().signal, deadlineMs: Date.now() + 22000,
      })
      expect(res).toEqual({
        messages: [{ text: 'Please choose today or one of the next three days in IST, excluding Sundays.' }],
      })
      expect(save).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
    }
    currentRow = { ...baseRow, state: 'awaiting_confirmation', proposal: 1 }
    vi.spyOn(proposals, 'loadProposal').mockResolvedValue({
      version: 1, status: 'presented', value: { kind: 'reattempt', date: '2026-12-26', slot: 'morning' }, corrected: false,
    })
    for (const text of rejected) {
      reply.mockClear()
      const res = await service.turn(currentRow, text, {
        signal: new AbortController().signal, deadlineMs: Date.now() + 22000,
      })
      expect(res).toEqual({
        messages: [{ text: 'Please confirm 2026-12-26 morning or choose a different date or slot.' }],
      })
      expect(save).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
    }
  } finally {
    vi.restoreAllMocks()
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
  for (const text of ['yes?',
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
  for (const text of ['order 123 costs too much', '2026-12-25 morning?',
    'do not confirm 2026-12-25 morning', 'yes, 2026-12-27 morning']) {
    expect(interpret(text, friday).kind).toBe('unknown')
  }
})

it('fails a turn when saving the replacement draft is refused', async () => {
  const pool = {} as Pool
  const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as PoolClient
  const store = { pool, config: {} as Store['config'] }
  const row: Conversation = {
    tenant: 'synthetic', scope: 'demo', id, ndr: 'fixture', reasonCode: 'CUSTOMER_NOT_REACHABLE',
    ndrStatus: 'open', language: 'en', version: '2', actionVersion: null, databaseTime: new Date('2026-12-25T10:00:00+05:30'),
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

it.each([
  ['yes but evening instead', 'evening'],
  ['no, tomorrow morning', 'morning'],
  ['haan lekin shaam ko', 'evening'],
  ['हाँ लेकिन शाम', 'evening'],
  ['ஆம் ஆனால் மாலை', 'evening'],
])('treats %s as a correction requiring fresh confirmation', (text, slot) => {
  const result = interpret(text, new Date('2026-12-24T23:59:59+05:30'))
  expect(result).toMatchObject({ kind: 'choice', choice: { slot } })
})

it.each([
  ['STOP', 'stop'], ['stop.', 'stop'], ['unsubscribe', 'stop'],
  ['stop messaging me and deliver tomorrow', 'stop'], ['do not contact me again, schedule tomorrow', 'stop'],
  ['mujhe message mat karo', 'stop'], ['मुझे संदेश मत भेजो', 'stop'],
  ['எனக்கு செய்தி அனுப்பாதீர்கள்', 'stop'], ['stop wasting my time', 'abuse'], ['do not stop delivery', 'unknown'],
  ["don't confirm", 'decline'], ['yes, cancel it', 'decline'], ['yes, but cancel order 123', 'decline'],
  ['okay but change address', 'address'], ['confirm prepaid', 'prepaid'], ['please change my phone number', 'phone'],
  ['refuse delivery', 'refusal'], ['I did not order this', 'dispute'], ['what is the cricket score', 'off_topic'],
  ['give me a discount', 'commercial'], ['kal', 'invalid'], ['today tomorrow evening', 'invalid'],
])('classifies %s without authorizing a shipment action', (text, kind) => {
  expect(interpret(text, new Date('2026-12-24T10:00:00+05:30')).kind).toBe(kind)
})

it('keeps the two SQL re-attempt predicates in parity and preserves the active guards', () => {
  const load = (file: string) => readFileSync(new URL('../db/' + file, import.meta.url), 'utf8')
  const migration = load('007.sql')
  const predicate = `reason_code IN (${reattemptReasons.map(reason => `'${reason}'`).join(',')})`
  expect(migration.split(predicate)).toHaveLength(3)
  const priorAuthorization = 'CREATE OR REPLACE ' + load('005.sql').split('CREATE FUNCTION guard_reattempt_history')[0]!
    .slice(load('005.sql').indexOf('FUNCTION reattempt_authorized'))
  const priorGuard = load('006.sql').slice(load('006.sql').indexOf('CREATE OR REPLACE FUNCTION guard_action'))
  expect(migration.slice(migration.indexOf('CREATE OR REPLACE')).replaceAll(predicate, "reason_code='CUSTOMER_NOT_REACHABLE'"))
    .toBe(priorAuthorization + priorGuard)
})

it('offers five distinct openings in all four languages and asks about missing preferences', () => {
  for (const language of ['en', 'hinglish', 'hi', 'ta'] as const) {
    const greetings = openingReasons.map(reason => openingCopy(reason, language))
    expect(new Set(greetings).size).toBe(5)
    if (language === 'hi') expect(greetings.every(text => /\p{Script=Devanagari}/u.test(text))).toBe(true)
    if (language === 'ta') expect(greetings.every(text => /\p{Script=Tamil}/u.test(text))).toBe(true)
  }
  for (const reason of openingReasons) {
    expect(openingCopy(reason, null)).toBe('English, Hinglish, हिंदी, தமிழ்?')
    expect(openingCopy(reason, 'unknown')).toBe('English, Hinglish, हिंदी, தமிழ்?')
  }
})

it('keeps neutral replies in the persisted language and honors explicit language over mixed evidence', () => {
  const now = new Date('2026-12-24T10:00:00+05:30')
  for (const text of ['OK', '2026-12-25', '123456', 'அருண்', 'हाँ', 'morning']) {
    expect(responseLanguage(text, interpret(text, now), 'ta')).toBe('ta')
  }
  expect(responseLanguage('நாளை காலை', interpret('நாளை காலை', now), 'en')).toBe('ta')
  const correction = 'haan lekin shaam ko'
  expect(responseLanguage(correction, interpret(correction, now), 'en')).toBe('hinglish')
  const mixed = 'English: நாளை காலை'
  expect(interpret(mixed, now)).toEqual({ kind: 'choice', choice: { date: '2026-12-25', slot: 'morning' } })
  expect(responseLanguage(mixed, interpret(mixed, now), 'hi')).toBe('en')
})

const schedulingClock = new Date('2026-12-24T10:00:00+05:30')

it.each([
  'पता नहीं', 'मुझे पता नहीं', 'can I change my address?', 'is prepaid available?', 'what if I refuse?',
  'do not change address', "don't refuse delivery", "don't switch to prepaid",
])('keeps %s neutral during confirmation', text => {
  const intent = interpret(text, schedulingClock)
  expect(intent.kind).toBe('unknown')
  expect(responseLanguage(text, intent, 'ta')).toBe('ta')
})

it.each([
  ['मेरा पता बदलें', 'address'], ['han, cancel it', 'decline'], ['OK', 'ack'],
  ['booking status?', 'status'], ['not my order', 'dispute'], ['did not order', 'dispute'],
])('recognizes the explicit intent in %s', (text, kind) => {
  expect(interpret(text, schedulingClock).kind).toBe(kind)
})

it.each([
  ['OK, tomorrow morning', 'morning'], ['okay, 2026-12-25 evening', 'evening'],
])('presents %s as a choice requiring fresh confirmation', (text, slot) => {
  expect(interpret(text, schedulingClock)).toEqual({ kind: 'choice', choice: { date: '2026-12-25', slot } })
})

it('wires verified PIN, baseline-gated address writer and delivery evidence adapters into the default evaluator', async () => {
  vi.stubEnv('DATABASE_URL', 'synthetic-test-config')
  vi.spyOn(database, 'createPool').mockReturnValue({ on() {} } as unknown as Pool)
  vi.spyOn(protection, 'persistenceConfig').mockReturnValue({} as Store['config'])
  const serviceFactory = vi.spyOn(conversation, 'conversationService').mockReturnValue({
    ...service, turn: async () => ({ messages: [] }),
  })
  const pinRead = vi.spyOn(sharedTmsReliability, 'readPin').mockResolvedValue({
    kind: 'ok', body: { pincode: '222222', serviceable: true, extra: 'SYNTHETIC_META' },
  })
  try {
    const response = await createApp(undefined, { enabled: true }).request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(start),
    })
    expect(response.status).toBe(200)
    const address = serviceFactory.mock.calls[0]?.[3]
    const delivery = serviceFactory.mock.calls[0]?.[4]
    expect(typeof address?.readBaseline).toBe('function')
    expect(typeof address?.write).toBe('function')
    expect(typeof delivery?.evidence?.baseline).toBe('function')
    expect(typeof delivery?.evidence?.verify).toBe('function')
    expect(await address?.check(start.tms_api_key, '222222', {
      deadlineMs: Date.now() + 5000, signal: new AbortController().signal,
    })).toBe('serviceable')
    expect(pinRead).toHaveBeenCalledExactlyOnceWith(expect.any(Function), start.tms_api_key, '222222', expect.any(Object))
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }
})

const saturdayEvening = new Date('2026-12-26T18:57:00+05:30')
it.each([
  ['Can you deliver on Monday morning?', 'choice', '2026-12-28', 'morning'],
  ['Monday evening would be better.', 'choice', '2026-12-28', 'evening'],
  ['Actually Monday evening would be better.', 'choice', '2026-12-28', 'evening'],
  ['Could you reschedule my delivery for Tuesday in the afternoon?', 'choice', '2026-12-29', 'afternoon'],
  ['Could we move my delivery to Tuesday instead?', 'choice', '2026-12-29', undefined],
  ['क्या आप सोमवार को सुबह डिलीवरी कर सकते हैं?', 'choice', '2026-12-28', 'morning'],
  ['Kya aap Monday ko shaam mein deliver kar sakte ho?', 'choice', '2026-12-28', 'evening'],
  ['திங்கட்கிழமை மாலையில் டெலிவரி செய்ய முடியுமா?', 'choice', '2026-12-28', 'evening'],
  ['Make it Tuesday instead.', 'choice', '2026-12-29', undefined],
  ['Please deliver it in the evening.', 'choice', undefined, 'evening'],
  ['Yes, Monday evening.', 'confirm', '2026-12-28', 'evening'],
  ['Monday ko shaam mein deliver karna.', 'choice', '2026-12-28', 'evening'],
  ['कृपया सोमवार को शाम में डिलीवरी कर दीजिए।', 'choice', '2026-12-28', 'evening'],
  ['हाँ, मंगलवार दोपहर', 'confirm', '2026-12-29', 'afternoon'],
  ['திங்கட்கிழமை காலை டெலிவரி செய்ய முடியுமா?', 'choice', '2026-12-28', 'morning'],
  ['ஆம், திங்கள் மாலை', 'confirm', '2026-12-28', 'evening'],
  ['Saturday afternoon', 'choice', '2026-12-26', 'afternoon'],
])('resolves the complete civil-calendar request %s', (text, kind, date, slot) => {
  expect(interpret(text!, saturdayEvening)).toEqual({ kind, choice: { date, slot } })
})

it.each(['Sunday', 'Can you deliver on Wednesday afternoon?', 'ஞாயிறு மாலை', 'रविवार सुबह',
  'Can I get it tomorrow afternoon?', 'Kal subah delivery kar dena.', 'कल सुबह डिलीवरी करें।',
  'kal subah', 'कल', 'परसों शाम'])('never substitutes a date for %s', text => {
  expect(interpret(text, saturdayEvening).kind).toBe('invalid')
})

it('resolves a forward-looking kal only against the current IST date', () => {
  expect(interpret('kal shaam', saturdayEvening)).toEqual({ kind: 'invalid', slot: 'evening' })
  expect(interpret('Kal subah delivery kar dena.', new Date('2026-12-26T18:30:00Z')))
    .toEqual({ kind: 'choice', choice: { date: '2026-12-28', slot: 'morning' } })
  expect(interpret('शुक्रवार शाम', new Date('2026-12-31T21:30:00+05:30')))
    .toEqual({ kind: 'choice', choice: { date: '2027-01-01', slot: 'evening' } })
})

it.each(['No Monday evening', 'Please don’t deliver on Monday', 'Monday or Tuesday morning',
  'Monday morning or evening', 'Yes, Tuesday but Monday', 'Yes, Monday morning?!', 'Next Monday',
  'Monday ko shaam mein deliver mat karna', 'सोमवार सुबह नहीं', 'திங்கள் காலை வேண்டாம்',
  'Can you deliver on Monday evening if I agree?', 'Monday Road, House 4'])('does not act on %s', text => {
  expect(['choice', 'confirm']).not.toContain(interpret(text, saturdayEvening).kind)
})

it.each([
  ['Why was my delivery unsuccessful?', 'failure', 'en'],
  ['Why did my delivery fail?', 'failure', 'en'],
  ['What was the reason for the failed attempt on my shipment?', 'failure', 'en'],
  ['Where is my parcel?', 'tracking', 'en'],
  ['When will my parcel arrive?', 'tracking', 'en'],
  ['Can you tell me the delivery status?', 'tracking', 'en'],
  ['How soon will the package arrive?', 'tracking', 'en'],
  ['Delivery kyun nahi hui?', 'failure', 'hinglish'],
  ['Mera parcel kab aayega?', 'tracking', 'hinglish'],
  ['मुझे मेरा सामान कब मिलेगा?', 'tracking', 'hi'],
  ['मेरी डिलीवरी क्यों नहीं हुई?', 'failure', 'hi'],
  ['எனது பார்சல் எப்போது வரும்?', 'tracking', 'ta'],
  ['என் ஆர்டர் எங்கே இருக்கிறது?', 'tracking', 'ta'],
  ['Can I speak to a human?', 'support', 'en'],
])('distinguishes the question and reply language for %s', (text, kind, language) => {
  const intent = interpret(text, saturdayEvening)
  expect(intent.kind).toBe(kind)
  expect(responseLanguage(text, intent, language === 'en' ? 'ta' : 'en')).toBe(language)
})

it('keeps neutral data and STOP separate from scheduling and assistance', () => {
  for (const text of ['Monday', '110001', 'OK', 'Address: 12 Monday Road', 'Landmark: தமிழ் பள்ளி'])
    expect(responseLanguage(text, interpret(text, saturdayEvening), 'hi')).toBe('hi')
  expect(interpret('Why did my delivery fail? STOP. Yes, Monday morning.', saturdayEvening)).toEqual({ kind: 'stop' })
})

it('answers the Saturday questions and replaces a proposal without dispatch in a review workspace', async () => {
  const pool = {} as Pool
  const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as PoolClient
  const store = { pool, config: {} as Store['config'], businessClock: () => saturdayEvening }
  const row: Conversation = {
    tenant: 'demo-public-12345678-1234-4123-8123-123456789012', scope: 'demo', id, ndr: 'fixture',
    reasonCode: 'CUSTOMER_NOT_REACHABLE', ndrStatus: 'open', language: 'en', version: '2',
    actionVersion: null, databaseTime: saturdayEvening, state: 'open', owner: 'bot', ownerRef: null,
    proposal: null, sequence: '3', authorized: true, closed: false, hasInbound: true, identified: true, suppressed: false,
  }
  let current: Awaited<ReturnType<typeof proposals.loadProposal>> = null
  const confirm = vi.spyOn(proposals, 'confirmProposal')
  const save = vi.spyOn(proposals, 'saveProposal').mockImplementation(async (_, __, input) => {
    const version = (row.proposal ?? 0) + 1
    row.proposal = version
    current = { value: input.change, version, status: 'presented', corrected: version > 1 }
    return { version, presented: true }
  })
  vi.spyOn(proposals, 'loadProposal').mockImplementation(async () => current)
  const chat = conversationRecords.conversations(pool, store.config)
  vi.spyOn(records, 'locked').mockImplementation(async (_, __, work) => work(client, row))
  vi.spyOn(records, 'readConversation').mockResolvedValue(row)
  vi.spyOn(conversationRecords, 'conversations').mockReturnValue({
    ...chat, load: async () => row, inbound: async (_, __, language) => {
      row.language = language ?? row.language
      return { accepted: true, suppressed: false, acknowledgementReserved: false }
    }, reply: async () => true,
  })
  try {
    const service = conversationService(store, { lookupNdr: async () => { throw Error() } })
    const turn = async (text: string) => {
      const result = await service.turn(row, text, {
        signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000,
      })
      if (!('messages' in result)) throw Error('Unexpected action')
      return result.messages.map(item => item.text).join('')
    }
    expect(await turn('Why was my delivery unsuccessful?')).toMatch(/couldn’t reach you/)
    expect(save).not.toHaveBeenCalled()
    expect(await turn('Can you deliver on Monday morning?')).toMatch(/confirm 2026-12-28.*morning/)
    expect(await turn('Actually Monday evening would be better.')).toMatch(/confirm 2026-12-28.*evening/)
    expect(await turn('Yes, Monday evening.')).toMatch(/Booking is currently unavailable/)
    expect(await turn('Mera parcel kab aayega?')).toMatch(/live tracking.*nahi/)
    expect(await turn('मुझे मेरा सामान कब मिलेगा?')).toMatch(/लाइव ट्रैकिंग/)
    expect(await turn('எனது பார்சல் எப்போது வரும்?')).toMatch(/சரியான நேரமோ/)
    expect(await turn('Where is my package?')).toMatch(/live tracking/)
    expect(await turn('Yes, Monday morning.')).toMatch(/confirm 2026-12-28 evening/)
    expect(await turn('Yes')).toMatch(/confirm 2026-12-28 evening/)
    expect(save).toHaveBeenCalledTimes(2)
    expect(confirm).not.toHaveBeenCalled()
    row.owner = 'human'
    expect(await turn('When will my delivery arrive?')).toBe('')
  } finally {
    vi.restoreAllMocks()
  }
})

it.each([
  ['Where is my parcel, I want a refund', 'commercial'],
  ['Why did my delivery fail, give me a discount', 'commercial'],
  ['मेरी डिलीवरी क्यों नहीं हुई, refund please?', 'commercial'],
  ['When is the courier coming and can I get free shipping?', 'commercial'],
  ['Where is my parcel, you are an idiot', 'abuse'],
  ['Why did my delivery fail, I never placed this order', 'dispute'],
  ['I never ordered this product.', 'dispute'],
  ['No, nobody in my family ordered it either.', 'dispute'],
  ['I want to return it.', 'refusal'],
  ['Where is my parcel, I want to pay online', 'prepaid'],
  ['Why did my delivery fail, my address is 12 Example Street', 'address'],
  ['Mera parcel kab aayega, prepaid kar do', 'prepaid'],
  ["Where is my order, don't return it", 'unknown'],
  ['I never want to return it', 'unknown'],
  ['Where is my parcel, I never placed this order?', 'dispute'],
  ['Where is the order and can I pay online?', 'prepaid'],
  ["Where is my parcel, don't switch to prepaid?", 'unknown'],
  ['முகவரி மாற்ற வேண்டும், பார்சல் எங்கே?', 'address'],
  ['Can someone help me?', 'support'],
  ['I need a live agent.', 'support'],
  ['Please put me through to an operator.', 'support'],
  ['STOP: I don’t want any further messages', 'stop'],
  ['Please reschedule and stop messaging me.', 'stop'],
  ['Where is my parcel and unsubscribe me', 'stop'],
  ['message bhejna band karo', 'stop'],
  ['இனி செய்தி அனுப்ப வேண்டாம்.', 'stop'],
  ['मुझे अब संदेश न भेजें', 'stop'],
  ['Return mat karo', 'unknown'],
  ['Why did my delivery fail? STOP: no more delivery, refund now', 'stop'],
  ['UNSUBSCRIBE: remove me from this messaging list', 'stop'],
  ['  sTop. ', 'stop'], ['Stop messaging me.', 'stop'], ['Don’t message me again.', 'stop'],
  ['Do not contact me again.', 'stop'], ['मुझे दोबारा संदेश न भेजें।', 'stop'],
  ['Mujhe dobara message mat karo!', 'stop'], ['இனி எனக்கு செய்தி அனுப்பாதீர்கள்.', 'stop'],
  ["don't stop my delivery", 'unknown'], ['stop changing my address', 'address'],
])('prioritizes policy, withdrawal and mixed intent in %s', (text, kind) => {
  expect(interpret(text, saturdayEvening).kind).toBe(kind)
})

it.each([
  ['Please continue in English.', 'en'], ['Can we speak in Hindi?', 'hi'], ['English please.', 'en'],
  ['Hindi mein batao.', 'hi'], ['Reply in Tamil.', 'ta'], ['Switch to English.', 'en'],
  ['हिंदी में बात कीजिए।', 'hi'], ['தமிழில் பதிலளிக்கவும்.', 'ta'],
])('switches immediately on %s and keeps the preference on fragments', (text, language) => {
  const intent = interpret(text, saturdayEvening)
  expect(intent).toEqual({ kind: 'choose_language', language })
  expect(responseLanguage(text, intent, 'ta')).toBe(language)
  for (const next of ['Monday evening', '110001', 'OK', 'Tuesday afternoon', 'tomorrow evening', 'today morning'])
    expect(responseLanguage(next, interpret(next, saturdayEvening), language)).toBe(language)
})
