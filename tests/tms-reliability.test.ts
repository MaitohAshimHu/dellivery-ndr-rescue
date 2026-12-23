import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTmsClient } from '../server/tms/client.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { createInProcessLimiter } from '../server/tms/rate-limiter.ts'
import { verifyTms } from '../scripts/tms-verify.ts'

const awb = '00012345'
const apiKey = 'SYNTHETIC_RELIABILITY_KEY'
const empty = () => Response.json({ data: [], next_page: null })
const found = () => Response.json({
  data: [{
    awb, ndr_id: 'synthetic', brand: 'synthetic', status: 'open',
    reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-21T09:30:00+05:30',
  }],
  next_page: null,
})

describe('shared TMS reliability', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T07:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('shares 30 attempts across separate clients and blocks the 31st', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => empty())
    const reliability = createTmsReliability()
    const clients = Array.from({ length: 31 }, () => createTmsClient({ fetch: request, reliability }))
    const results = await Promise.all(clients.map(client => client.lookupNdr({ apiKey, awb })))
    expect(request).toHaveBeenCalledTimes(30)
    expect(results.filter(result => result.kind === 'not_found')).toHaveLength(30)
    expect(results.filter(result => result.kind === 'rate_limit')).toHaveLength(1)
  })
})

describe('rolling quota and deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-22T07:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  function fixture(request = vi.fn<typeof fetch>().mockImplementation(async () => empty())) {
    const reliability = createTmsReliability({ random: () => 0.5 })
    const client = createTmsClient({ fetch: request, reliability })
    const lookup = (options: Partial<Parameters<typeof client.lookupNdr>[0]> = {}) =>
      client.lookupNdr({ apiKey, awb, ...options })
    return { request, reliability, client, lookup }
  }

  const deadline = (ms: number) => Date.now() + ms
  const exhausted = { kind: 'rate_limit', retryAfterSeconds: 60 }
  const notFound = { kind: 'not_found' }

  it('expires only the oldest attempt at the exact rolling-window boundary', async () => {
    const { request, lookup } = fixture()
    expect(await lookup()).toEqual(notFound)
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all(Array.from({ length: 29 }, () => lookup()))
    expect(await lookup()).toEqual({ kind: 'rate_limit', retryAfterSeconds: 59 })
    await vi.advanceTimersByTimeAsync(58999)
    expect(await lookup({ deadlineMs: deadline(1) })).toEqual({ kind: 'rate_limit', retryAfterSeconds: 1 })
    expect(request).toHaveBeenCalledTimes(30)
    await vi.advanceTimersByTimeAsync(1)
    expect(await lookup()).toEqual(notFound)
    expect(await lookup({ deadlineMs: deadline(1000) })).toEqual({ kind: 'rate_limit', retryAfterSeconds: 1 })
    expect(request).toHaveBeenCalledTimes(31)
  })

  it('gives actual distinct credentials independent budgets', async () => {
    const { request, lookup } = fixture()
    await Promise.all(Array.from({ length: 30 }, () => lookup()))
    expect(await lookup()).toEqual(exhausted)
    const other = apiKey + '_OTHER'
    await Promise.all(Array.from({ length: 30 }, () => lookup({ apiKey: other })))
    expect(await lookup({ apiKey: other })).toEqual(exhausted)
    expect(request).toHaveBeenCalledTimes(60)
  })

  it('preserves six interactive slots even when many background calls wait', async () => {
    const { request, lookup } = fixture()
    const controller = new AbortController()
    const background = Array.from({ length: 80 }, () =>
      lookup({ priority: 'background', deadlineMs: deadline(61000), signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(24)
    const interactive = await Promise.all(Array.from({ length: 6 }, () => lookup()))
    expect(interactive).toEqual(Array(6).fill(notFound))
    expect(request).toHaveBeenCalledTimes(30)
    expect(await lookup()).toMatchObject({ kind: 'rate_limit' })
    controller.abort()
    const results = await Promise.all(background)
    expect(results.filter(result => result.kind === 'cancelled')).toHaveLength(56)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rechecks admission when queued callers compete for one newly expired slot', async () => {
    const { request, lookup } = fixture()
    await lookup()
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all(Array.from({ length: 29 }, () => lookup()))
    await vi.advanceTimersByTimeAsync(58000)
    const queued = [lookup({ deadlineMs: deadline(1500) }), lookup({ deadlineMs: deadline(1500) })]
    await vi.advanceTimersByTimeAsync(999)
    expect(request).toHaveBeenCalledTimes(30)
    await vi.advanceTimersByTimeAsync(1)
    expect((await Promise.all(queued)).map(result => result.kind).sort()).toEqual(['not_found', 'rate_limit'])
    expect(request).toHaveBeenCalledTimes(31)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds credential state without evicting an active window or cooldown', async () => {
    const limiter = createInProcessLimiter({ maxCredentials: 1 })
    const first = limiter.tryAcquire('opaque-a', 'interactive')
    expect(first).toEqual({ kind: 'admitted' })
    limiter.imposeCooldown('opaque-a', 90000)
    expect(limiter.tryAcquire('opaque-b', 'interactive')).toEqual({ kind: 'deferred', delayMs: 90000, source: 'local' })
    await vi.advanceTimersByTimeAsync(60000)
    expect(limiter.tryAcquire('opaque-b', 'interactive')).toEqual({ kind: 'deferred', delayMs: 30000, source: 'local' })
    await vi.advanceTimersByTimeAsync(30000)
    expect(limiter.tryAcquire('opaque-b', 'interactive')).toEqual({ kind: 'admitted' })
  })

  it('isolates a late cooldown after its window expires and another key fills capacity', () => {
    let now = 0
    const limiter = createInProcessLimiter({ maxCredentials: 1, now: () => now })
    const admit = (id: string) => limiter.tryAcquire(id, 'interactive')
    expect(admit('late')).toEqual({ kind: 'admitted' })
    now = 60_000
    expect(admit('current')).toEqual({ kind: 'admitted' })
    limiter.imposeCooldown('late', 86_400_000)
    limiter.imposeCooldown('late', 1000)
    expect(admit('current')).toEqual({ kind: 'admitted' })
    now = 120_000
    expect(admit('new')).toEqual({ kind: 'admitted' })
    expect(admit('late')).toEqual({ kind: 'deferred', delayMs: 86_340_000, source: 'upstream' })
    now = 86_460_000
    expect(admit('late')).toEqual({ kind: 'admitted' })
  })

  it('retains outstanding headers under pressure and releases capacity when fetch settles', async () => {
    const limiter = createInProcessLimiter({ maxCredentials: 1 })
    const reliability = createTmsReliability({ limiter })
    const request = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 121_000,
        new Response(null, { status: 429, headers: { 'Retry-After': '86400' } }))))
      .mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 60_500, empty())))
      .mockImplementation(async () => empty())
    const client = createTmsClient({ fetch: request, reliability })
    const lookup = (id: string) => client.lookupNdr({ apiKey: id, awb, timeoutMs: 100 })

    const first = lookup('synthetic-first')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await first).toEqual({ kind: 'timeout' })
    const second = lookup('synthetic-second')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await second).toEqual({ kind: 'timeout' })
    expect(await lookup('synthetic-third')).toMatchObject({ kind: 'rate_limit' })
    expect(request).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(500)
    expect(await lookup('synthetic-third')).toEqual(notFound)
    await vi.advanceTimersByTimeAsync(500)
    expect(await lookup('synthetic-first')).toEqual({ kind: 'rate_limit', retryAfterSeconds: 86400 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await lookup('synthetic-fourth')).toEqual(notFound)
    expect(await lookup('synthetic-first')).toEqual({ kind: 'rate_limit', retryAfterSeconds: 86340 })
    expect(request).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rounds fractional admission waits up to a whole timer millisecond', async () => {
    let now = 0
    const sleep = vi.fn(async (ms: number) => {
      now += Math.max(1, Math.floor(ms))
      return true
    })
    const reliability = createTmsReliability({ now: () => now, sleep })
    const request = vi.fn<typeof fetch>().mockImplementation(async () => empty())
    const client = createTmsClient({ fetch: request, reliability })
    await Promise.all(Array.from({ length: 30 }, () => client.lookupNdr({ apiKey, awb })))
    now = 59_499.3
    expect(await client.lookupNdr({ apiKey, awb })).toEqual(notFound)
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([501])
  })

  it('splits a long cooldown at the Node timer limit and checks admission again', async () => {
    let now = 0
    const sleep = vi.fn(async (ms: number) => {
      now += ms
      return true
    })
    const reliability = createTmsReliability({ now: () => now, sleep })
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2147484' } }))
      .mockResolvedValueOnce(empty())
    const client = createTmsClient({ fetch: request, reliability })
    expect(await client.lookupNdr({ apiKey, awb, deadlineMs: deadline(2_147_485_000) })).toEqual(notFound)
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2_147_483_647, 353])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('counts retry and failed attempts against the same quota', async () => {
    const { request, lookup } = fixture()
    await Promise.all(Array.from({ length: 28 }, () => lookup()))
    request.mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error('synthetic network failure'))
    const pending = lookup()
    await vi.advanceTimersByTimeAsync(300)
    expect(request).toHaveBeenCalledTimes(30)
    await vi.advanceTimersByTimeAsync(600)
    expect(await pending).toMatchObject({ kind: 'rate_limit' })
    expect(request).toHaveBeenCalledTimes(30)
  })

  it.each([500, 502, 503, 504])('recovers from HTTP %i after 300 ms', async status => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(found())
    const pending = lookup()
    await vi.advanceTimersByTimeAsync(299)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ kind: 'found', ndr: { awb } })
    expect(request).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('exhausts three attempts with exponential backoff', async () => {
    const { request, lookup } = fixture()
    request.mockImplementation(async () => new Response(null, { status: 503 }))
    const pending = lookup()
    await vi.advanceTimersByTimeAsync(300)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(599)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers after a network exception without exposing the exception', async () => {
    const { request, lookup } = fixture()
    request.mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_NETWORK'))
    const pending = lookup()
    await vi.advanceTimersByTimeAsync(300)
    expect(await pending).toEqual(notFound)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('uses injected jitter and retries a body stream transport failure', async () => {
    const reliability = createTmsReliability({ random: () => 0.9 })
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('synthetic stream failure')) },
      })))
      .mockResolvedValueOnce(empty())
    const client = createTmsClient({ fetch: request, reliability })
    const pending = client.lookupNdr({ apiKey, awb })
    await vi.advanceTimersByTimeAsync(419)
    expect(request).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(notFound)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each(['1', 'Tue, 22 Dec 2026 07:00:01 GMT'])('obeys Retry-After %s and shares cooldown across clients', async header => {
    const { request, lookup, reliability } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': header } }))
    const first = lookup()
    await vi.advanceTimersByTimeAsync(1)
    const otherClient = createTmsClient({ fetch: request, reliability })
    const second = otherClient.lookupNdr({ apiKey, awb })
    expect(await lookup({ apiKey: apiKey + '_OTHER' })).toEqual(notFound)
    await vi.advanceTimersByTimeAsync(998)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await Promise.all([first, second])).toEqual([notFound, notFound])
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('classifies the actual blocking interval when upstream and local restrictions overlap', () => {
    let now = 0
    const limiter = createInProcessLimiter({ now: () => now })
    for (let i = 0; i < 24; i++) expect(limiter.tryAcquire('opaque-a', 'background').kind).toBe('admitted')
    limiter.imposeCooldown('opaque-a', 20000)
    expect(limiter.tryAcquire('opaque-a', 'background')).toEqual({
      kind: 'deferred', delayMs: 60000, source: 'local',
    })
    expect(limiter.tryAcquire('opaque-a', 'interactive')).toEqual({
      kind: 'deferred', delayMs: 20000, source: 'upstream',
    })
    limiter.imposeCooldown('opaque-a', 70000)
    now = 60000
    expect(limiter.tryAcquire('opaque-a', 'background')).toEqual({
      kind: 'deferred', delayMs: 10000, source: 'upstream',
    })
    now = 70000
    expect(limiter.tryAcquire('opaque-a', 'background')).toEqual({ kind: 'admitted' })
  })

  it('preserves a verified upstream cooldown even when the elapsed cutoff reports timeout', async () => {
    let now = 0
    const reliability = createTmsReliability({ now: () => now })
    const request = vi.fn<typeof fetch>().mockImplementation(async () => {
      now = 50
      return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
    })
    expect(await reliability.read(request, apiKey, { awb }, { deadlineMs: deadline(50) })).toEqual({
      kind: 'timeout', rateLimitSource: 'upstream', retryAfterSeconds: 20,
    })
    expect(request).toHaveBeenCalledOnce()
  })

  it('honors a valid zero Retry-After without inventing a cooldown', async () => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
    expect(await lookup()).toEqual(notFound)
    expect(request).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors a late 429 after caller cancellation on the same credential', async () => {
    const { request, lookup } = fixture()
    const controller = new AbortController()
    const late = new Response('synthetic', { status: 429, headers: { 'Retry-After': '10' } })
    const cancel = vi.spyOn(late.body!, 'cancel')
    request.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 100, late)))
    const pending = lookup({ signal: controller.signal })
    controller.abort()
    expect(await pending).toEqual({ kind: 'cancelled' })
    await vi.advanceTimersByTimeAsync(100)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await lookup()).toEqual({ kind: 'rate_limit', retryAfterSeconds: 10 })
    expect(await lookup({ apiKey: apiKey + '_OTHER' })).toEqual(notFound)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('never shortens an excessive Retry-After and leaves cooldown for later calls', async () => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '86400' } }))
    expect(await lookup()).toEqual({ kind: 'rate_limit', retryAfterSeconds: 86400 })
    expect(await lookup()).toEqual({ kind: 'rate_limit', retryAfterSeconds: 86400 })
    expect(request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses shared fallback backoff for missing Retry-After', async () => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 429 }))
    const pending = lookup()
    await vi.advanceTimersByTimeAsync(1)
    const other = lookup({ deadlineMs: deadline(200) })
    expect(await other).toEqual({ kind: 'rate_limit', retryAfterSeconds: 1 })
    await vi.advanceTimersByTimeAsync(298)
    expect(request).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(notFound)
  })

  it('extends a shared cooldown when concurrent 429 responses disagree', async () => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '5' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }))
    await Promise.all([lookup({ deadlineMs: deadline(500) }), lookup({ deadlineMs: deadline(500) })])
    expect(await lookup()).toEqual({ kind: 'rate_limit', retryAfterSeconds: 5 })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('counts manual verification sample attempts within a shared application budget', async () => {
    const { request, lookup, reliability } = fixture()
    await Promise.all(Array.from({ length: 30 }, () => lookup()))
    expect(await verifyTms(apiKey, request, reliability)).toMatchObject({
      sample_status: 'rate_limit', lookup_status: 'not_attempted', retry_after_seconds: 60,
    })
    expect(request).toHaveBeenCalledTimes(30)
  })

  it.each([
    { deadlineMs: NaN }, { deadlineMs: Infinity }, { timeoutMs: NaN },
    { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 4001 },
  ])('rejects invalid direct read timing before admission', async options => {
    const limiter = createInProcessLimiter()
    const admission = vi.spyOn(limiter, 'tryAcquire')
    const reliability = createTmsReliability({ limiter })
    const request = vi.fn<typeof fetch>().mockResolvedValue(empty())
    const result = await reliability.read(request, apiKey, { awb }, { deadlineMs: deadline(500), ...options })
    expect(result).toEqual({ kind: 'invalid_input' })
    expect(admission).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    { status: 200, after: '0' }, { status: 401, after: '0' },
    { status: 429, after: '0' }, { status: 429, after: '10' },
  ])('applies the same elapsed cutoff to HTTP $status with Retry-After $after', async ({ status, after }) => {
    let now = 0
    const reliability = createTmsReliability({ now: () => now })
    const request = vi.fn<typeof fetch>().mockImplementation(async () => {
      // Advance elapsed time before the timer task can run.
      now = 50
      return status === 200 ? found() : new Response(null, { status, headers: { 'Retry-After': after } })
    })
    const client = createTmsClient({ fetch: request, reliability })
    expect(await client.lookupNdr({ apiKey, awb, deadlineMs: deadline(50) })).toEqual({ kind: 'timeout' })
    if (after === '10') {
      expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit', retryAfterSeconds: 10 })
    }
    expect(request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps an attempt below four seconds even with a longer operation deadline', async () => {
    const { request, lookup } = fixture()
    request.mockImplementationOnce(() => new Promise(() => {}))
    const pending = lookup({ timeoutMs: 100, deadlineMs: deadline(1000) })
    await vi.advanceTimersByTimeAsync(99)
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(await pending).toEqual(notFound)
    expect(request).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns without dispatch when the deadline is already expired', async () => {
    const { request, lookup } = fixture()
    expect(await lookup({ deadlineMs: deadline(0) })).toEqual({ kind: 'timeout' })
    expect(request).not.toHaveBeenCalled()
  })

  it('rechecks remaining time immediately after admission before dispatch', async () => {
    let now = 0
    const limiter = createInProcessLimiter({ now: () => now })
    const reserve = limiter.tryAcquire
    vi.spyOn(limiter, 'tryAcquire').mockImplementation((id, priority) => {
      const result = reserve(id, priority)
      now += 50
      return result
    })
    const reliability = createTmsReliability({ now: () => now, limiter })
    const request = vi.fn<typeof fetch>().mockImplementation(async () => empty())
    const client = createTmsClient({ fetch: request, reliability })
    expect(await client.lookupNdr({ apiKey, awb, deadlineMs: deadline(50) })).toEqual({ kind: 'timeout' })
    expect(request).not.toHaveBeenCalled()
    const id = vi.mocked(limiter.tryAcquire).mock.calls[0]![0]
    for (let i = 0; i < 29; i++) expect(reserve(id, 'interactive').kind).toBe('admitted')
    expect(reserve(id, 'interactive').kind).toBe('deferred')
  })

  it('does not schedule a backoff that reaches the deadline', async () => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect(await lookup({ deadlineMs: deadline(300) })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['queue', 'backoff'])('rechecks the same deadline after a delayed %s wakeup', async stage => {
    let now = 0
    const sleep = vi.fn(async (ms: number) => {
      now += ms + 1000
      return true
    })
    const reliability = createTmsReliability({ now: () => now, sleep, random: () => 0.5 })
    const request = vi.fn<typeof fetch>().mockImplementation(async () => empty())
    const client = createTmsClient({ fetch: request, reliability })
    if (stage === 'queue') {
      await Promise.all(Array.from({ length: 30 }, () => client.lookupNdr({ apiKey, awb })))
      now = 59000
    } else {
      request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    }
    const initialCalls = request.mock.calls.length
    const result = await client.lookupNdr({ apiKey, awb, deadlineMs: deadline(stage === 'queue' ? 1500 : 500) })
    expect(result).toEqual({ kind: 'timeout' })
    expect(request).toHaveBeenCalledTimes(initialCalls + (stage === 'queue' ? 0 : 1))
    expect(sleep).toHaveBeenCalledOnce()
  })

  it.each(['fetch', 'body'])('caps individual %s attempts at four seconds within one total deadline', async stage => {
    const { request, lookup } = fixture()
    const cancel = vi.fn()
    request.mockImplementationOnce(() => stage === 'fetch'
      ? new Promise(() => {})
      : Promise.resolve(new Response(new ReadableStream({ cancel }))))
    // The next attempt stalls too. Its timeout is shortened by the total deadline.
    request.mockImplementationOnce(() => new Promise(() => {}))
    const pending = lookup({ deadlineMs: deadline(4500) })
    await vi.advanceTimersByTimeAsync(3999)
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    if (stage === 'body') expect(cancel).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(300)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(199)
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ kind: 'timeout' })
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['before', 'queue', 'backoff', 'fetch', 'body'])('cancels during %s without leaving operation timers', async stage => {
    const { request, lookup } = fixture()
    const controller = new AbortController()
    const cancelBody = vi.fn()
    if (stage === 'before') controller.abort()
    if (stage === 'queue') await Promise.all(Array.from({ length: 30 }, () => lookup()))
    if (stage === 'backoff') request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    if (stage === 'fetch') request.mockImplementationOnce(() => new Promise(() => {}))
    if (stage === 'body') request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancelBody })))
    const previous = request.mock.calls.length
    const pending = lookup({ signal: controller.signal, deadlineMs: deadline(61000) })
    await vi.advanceTimersByTimeAsync(1)
    controller.abort(new Error('SYNTHETIC_PRIVATE_ABORT'))
    expect(await pending).toEqual({ kind: 'cancelled' })
    expect(request).toHaveBeenCalledTimes(previous + (stage === 'before' || stage === 'queue' ? 0 : 1))
    if (stage === 'fetch' || stage === 'body') expect(request.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
    if (stage === 'body') expect(cancelBody).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a late response body after caller cancellation', async () => {
    const { request, lookup } = fixture()
    const controller = new AbortController()
    const response = empty()
    const cancel = vi.spyOn(response.body!, 'cancel')
    request.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 200, response)))
    const pending = lookup({ signal: controller.signal })
    controller.abort()
    expect(await pending).toEqual({ kind: 'cancelled' })
    await vi.advanceTimersByTimeAsync(200)
    expect(cancel).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([400, 401, 403, 404, 422, 501, 505, 302])('does not retry terminal HTTP %i', async status => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(new Response(null, { status }))
    const result = await lookup()
    expect(result.kind).toBe(status === 401 || status === 403 ? 'authentication' :
      status >= 500 || status === 302 ? 'unavailable' : 'request_rejected')
    expect(request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['malformed_response', { data: 'invalid', next_page: null }],
    ['awb_mismatch', { data: [{
      awb: '00012346', ndr_id: 'synthetic', brand: 'synthetic', status: 'open',
      reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-21T09:30:00+05:30',
    }], next_page: null }],
  ])('does not retry a %s result', async (kind, body) => {
    const { request, lookup } = fixture()
    request.mockResolvedValueOnce(Response.json(body))
    expect(await lookup()).toEqual({ kind })
    expect(request).toHaveBeenCalledOnce()
  })

  it('uses only opaque limiter identifiers and safe failure output during retries', async () => {
    const pii = 'SYNTHETIC_PRIVATE_CUSTOMER'
    const limiter = createInProcessLimiter()
    const admission = vi.spyOn(limiter, 'tryAcquire')
    const cooldown = vi.spyOn(limiter, 'imposeCooldown')
    const logs = ['log', 'warn', 'error'] as const
    const spies = logs.map(method => vi.spyOn(console, method).mockImplementation(() => {}))
    try {
      const reliability = createTmsReliability({ limiter, random: () => 0.5 })
      const request = vi.fn<typeof fetch>()
        .mockRejectedValueOnce(new Error(apiKey + awb + pii))
        .mockResolvedValueOnce(new Response(pii, { status: 429 }))
        .mockResolvedValueOnce(new Response(pii, { status: 403 }))
      const client = createTmsClient({ fetch: request, reliability })
      const pending = client.lookupNdr({ apiKey, awb })
      await vi.advanceTimersByTimeAsync(900)
      const result = await pending
      expect(result).toEqual({ kind: 'authentication' })
      const identifiers = admission.mock.calls.map(([id]) => id)
      expect(new Set(identifiers).size).toBe(1)
      expect(identifiers[0]).toMatch(/^[0-9a-f]{64}$/)
      expect(cooldown.mock.calls[0]?.[0]).toBe(identifiers[0])
      expect(JSON.stringify([result, identifiers, cooldown.mock.calls])).not.toMatch(/SYNTHETIC_|00012345/)
      for (const [url, init] of request.mock.calls) {
        expect(new URL(String(url)).origin).toBe('https://d2fx6o52qv8n2b.cloudfront.net')
        expect(String(url)).not.toContain(apiKey)
        expect(init?.redirect).toBe('error')
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
