import { expect, it, vi } from 'vitest'
import { classifyShipment, createReattemptClient, decodeReattempt, freezeReattempt } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const awb = '000148'
const key = 'SYNTHETIC_REATTEMPT_KEY'
const idempotencyKey = 'b36bd05a-e176-408d-9569-68ff8e320cf0'
const target = { ...decodeReattempt(freezeReattempt(awb, '2026-12-25', 'morning')), idempotencyKey }
const deadline = () => ({ deadlineMs: Date.now() + 5000 })

it('accepts no booking evidence from the observed live shape by default', async () => {
  const body = { awb, status: 'unknown', timeline: [{ event: 'unknown' }, { event: 'booked' }] }
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body))
  const provider = createReattemptClient({ fetch: request, reliability: createTmsReliability() })
  const authorize = vi.fn().mockResolvedValue(target)
  expect(provider.dispatchEnabled).toBe(false)
  expect(await provider.write(key, authorize, deadline())).toEqual({ kind: 'not_dispatched' })
  expect(authorize).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(await provider.read(key, target, deadline())).toEqual({ kind: 'unknown' })
  expect(request.mock.calls[0]?.[1]?.method).toBe('GET')
})

it.each([{ awb: '000999', status: 'fixture', timeline: [{ event: 'fixture_booked' }] },
  { awb, status: 'fixture', timeline: [{ event: 1 }] }, { awb, status: 'fixture' }, { awb, timeline: [] }])(
  'withholds mismatched or malformed shipment data from the evidence classifier', body => {
    const shipment = vi.fn(() => 'confirmed' as const)
    expect(classifyShipment(body, target, { shipment })).toEqual({ kind: 'unknown' })
    expect(shipment).not.toHaveBeenCalled()
  },
)

it('requires a finite documented retention policy before permitting replay evidence', () => {
  const body = { awb, status: 'fixture', timeline: [{ event: 'fixture_not_applied' }] }
  const shipment = () => 'retry_not_applied' as const
  expect(classifyShipment(body, target, { shipment })).toEqual({ kind: 'unknown' })
  expect(classifyShipment(body, target, { shipment, replayRetentionMs: Infinity })).toEqual({ kind: 'unknown' })
  expect(classifyShipment(body, target, { shipment, replayRetentionMs: 30_000 })).toEqual({ kind: 'retry_not_applied', retentionMs: 30_000 })
})

it.each([201, 302, 409, 422, 429, 500])('performs just one POST for HTTP %i', async status => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('private', { status, headers: { 'Retry-After': '90' } }))
  const provider = createReattemptClient({ fetch: request, reliability: createTmsReliability(),
    evidence: { shipment: () => 'unknown', definitelyRejected: code => code === 422 } })
  const authorize = vi.fn().mockResolvedValue(target)
  expect(await provider.write(key, authorize, deadline())).toMatchObject({ status })
  expect(authorize).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL('https://d2fx6o52qv8n2b.cloudfront.net/v1/shipments/' + awb + '/reattempt'),
    expect.objectContaining({ method: 'POST', redirect: 'error', body: target.body, headers: {
      Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey,
    } }))
  expect(provider.isDefiniteRejection(status)).toBe(status === 422)
})

it('honors the shared POST 429 cooldown before either another authorization or shipment read', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '90' } }))
  const provider = createReattemptClient({ fetch: request, reliability: createTmsReliability({ now: () => 0 }),
    evidence: { shipment: () => 'unknown' } })
  const authorize = vi.fn().mockResolvedValue(target)
  expect(await provider.write(key, authorize, deadline())).toMatchObject({ status: 429, retryAfterSeconds: 90 })
  expect(await provider.write(key, authorize, deadline())).toMatchObject({ kind: 'rate_limit', retryAfterSeconds: 90 })
  expect(await provider.read(key, target, deadline())).toEqual({ kind: 'unknown' })
  expect(authorize).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledOnce()
})

it('does not send a POST if cancellation arrives during authorization', async () => {
  const controller = new AbortController()
  const request = vi.fn<typeof fetch>()
  const client = createReattemptClient({ fetch: request, reliability: createTmsReliability(), evidence: { shipment: () => 'unknown' } })
  const outcome = await client.write(key, async () => { controller.abort(); return target }, { ...deadline(), signal: controller.signal })
  expect(outcome).toEqual({ kind: 'not_dispatched' })
  expect(request).not.toHaveBeenCalled()
})

it('rejects a changed or unsafe saved wire payload', () => {
  expect(() => freezeReattempt('../awb', '2026-12-25', 'morning')).toThrow()
  const payload = decodeReattempt(freezeReattempt(awb, '2026-12-25', 'morning'))
  expect(() => decodeReattempt(JSON.stringify({ ...payload, body: payload.body.replace('morning', 'evening') }))).toThrow()
})

it('uses identical bytes on an explicitly authorized fixture replay after a commit and lost response', async () => {
  const remote = new Map<string, string>()
  const attempts: { key: string; body: string }[] = []
  const request = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
    const key = new Headers(init?.headers).get('idempotency-key')!
    const body = init?.body as string
    attempts.push({ key, body })
    if (remote.has(key)) expect(remote.get(key)).toBe(body)
    else {
      remote.set(key, body)
      throw Error('SYNTHETIC_DROPPED_RESPONSE')
    }
    return new Response(null, { status: 204 })
  })
  const client = createReattemptClient({ fetch: request, reliability: createTmsReliability(), evidence: { shipment: () => 'unknown' } })
  const authorize = vi.fn().mockResolvedValue(target)
  expect(await client.write(key, authorize, deadline())).toMatchObject({ kind: 'unavailable' })
  expect(request).toHaveBeenCalledOnce()
  // This fixture grants a second transport authorization. It does not relax the durable replay prerequisites.
  expect(await client.write(key, authorize, deadline())).toMatchObject({ status: 204 })
  expect(attempts).toEqual([{ key: idempotencyKey, body: target.body }, { key: idempotencyKey, body: target.body }])
  expect(remote.size).toBe(1)
})

it('releases a short Retry-After embargo exactly at the boundary for a fresh authorization', async () => {
  let clock = 0
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const client = createReattemptClient({ fetch: request, reliability: createTmsReliability({ now: () => clock }),
    evidence: { shipment: () => 'unknown' } })
  const authorize = vi.fn().mockResolvedValue(target)
  expect(await client.write(key, authorize, deadline())).toMatchObject({ status: 429, retryAfterSeconds: 1 })
  clock = 999
  expect(await client.write(key, authorize, deadline())).toMatchObject({ kind: 'rate_limit' })
  expect(authorize).toHaveBeenCalledOnce()
  clock = 1000
  expect(await client.write(key, authorize, deadline())).toMatchObject({ status: 204 })
  expect(authorize).toHaveBeenCalledTimes(2)
})

it('times out a transmitted POST and discards its late successful response body', async () => {
  vi.useFakeTimers()
  try {
    const cancel = vi.fn()
    const late = new Response(new ReadableStream({ cancel }))
    const request = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(late), 4100)))
    const client = createReattemptClient({ fetch: request, reliability: createTmsReliability(), evidence: { shipment: () => 'unknown' } })
    const result = client.write(key, async () => target, deadline())
    await vi.advanceTimersByTimeAsync(3999)
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ kind: 'timeout' })
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(cancel).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('preserves upstream 429 attribution, Retry-After and cooldown error on POST write failures', async () => {
  const reliability = createTmsReliability({ now: () => 0, limiter: {
    tryAcquire: () => ({ kind: 'admitted' }),
    imposeCooldown: async () => { throw Error('SYNTHETIC_COOLDOWN_WRITE_ERROR') },
  } })
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('private', { status: 429, headers: { 'Retry-After': '45' } }))
  const client = createReattemptClient({ fetch: request, reliability, evidence: { shipment: () => 'unknown' } })
  expect(await client.write(key, async () => target, deadline())).toEqual({
    kind: 'http_failure', status: 429, redirected: false, rateLimitSource: 'upstream',
    retryAfterSeconds: 45, cooldownError: 'quota_coordination_unavailable',
  })
  expect(request).toHaveBeenCalledOnce()
})

it('preserves upstream 429 attribution and completes cooldown persistence when deadline expires during cooldown', async () => {
  vi.useFakeTimers()
  try {
    let clock = 0
    let persisted = false
    let release!: () => void
    const cooldownGate = new Promise<void>(resolve => { release = resolve })
    let imposedDelay = 0
    const reliability = createTmsReliability({
      now: () => clock,
      limiter: {
        tryAcquire: () => imposedDelay > 0 ? { kind: 'deferred', source: 'upstream', delayMs: imposedDelay } : { kind: 'admitted' },
        async imposeCooldown(_id, delayMs) {
          await cooldownGate
          imposedDelay = delayMs
          persisted = true
        },
      },
    })
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
    const client = createReattemptClient({ fetch: request, reliability, evidence: { shipment: () => 'unknown' } })
    const pending = client.write(key, async () => target, { deadlineMs: Date.now() + 200 })
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toEqual({
      kind: 'http_failure', status: 429, redirected: false, rateLimitSource: 'upstream',
      retryAfterSeconds: 30, cooldownError: 'quota_coordination_unavailable',
    })
    expect(persisted).toBe(false)
    release()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(persisted).toBe(true)
    expect(imposedDelay).toBe(30_000)
    expect(await client.write(key, async () => target, deadline())).toMatchObject({
      kind: 'rate_limit', rateLimitSource: 'upstream', retryAfterSeconds: 30,
    })
    expect(request).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('cancels unused slow or oversized HTTP 200 POST response bodies immediately without buffering', async () => {
  const slowCancel = vi.fn()
  const slowResponse = new Response(new ReadableStream({ cancel: slowCancel }), { status: 200 })
  const slowGetReader = vi.spyOn(slowResponse.body!, 'getReader')
  const slowRequest = vi.fn<typeof fetch>().mockResolvedValue(slowResponse)
  const client = createReattemptClient({ fetch: slowRequest, reliability: createTmsReliability(),
    evidence: { shipment: () => 'unknown' } })
  expect(await client.write(key, async () => target, deadline())).toEqual({ kind: 'ok', status: 200, body: undefined })
  expect(slowCancel).toHaveBeenCalledOnce()
  expect(slowGetReader).not.toHaveBeenCalled()

  const bigCancel = vi.fn()
  const bigResponse = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024)) },
    cancel: bigCancel,
  }), { status: 200 })
  const bigGetReader = vi.spyOn(bigResponse.body!, 'getReader')
  const bigRequest = vi.fn<typeof fetch>().mockResolvedValue(bigResponse)
  const bigClient = createReattemptClient({ fetch: bigRequest, reliability: createTmsReliability(),
    evidence: { shipment: () => 'unknown' } })
  expect(await bigClient.write(key, async () => target, deadline())).toEqual({ kind: 'ok', status: 200, body: undefined })
  expect(bigCancel).toHaveBeenCalledOnce()
  expect(bigGetReader).not.toHaveBeenCalled()
})

it('still reads bounded JSON POST response bodies when callers explicitly request readBody', async () => {
  const reliability = createTmsReliability()
  const okRequest = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ accepted: true }))
  expect(await reliability.writeReattempt(okRequest, key, async () => target, { ...deadline(), readBody: true }))
    .toEqual({ kind: 'ok', status: 200, body: { accepted: true } })

  const bigCancel = vi.fn()
  const bigResponse = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) },
    cancel: bigCancel,
  }), { status: 200 })
  const bigRequest = vi.fn<typeof fetch>().mockResolvedValue(bigResponse)
  expect(await reliability.writeReattempt(bigRequest, key, async () => target, { ...deadline(), readBody: true }))
    .toEqual({ kind: 'malformed_response', status: 200 })
  expect(bigCancel).toHaveBeenCalledOnce()
})
