import { expect, it, vi } from 'vitest'
import { discoverContract, inspectShipment, parseInspectOptions } from '../scripts/tms-shipment-inspect.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const key = 'SYNTHETIC_DEMO_KEY'
const awb = '000847291735'
const sample = (value: unknown = awb) => Response.json({ data: [{ awb: value, phone: 'SYNTHETIC_PHONE' }] })

function inspect(request: typeof fetch, credential: unknown = key) {
  return inspectShipment(credential, request, createTmsReliability())
}

it('makes two fixed-origin GETs and projects only allowlisted shipment metadata', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(sample())
    .mockResolvedValueOnce(Response.json({ data: { shipment: {
      awb,
      customer: { name: 'SYNTHETIC_NAME', address: 'SYNTHETIC_ADDRESS' },
      timeline: [
        { event_type: 'REATTEMPT_SCHEDULED', status: 'Confirmed', idempotency_key: 'SYNTHETIC_ACTION_KEY',
          date: '2026-12-26', slot: 'Morning', note: { timeline: ['SYNTHETIC_NOTE'] } },
        { event_type: 'SYNTHETIC_UNKNOWN_ENUM', SYNTHETIC_DYNAMIC_KEY: { status: 'confirmed' } },
      ],
    } } }))

  const result = await inspect(request)

  expect(request.mock.calls.map(([url]) => String(url))).toEqual([
    'https://d2fx6o52qv8n2b.cloudfront.net/v1/ndr?status=open&per_page=1',
    'https://d2fx6o52qv8n2b.cloudfront.net/v1/shipments/' + awb,
  ])
  for (const [, options] of request.mock.calls) {
    expect(options).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer ' + key }, redirect: 'error' })
    expect(options?.body).toBeUndefined()
  }
  expect(result.sample).toEqual({ status: 'found', http_status: 200, count: 1 })
  expect(result.shipment).toEqual({ status: 'ok', http_status: 200, identity: 'match', schema: {
    type: 'object', fields: { data: { type: 'object', fields: { shipment: { type: 'object', fields: {
      awb: { type: 'string' },
      timeline: { type: 'array', count: 2, inspected_count: 2, items: [
        { type: 'object', fields: {
          event_type: { type: 'string', classification: 'reattempt_scheduled' },
          status: { type: 'string', classification: 'confirmed' },
          idempotency_key: { type: 'string' }, date: { type: 'string' },
          slot: { type: 'string', classification: 'morning' }, note: { type: 'object' },
        } },
        { type: 'object', fields: { event_type: { type: 'string', classification: 'unrecognized' } } },
      ] },
    } } } } },
  } })
  const output = JSON.stringify(result)
  expect(output).not.toMatch(/SYNTHETIC_|customer|address|2026-12-26/)
  expect(output).not.toContain(awb)
})

it.each(['.', '..', '../shipments', '%2fetc', '%2e%2e', 'A\\B', '0 1', 'A?B', 'A#B'])(
  'rejects a sample AWB that cannot be sent as a shipment path segment (%s)', async invalid => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample(invalid))
    expect(await inspect(request)).toEqual({
      sample: { http_status: 200, status: 'invalid_awb', count: 1 },
      shipment: { status: 'not_attempted' },
    })
    expect(request).toHaveBeenCalledTimes(1)
  },
)

it.each([
  [{ data: [] }, 'not_found'],
  [{ data: [{ awb: 1234 }] }, 'malformed_response'],
  [{ data: [{ awb }, { awb }] }, 'malformed_response'],
])('stops on unusable NDR samples', async (body, expected) => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body))
  expect(await inspect(request)).toMatchObject({ sample: { http_status: 200, status: expected },
    shipment: { status: 'not_attempted' } })
  expect(request).toHaveBeenCalledTimes(1)
})

it('does not make a request with a malformed demo credential', async () => {
  const request = vi.fn<typeof fetch>()
  expect(await inspect(request, 'SYNTHETIC_KEY\n')).toEqual({
    sample: { status: 'invalid_credential' }, shipment: { status: 'not_attempted' },
  })
  expect(request).not.toHaveBeenCalled()
})

it('withholds the schema for a conflicting shipment identity', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample())
    .mockResolvedValueOnce(Response.json({ shipment: { awb: '000111' }, awb }))
  expect((await inspect(request)).shipment).toEqual({ status: 'ok', http_status: 200, identity: 'mismatch' })
})

it('reports bounded collection shapes and distinguishes an unobserved identity from a match', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample())
    .mockResolvedValueOnce(Response.json({ timeline: Array.from({ length: 26 }, () => ({ id: 'SYNTHETIC_EVENT_ID' })) }))
  expect((await inspect(request)).shipment).toEqual({ status: 'ok', http_status: 200, identity: 'unobserved', schema: {
    type: 'object', fields: { timeline: { type: 'array', count: 26, inspected_count: 25, items: [
      { type: 'object', fields: { id: { type: 'string' } } },
    ] } },
  } })
})

it('uses the same credential quota for the sample and shipment', async () => {
  const reliability = createTmsReliability({ now: () => 0 })
  const warmup = vi.fn<typeof fetch>().mockImplementation(async () => sample())
  await Promise.all(Array.from({ length: 29 }, () => reliability.read(warmup, key, {})))

  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample())
  expect((await inspectShipment(key, request, reliability)).shipment).toEqual({ status: 'rate_limit' })
  expect(request).toHaveBeenCalledTimes(1)
})

it('preserves a shipment 429 cooldown without reporting headers or retrying', async () => {
  const reliability = createTmsReliability({ now: () => 0 })
  const response = new Response('SYNTHETIC_PRIVATE_BODY', { status: 429, headers: { 'Retry-After': '90' } })
  const getReader = vi.spyOn(response.body!, 'getReader')
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(response)
  expect((await inspectShipment(key, request, reliability)).shipment).toEqual({ status: 'http_failure', http_status: 429 })
  expect((await inspectShipment(key, request, reliability)).sample).toEqual({ status: 'rate_limit' })
  expect(request).toHaveBeenCalledTimes(2)
  expect(getReader).not.toHaveBeenCalled()
})

it('stops on a redirect without reporting its location', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample())
    .mockResolvedValueOnce(Response.redirect('https://example.invalid/SYNTHETIC_URL'))
  expect((await inspect(request)).shipment).toEqual({ status: 'http_failure', http_status: 302 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('cancels oversized shipment JSON without reporting a partial schema', async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) },
    cancel,
  }))
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(response)
  expect((await inspect(request)).shipment).toEqual({ status: 'malformed_response', http_status: 200 })
  expect(cancel).toHaveBeenCalledOnce()
})

it('aborts a stalled shipment body within the four-second request cap', async () => {
  vi.useFakeTimers()
  try {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(response)
    const pending = inspect(request)
    await vi.advanceTimersByTimeAsync(4000)
    expect((await pending).shipment).toEqual({ status: 'timeout', http_status: 200 })
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('requires explicit write approval and valid arguments before contract discovery', async () => {
  const request = vi.fn<typeof fetch>()
  expect(parseInspectOptions(['--allow-write'])).toBeNull()
  expect(parseInspectOptions(['--verify-replay', '--allow-write'])).toBeNull()
  expect(parseInspectOptions(['--discover-contract', '--reason-code=bad reason'])).toBeNull()
  expect(parseInspectOptions(['--discover-contract', '--language=english'])).toBeNull()
  expect(parseInspectOptions(['--discover-contract', '--awb=123'])).toBeNull()
  expect(await discoverContract(key, { discover: true }, request, createTmsReliability()))
    .toEqual({ ok: false, failure: 'write_approval_required' })
  expect(request).not.toHaveBeenCalled()
})

it.each([false, true])('checks identical-key replay on a fresh fixture (duplicate: %s)', async duplicate => {
  const posted: { key: string | null; body: unknown }[] = []
  let bookings = 0
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/sandbox/ndr') return Response.json({ awb }, { status: 201 })
    if (url.pathname === '/v1/ndr')
      return Response.json({ data: [{ awb, status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE' }], next_page: null })
    if (init?.method === 'POST') {
      posted.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: init.body })
      if (posted.length === 1 || duplicate) bookings++
      return Response.json({ awb, status: 'Reattempt-Scheduled' })
    }
    return Response.json({ awb, status: 'open', timeline: Array.from({ length: bookings }, () => ({ event: 'reattempt_scheduled' })) })
  })
  const options = parseInspectOptions(['--discover-contract', '--allow-write', '--verify-replay'])
  expect(options?.verifyReplay).toBe(true)
  const summary = await discoverContract(key, options!, request, createTmsReliability(), () => new Date('2026-12-24T12:00:00Z'))
  expect(posted).toHaveLength(2)
  expect(posted[0]?.key).toBeTruthy()
  expect(posted[1]).toEqual(posted[0])
  expect(summary).toMatchObject({ ok: !duplicate, replay: { acknowledged: true, schedule_delta: duplicate ? 1 : 0 } })
  expect(summary.failure).toBe(duplicate ? 'replay_schedule_count_changed' : undefined)
  expect(JSON.stringify(summary)).not.toContain(posted[0]!.key!)
})

it('runs one sanitized contract discovery pass and never leaks fixture values or keys', async () => {
  const fixedNow = () => new Date('2026-12-24T12:00:00Z')
  let postedKey = ''
  let ndrReads = 0
  const request = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://d2fx6o52qv8n2b.cloudfront.net')
    expect(init?.redirect).toBe('error')
    const headers = new Headers(init?.headers)
    if (init?.method === 'POST' && url.pathname === '/v1/sandbox/ndr') {
      expect(headers.get('Idempotency-Key')).toBeTruthy()
      expect(JSON.parse(String(init.body))).toEqual({
        reason_code: 'CUSTOMER_NOT_REACHABLE',
        language: 'en',
        customer_name: 'Synthetic Evaluator Fixture',
      })
      return Response.json({ awb, reason_code: 'CUSTOMER_NOT_REACHABLE', language: 'en' }, { status: 201 })
    }
    if (init?.method === 'GET' && url.pathname === '/v1/shipments/' + awb && !postedKey) {
      return Response.json({ awb, status: 'open', timeline: [{ event: 'ndr' }] })
    }
    if (init?.method === 'GET' && url.pathname === '/v1/ndr') {
      if (++ndrReads === 1) return new Response('SYNTHETIC_TRANSIENT_ERROR', { status: 500 })
      return Response.json({ data: [{ awb, status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE' }], next_page: null })
    }
    if (init?.method === 'POST' && url.pathname === '/v1/shipments/' + awb + '/reattempt') {
      postedKey = headers.get('Idempotency-Key') ?? ''
      expect(JSON.parse(String(init.body))).toEqual({
        date: '2026-12-24', slot: 'morning', note: 'Customer confirmed delivery re-attempt',
      })
      return Response.json({ ok: true, idempotency_key: postedKey, status: 'scheduled' }, { status: 202 })
    }
    return Response.json({
      awb,
      status: 'scheduled',
      timeline: [
        { event: 'ndr' },
        { event: ' Reattempt-Scheduled ', date: '2026-12-24', slot: 'morning', idempotency_key: postedKey,
          SYNTHETIC_UNLISTED_FIELD: postedKey },
      ],
    })
  })

  const result = await discoverContract(key, { discover: true, allowWrite: true }, request, createTmsReliability(), fixedNow)
  expect(result.ok).toBe(true)
  expect(result.fixture_create).toMatchObject({ ok: true, http_status: 201, awb_field: 'awb', awb_ambiguous: false })
  expect(result.baseline).toMatchObject({ status: 'ok', http_status: 200, identity: 'match', timeline_count: 1 })
  expect(result.ndr_lookup).toMatchObject({ status: 'ok', http_status: 200, count: 1, reason_match: true })
  expect(result.reattempt_post).toMatchObject({
    ok: true, http_status: 202, correlation_fields_matching_key: ['idempotency_key'],
  })
  expect(result.after).toMatchObject({
    status: 'ok', http_status: 200, identity: 'match', timeline_count: 2, timeline_delta: 1,
    appointment_fields_matching_date: ['timeline[].date'],
    appointment_fields_matching_slot: ['timeline[].slot'],
    correlation_fields_matching_key: ['timeline[].idempotency_key'],
    scheduled_event_matches: [{ date: ['date'], slot: ['slot'], key: ['[unlisted]', 'idempotency_key'] }],
    snapshot: { identity_match: true, timeline_count: 2, schedule_event_count: 1, literal_schedule_event_count: 0 },
  })
  const output = JSON.stringify(result)
  expect(output).not.toContain(key)
  expect(output).not.toContain(awb)
  expect(output).not.toContain(postedKey)
  expect(output).not.toContain('SYNTHETIC_UNLISTED_FIELD')
  expect(output).not.toContain(' Reattempt-Scheduled ')
  expect(output).not.toContain('2026-12-24')
  expect(request).toHaveBeenCalledTimes(6)
})

it('charges both discovery POSTs against the shared quota and reports a POST cooldown', async () => {
  for (const used of [30, 27]) {
    const reliability = createTmsReliability({ now: () => 0 })
    const warmup = vi.fn<typeof fetch>().mockImplementation(async () => sample())
    await Promise.all(Array.from({ length: used }, () => reliability.read(warmup, key, {})))
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ awb }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ awb, status: 'open', timeline: [] }))
      .mockResolvedValueOnce(Response.json({ data: [{ awb, status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE' }], next_page: null }))
    const result = await discoverContract(key, { discover: true, allowWrite: true }, request, reliability,
      () => new Date('2026-12-24T12:00:00Z'))
    expect(result).toMatchObject({ ok: false, failure: 'rate_limited' })
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(used === 30 ? [] : ['POST', 'GET', 'GET'])
  }
  const reliability = createTmsReliability({ now: () => 0 })
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
  await discoverContract(key, { discover: true, allowWrite: true }, request, reliability)
  expect(await reliability.read(request, key, {}, { deferRateLimit: true })).toMatchObject({
    kind: 'rate_limit', rateLimitSource: 'upstream', retryAfterSeconds: 60,
  })
  expect(request).toHaveBeenCalledOnce()
})

it('stops discovery before mutation on wrong failure reason or rate limit', async () => {
  const wrongReason = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ awb }))
    .mockResolvedValueOnce(Response.json({ awb, status: 'open', timeline: [] }))
    .mockResolvedValueOnce(Response.json({ data: [{ awb, status: 'open', reason_code: 'OTHER' }], next_page: null }))
  expect(await discoverContract(key, { discover: true, allowWrite: true }, wrongReason, createTmsReliability()))
    .toMatchObject({ ok: false, failure: 'reason_unverified', ndr_lookup: { reason_match: false } })
  expect(wrongReason).toHaveBeenCalledTimes(3)

  const limited = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('private', { status: 429, headers: { 'Retry-After': '12' } }))
  expect(await discoverContract(key, { discover: true, allowWrite: true }, limited, createTmsReliability()))
    .toMatchObject({ ok: false, failure: 'rate_limited', fixture_create: { http_status: 429, retry_after_seconds: 12 } })
  expect(limited).toHaveBeenCalledOnce()

  const readLimited = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ awb }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ awb, status: 'open', timeline: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect(await discoverContract(key, { discover: true, allowWrite: true }, readLimited, createTmsReliability()))
    .toMatchObject({ ok: false, failure: 'ndr_lookup_unavailable', ndr_lookup: { http_status: 429 } })
  expect(readLimited).toHaveBeenCalledTimes(3)
})
