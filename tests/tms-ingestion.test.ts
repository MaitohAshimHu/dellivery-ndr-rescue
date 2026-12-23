import { randomBytes } from 'node:crypto'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { counters, scanOpenNdrs } from '../server/tms/ingestion.ts'
import { createTmsReliability, sharedTmsReliability } from '../server/tms/reliability.ts'
import { createTmsClient } from '../server/tms/client.ts'
import * as db from '../server/db.ts'
import { startPolling, syncDemo } from '../server/tms/poll.ts'
import { runSync } from '../scripts/tms-sync.ts'
import type { Summary, SyncOptions } from '../server/tms/ingestion.ts'

const record = {
  ndr_id: 'event', awb: '001', status: 'open', attempted_at: '2026-12-21T01:00:00Z',
  brand: 'synthetic', reason_code: 'reason', customer: { name: 'PRIVATE', preferred_language: 'hi' },
}
const apiKey = 'SYNTHETIC'
function page(number: number, next: number | null) {
  return Response.json({ page: number, next_page: next, total: 100 - number, data: [record] })
}

function fixture() {
  const query = vi.fn(async () => ({ rows: [{ acquired: true }] }))
  const client = { query, on: vi.fn(), removeListener: vi.fn(), release: vi.fn() }
  const pool = { connect: async () => client } as unknown as Pool
  const request = vi.fn<typeof fetch>()
  const reliability = createTmsReliability({ random: () => 0.5 })
  const run = (maxPages = 5) => scanOpenNdrs(pool, {
    apiKey, tenant: 'demo', maxPages, dryRun: true, fetch: request, reliability,
  })
  return { run, request, query, reliability, pool }
}

beforeEach(() => {
  vi.stubEnv('IDENTITY_HMAC_KEY', randomBytes(32).toString('base64'))
  vi.stubEnv('DATA_ENCRYPTION_KEY', randomBytes(32).toString('base64'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('follows changing totals through null and projects only counters during dry run', async () => {
  const { run, request, query } = fixture()
  request.mockResolvedValueOnce(page(1, 2)).mockResolvedValueOnce(page(2, null))
  const result = await run()
  expect(result).toEqual({ ...counters(), pages_read: 2, records_seen: 2, status: 'complete', duration_ms: expect.any(Number) })
  expect(query).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledTimes(2)
  request.mock.calls.forEach(([url, init], index) => {
    expect(String(url)).toBe('https://d2fx6o52qv8n2b.cloudfront.net/v1/ndr?status=open&page=' + (index + 1) + '&per_page=50')
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + apiKey } })
    expect(init?.body).toBeUndefined()
  })
})

it.each([page(2, 2), page(2, 1), page(1, 3), page(2, -1), page(2, 1001),
  Response.json({ page: 2, next_page: null, data: [{ ...record, status: 'closed' }] }),
  Response.json({ page: 2, next_page: null, data: Array(51).fill(record) }),
  Response.json({ page: 2, data: [record] }),
])('stops at a repeated, cyclic or invalid page', async invalid => {
  const { run, request } = fixture()
  request.mockResolvedValueOnce(page(1, 2)).mockResolvedValueOnce(invalid)
  expect(await run()).toMatchObject({ status: 'invalid_page', pages_read: 2, stage: 'fetch', error: 'malformed_response' })
  expect(request).toHaveBeenCalledTimes(2)
})

it('recovers from 500 and honors 429 before requesting the same page', async () => {
  vi.useFakeTimers()
  const { run, request } = fixture()
  request.mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }))
    .mockResolvedValueOnce(page(1, null))
  const pending = run()
  await vi.advanceTimersByTimeAsync(1299)
  expect(request).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toMatchObject({ status: 'complete', pages_read: 1 })
  expect(new Set(request.mock.calls.map(([url]) => String(url))).size).toBe(1)
})

it('leaves interactive capacity after 24 background pages', async () => {
  vi.useFakeTimers()
  const { run, request, reliability } = fixture()
  for (let number = 1; number <= 24; number++) request.mockResolvedValueOnce(page(number, number + 1))
  expect(await run(30)).toMatchObject({ status: 'rate_limit', pages_read: 24, rate_limit_source: 'local', retry_after_seconds: 60, resumable: false })
  request.mockImplementation(async () => Response.json({ data: [], next_page: null }))
  const client = createTmsClient({ fetch: request, reliability })
  for (let i = 0; i < 6; i++) expect(await client.lookupNdr({ apiKey, awb: '001' })).toEqual({ kind: 'not_found' })
  expect(request).toHaveBeenCalledTimes(30)
})

it('requires explicit enablement, waits a full interval and skips overlapping ticks', async () => {
  vi.useFakeTimers()
  vi.stubEnv('TMS_POLL_ENABLED', 'false')
  const run = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 1500))
    return counters()
  })
  expect(startPolling(run)).toBeUndefined()
  vi.stubEnv('TMS_POLL_ENABLED', 'true')
  vi.stubEnv('TMS_POLL_INTERVAL_MS', '1000')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const timer = startPolling(run)
  await vi.advanceTimersByTimeAsync(999)
  expect(run).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1500)
  expect(run).toHaveBeenCalledExactlyOnceWith({ maxPages: 10 })
  clearInterval(timer)
  await vi.advanceTimersByTimeAsync(1)
})

it('identifies missing demo identity before opening a database or issuing a request', async () => {
  vi.stubEnv('TMS_API_KEY', apiKey)
  vi.stubEnv('DATABASE_URL', 'SYNTHETIC_PRIVATE')
  vi.stubEnv('TMS_DEMO_TENANT_ID', undefined)
  const create = vi.spyOn(db, 'createPool').mockImplementation(() => { throw Error() })
  for (const dryRun of [true, false]) {
    const result = await syncDemo({ maxPages: 2, dryRun })
    expect(result).toEqual({ ...counters(), stage: 'configuration', error: 'missing_configuration',
      variables: ['TMS_DEMO_TENANT_ID'] })
  }
  expect(create).not.toHaveBeenCalled()
})

it('runs manual sync with polling disabled and synthetic demo configuration', async () => {
  vi.stubEnv('TMS_POLL_ENABLED', 'false')
  vi.stubEnv('TMS_API_KEY', 'SYNTHETIC_MANUAL')
  vi.stubEnv('TMS_DEMO_TENANT_ID', 'synthetic-demo')
  vi.stubEnv('DATABASE_URL', 'synthetic')
  const { pool, request } = fixture()
  vi.spyOn(db, 'createPool').mockReturnValue(Object.assign(pool, { end: vi.fn() }))
  request.mockResolvedValueOnce(page(1, null))
  vi.spyOn(sharedTmsReliability, 'read').mockImplementation(createTmsReliability().read)
  vi.stubGlobal('fetch', request)
  try {
    expect(await syncDemo({ maxPages: 2, dryRun: true })).toMatchObject({ status: 'complete', pages_read: 1 })
    expect(request).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([401, 403, 400])('sanitizes upstream HTTP %i failures', async status => {
  const { run, request } = fixture()
  request.mockResolvedValueOnce(new Response('SYNTHETIC_PRIVATE', { status }))
  const result = await run()
  expect(result).toMatchObject({ stage: 'fetch', error: status === 400 ? 'upstream_failure' : 'authentication' })
  expect(JSON.stringify(result)).not.toContain('SYNTHETIC')
})

it('reports an upstream timeout safely', async () => {
  vi.useFakeTimers()
  const { run, request } = fixture()
  request.mockImplementation(() => new Promise(() => {}))
  const pending = run()
  await vi.advanceTimersByTimeAsync(12000)
  expect(await pending).toMatchObject({ stage: 'fetch', error: 'upstream_timeout' })
})

it('distinguishes a missing migration from a database connection failure', async () => {
  const { pool, query, request } = fixture()
  const options = { apiKey, tenant: 'demo', maxPages: 2, fetch: request }
  query.mockResolvedValueOnce({ rows: [{ acquired: true }] })
    .mockRejectedValueOnce(Object.assign(Error('SYNTHETIC_PRIVATE'), { code: '42P01' }))
  const result = await scanOpenNdrs(pool, options)
  expect(result).toMatchObject({ stage: 'checkpoint', error: 'migration_required' })
  expect(JSON.stringify(result)).not.toContain('SYNTHETIC')
  const offline = { connect: async () => { throw Error('SYNTHETIC_PRIVATE') } } as unknown as Pool
  const failed = await scanOpenNdrs(offline, options)
  expect(failed).toMatchObject({ stage: 'connect', error: 'database_unavailable' })
  expect(JSON.stringify(failed)).not.toContain('SYNTHETIC')
  expect(request).not.toHaveBeenCalled()
})

function openListPage() {
  const data = Array.from({ length: 50 }, (_, index) => ({
    ndr_id: 'synthetic-' + index, awb: '000' + index, brand: 'synthetic',
    reason_code: 'reason', attempted_at: '2026-12-21T09:30:00+05:30',
    customer: { preferred_language: null },
    address: { line1: 'PRIVATE', city: 'PRIVATE', pincode: 'PRIVATE' },
    payment_mode: 'COD', cod_amount: 100,
  }))
  return { page: 1, per_page: 50, total: 51, next_page: 2, data }
}

it('accepts 50 status-free open records and persists only the projected fields', async () => {
  const { request, pool, reliability, query } = fixture()
  request.mockResolvedValueOnce(Response.json(openListPage()))
  const result = await scanOpenNdrs(pool, { apiKey, tenant: 'demo', maxPages: 1, fetch: request, reliability })
  expect(result).toMatchObject({ status: 'limited', pages_read: 1, records_seen: 50, rejected: 0 })
  expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ndr_events'),
    ['demo', 'synthetic-0', '0000', 'reason', '2026-12-21T09:30:00+05:30', 'synthetic', 'open', null])
  expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ndr_poll_progress'), ['demo', 2, true])
  expect(JSON.stringify(query.mock.calls)).not.toContain('PRIVATE')
})

it('withholds a whole page on one malformed record and aggregates only safe paths and codes', async () => {
  const { request, pool, reliability, query } = fixture()
  const body = openListPage()
  body.data[12]!.attempted_at = 'PRIVATE'
  request.mockResolvedValueOnce(Response.json(body))
  const result = await scanOpenNdrs(pool, { apiKey, tenant: 'demo', maxPages: 1, fetch: request, reliability })
  expect(result).toMatchObject({ status: 'invalid_page', rejected: 50, records_seen: 50, inserted: 0 })
  expect(result.validation).toEqual([
    { path: 'data[].attempted_at', code: 'invalid_format', count: 1 },
    { path: 'data[].attempted_at', code: 'custom', count: 1 },
  ])
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|synthetic-|SYNTHETIC/)
  expect(query).toHaveBeenCalledTimes(2) // Lock and checkpoint read only.
})

it('keeps explicit invalid statuses and malformed language types out of ingestion', async () => {
  const { request, run } = fixture()
  const body = openListPage()
  Object.assign(body.data[0]!, { status: null })
  Object.assign(body.data[1]!, { status: null })
  Object.assign(body.data[2]!, { customer: { preferred_language: 123 } })
  request.mockResolvedValueOnce(Response.json(body))
  expect((await run()).validation).toEqual([
    { path: 'data[].status', code: 'invalid_type', count: 2 },
    { path: 'data[].customer.preferred_language', code: 'invalid_type', count: 1 },
  ])
})

it('reports continuation errors without returning page values', async () => {
  const { request, run } = fixture()
  request.mockResolvedValueOnce(page(1, 1))
  expect((await run()).validation).toEqual([{ path: 'next_page', code: 'custom', count: 1 }])
})

it('retains a provider cooldown beyond the page deadline and reports a durable resume', async () => {
  const { pool, request } = fixture()
  let now = 0
  const clocked = createTmsReliability({ now: () => now })
  request.mockResolvedValueOnce(page(1, 2)).mockResolvedValueOnce(new Response('SYNTHETIC_PRIVATE', {
    status: 429, headers: { 'Retry-After': '20' },
  }))
  // Start from a fresh durable checkpoint.
  const options = { apiKey, tenant: 'demo', maxPages: 2, fetch: request, reliability: clocked }
  const result = await scanOpenNdrs(pool, options)
  expect(result).toMatchObject({ status: 'rate_limit', pages_read: 1, rate_limit_source: 'upstream',
    retry_after_seconds: 20, resumable: true })
  expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC|demo|001/)
  now += 1000
  expect(await scanOpenNdrs(pool, { ...options, dryRun: true })).toMatchObject({
    status: 'rate_limit', rate_limit_source: 'upstream', retry_after_seconds: 19, resumable: false,
  })
  expect(request).toHaveBeenCalledTimes(2)
})


function pacedFixture() {
  let checkpoint = 1
  let locked = false
  let inTransaction = false
  const events = new Set<string>()
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith('SELECT pg_try_advisory_lock')) {
      expect(locked).toBe(false)
      locked = true
      return { rows: [{ acquired: true }] }
    }
    expect(locked).toBe(true)
    if (sql.startsWith('SELECT next_page')) {
      return { rows: [{ next_page: checkpoint }] }
    }
    if (sql === 'BEGIN') {
      expect(inTransaction).toBe(false)
      inTransaction = true
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      expect(inTransaction).toBe(true)
      inTransaction = false
    } else if (sql.startsWith('INSERT INTO ndr_events')) {
      expect(inTransaction).toBe(true)
      const id = String(values[1])
      const exists = events.has(id)
      events.add(id)
      return { rowCount: exists ? 0 : 1, rows: [] }
    } else if (sql.startsWith('INSERT INTO ndr_poll_progress')) {
      expect(inTransaction).toBe(true)
      checkpoint = Number(values[1])
    }
    return { rows: [] }
  })
  const release = vi.fn(() => {
    expect(inTransaction).toBe(false)
    locked = false
  })
  const connect = vi.fn(async () => ({ query, on: vi.fn(), removeListener: vi.fn(), release }))
  const pool = { connect } as unknown as Pool
  const request = vi.fn<typeof fetch>().mockImplementation(async url => {
    expect(locked).toBe(true)
    expect(inTransaction).toBe(false)
    const current = Number(new URL(String(url)).searchParams.get('page'))
    return Response.json({
      page: current, next_page: current === 50 ? null : current + 1,
      data: [{ ...record, ndr_id: 'synthetic-event-' + current }],
    })
  })
  const reliability = createTmsReliability({ random: () => 0.5 })
  const run = (options: Partial<SyncOptions> = {}) => scanOpenNdrs(pool, { apiKey, tenant: 'demo', maxPages: 50, fetch: request, reliability, ...options })
  return {
    run, request, release, connect, query, reliability, pool, events,
    checkpoint: () => checkpoint,
    setCheckpoint: (value: number) => { checkpoint = value },
    locked: () => locked,
  }
}

function requestedPages(request: ReturnType<typeof vi.fn<typeof fetch>>) {
  return request.mock.calls.map(([url]) => Number(new URL(String(url)).searchParams.get('page')))
}

it('paces a full persistent scan across multiple windows without retaining the scan lock', async () => {
  vi.useFakeTimers()
  const { run, request, release, locked, checkpoint, events } = pacedFixture()
  const pending = run({ wait: true })
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledTimes(24)
  expect(checkpoint()).toBe(25)
  expect(release).toHaveBeenCalledTimes(1)
  expect(locked()).toBe(false)
  await vi.advanceTimersByTimeAsync(59999)
  expect(request).toHaveBeenCalledTimes(24)
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledTimes(48)
  expect(checkpoint()).toBe(49)
  expect(locked()).toBe(false)
  await vi.advanceTimersByTimeAsync(60000)
  expect(await pending).toMatchObject({ status: 'complete', pages_read: 50, inserted: 50, existing: 0, rejected: 0 })
  expect(requestedPages(request)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
  expect(events.size).toBe(50)
  expect(checkpoint()).toBe(1)
  expect(release).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['persistent', 'dryRun', 'replay'] as const)('preserves the %s cursor and invocation-wide page bound while pacing', async mode => {
  vi.useFakeTimers()
  const { run, request, checkpoint, setCheckpoint, events, release } = pacedFixture()
  setCheckpoint(mode === 'persistent' ? 1 : 7)
  const pending = run({ wait: true, dryRun: mode === 'dryRun', replay: mode === 'replay', maxPages: 25 })
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledTimes(24)
  expect(checkpoint()).toBe(mode === 'persistent' ? 25 : 7)
  expect(release).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60000)
  expect(await pending).toMatchObject({ pages_read: 25, status: 'limited',
    inserted: mode === 'dryRun' ? 0 : 25 })
  expect(requestedPages(request)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  expect(events.size).toBe(mode === 'dryRun' ? 0 : 25)
  expect(checkpoint()).toBe(mode === 'persistent' ? 26 : 7)
  expect(release).toHaveBeenCalledTimes(2)
})

it('honors an upstream cooldown outside the lock and reloads the durable checkpoint', async () => {
  vi.useFakeTimers()
  const { run, request, release, locked, checkpoint } = pacedFixture()
  request.mockImplementationOnce(async () => page(1, 2))
    .mockResolvedValueOnce(new Response('PRIVATE', { status: 429, headers: { 'Retry-After': '20' } }))
    .mockImplementationOnce(async () => page(2, null))
  const pending = run({ wait: true, maxPages: 2 })
  await vi.advanceTimersByTimeAsync(0)
  expect(checkpoint()).toBe(2)
  expect(release).toHaveBeenCalledTimes(1)
  expect(locked()).toBe(false)
  await vi.advanceTimersByTimeAsync(19999)
  expect(request).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  const result = await pending
  expect(result).toMatchObject({ status: 'complete', pages_read: 2, inserted: 1, existing: 1 })
  expect(result).not.toHaveProperty('retry_after_seconds')
  expect(requestedPages(request)).toEqual([1, 2, 2])
  expect(checkpoint()).toBe(1)
  expect(release).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([1, 3])('observes checkpoint %i advanced by another worker during the wait', async persistedPage => {
  vi.useFakeTimers()
  const { run, request, setCheckpoint, release } = pacedFixture()
  request.mockImplementationOnce(async () => page(1, 2))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '20' } }))
    .mockImplementationOnce(async () => page(3, null))
  const pending = run({ wait: true, maxPages: 2 })
  await vi.advanceTimersByTimeAsync(0)
  expect(release).toHaveBeenCalledTimes(1)
  setCheckpoint(persistedPage)
  await vi.advanceTimersByTimeAsync(20000)
  expect(await pending).toMatchObject({ status: 'complete', pages_read: persistedPage === 1 ? 1 : 2 })
  expect(requestedPages(request)).toEqual(persistedPage === 1 ? [1, 2] : [1, 2, 3])
})

it('stops safely when the wait would exceed the invocation budget', async () => {
  vi.useFakeTimers()
  const { run, request, checkpoint, release, locked } = pacedFixture()
  request.mockImplementationOnce(async () => page(1, 2))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '40' } }))
  expect(await run({ wait: true, waitBudgetMs: 30000 })).toMatchObject({
    status: 'rate_limit', pages_read: 1, stage: 'wait', error: 'wait_budget_exhausted',
    retry_after_seconds: 40, rate_limit_source: 'upstream', resumable: true,
  })
  expect(checkpoint()).toBe(2)
  expect(release).toHaveBeenCalledTimes(1)
  expect(locked()).toBe(false)
  expect(request).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('shortens the final page deadline to the remaining paced budget', async () => {
  vi.useFakeTimers()
  const { run, request, release } = pacedFixture()
  request.mockImplementationOnce(() => new Promise(() => {}))
  const pending = run({ wait: true, waitBudgetMs: 250 })
  await vi.advanceTimersByTimeAsync(249)
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toMatchObject({ status: 'failed', error: 'wait_budget_exhausted', resumable: true })
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(release).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['wait', 'fetch'])('cancels during %s, preserving the committed cursor and releasing resources', async stage => {
  vi.useFakeTimers()
  const { run, request, checkpoint, release, locked } = pacedFixture()
  const controller = new AbortController()
  request.mockImplementationOnce(async () => page(1, 2))
  if (stage === 'wait') {
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
  } else {
    request.mockImplementationOnce(() => new Promise(() => {}))
  }
  const pending = run({ wait: true, signal: controller.signal })
  await vi.advanceTimersByTimeAsync(0)
  controller.abort(new Error('PRIVATE_CANCEL'))
  expect(await pending).toMatchObject({ status: 'failed', stage, error: 'cancelled', resumable: true, pages_read: 1 })
  expect(checkpoint()).toBe(2)
  expect(locked()).toBe(false)
  expect(release).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(2)
  if (stage === 'fetch') expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps default CLI execution bounded and makes wait explicitly opt-in', async () => {
  const run = vi.fn(async () => ({ ...counters(), status: 'limited' as const }))
  await runSync(['--dry-run', '--max-pages=2'], undefined, run)
  expect(run).toHaveBeenLastCalledWith({
    maxPages: 2, dryRun: true, replay: false, wait: false, signal: undefined,
  })
  await runSync(['--wait', '--replay'], undefined, run)
  expect(run).toHaveBeenLastCalledWith({
    maxPages: 1000, dryRun: false, replay: true, wait: true, signal: undefined,
  })
  for (const args of [['--wait', '--wait'], ['--max-pages=1001'], ['--dry-run', '--replay']]) {
    expect(await runSync(args, undefined, run)).toMatchObject({ error: 'invalid_arguments' })
  }
  expect(run).toHaveBeenCalledTimes(2)
})

it('reports an unknown source and omits an invalid delay instead of inventing one', async () => {
  const { pool, request } = pacedFixture()
  const result = await scanOpenNdrs(pool, {
    apiKey, tenant: 'demo', maxPages: 2, wait: true, fetch: request,
    reliability: { read: async () => ({ kind: 'rate_limit', retryAfterSeconds: NaN }) },
  })
  expect(result).toMatchObject({ status: 'rate_limit', rate_limit_source: 'unknown', resumable: true })
  expect(result).not.toHaveProperty('retry_after_seconds')
  expect(request).not.toHaveBeenCalled()
})

it('uses the enforced fallback cooldown for a paced 429 without valid Retry-After', async () => {
  vi.useFakeTimers()
  const { run, request, release } = pacedFixture()
  request.mockResolvedValueOnce(new Response('PRIVATE', {
    status: 429, headers: { 'Retry-After': 'PRIVATE_HEADER' },
  })).mockImplementationOnce(async () => page(1, null))
  const pending = run({ wait: true })
  await vi.advanceTimersByTimeAsync(999)
  expect(request).toHaveBeenCalledTimes(1)
  expect(release).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toMatchObject({ status: 'complete', pages_read: 1 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps a zero Retry-After paced without busy waiting', async () => {
  vi.useFakeTimers()
  const { run, request } = pacedFixture()
  request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
    .mockImplementationOnce(async () => page(1, null))
  const pending = run({ wait: true })
  await vi.advanceTimersByTimeAsync(999)
  expect(request).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toMatchObject({ status: 'complete' })
})

it('skips poller ticks until the reported cooldown has elapsed', async () => {
  vi.useFakeTimers()
  vi.stubEnv('TMS_POLL_ENABLED', 'true')
  vi.stubEnv('TMS_POLL_INTERVAL_MS', '1000')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const run = vi.fn(async (): Promise<Summary> => ({ ...counters(), status: 'rate_limit',
    rate_limit_source: 'upstream', retry_after_seconds: 20, resumable: true }))
  const timer = startPolling(run)
  await vi.advanceTimersByTimeAsync(1000)
  expect(run).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(19999)
  expect(run).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
  clearInterval(timer)
})


it('keeps the upstream classification but omits an unavailable header interval in bounded mode', async () => {
  vi.useFakeTimers()
  const { run, request } = fixture()
  request.mockImplementation(async () => new Response('PRIVATE_BODY', {
    status: 429, headers: { 'Retry-After': 'PRIVATE_HEADER' },
  }))
  const pending = run()
  await vi.advanceTimersByTimeAsync(900)
  const result = await pending
  expect(result).toMatchObject({ status: 'rate_limit', rate_limit_source: 'upstream', resumable: false })
  expect(result).not.toHaveProperty('retry_after_seconds')
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
  expect(request).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects a redirected 429 without claiming a provider cooldown', async () => {
  const { run, request } = fixture()
  const response = new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
  vi.spyOn(response, 'redirected', 'get').mockReturnValue(true)
  request.mockResolvedValueOnce(response)
  const result = await run()
  expect(result).toMatchObject({ status: 'failed', error: 'upstream_failure' })
  expect(result).not.toHaveProperty('rate_limit_source')
  expect(result).not.toHaveProperty('retry_after_seconds')
  expect(request).toHaveBeenCalledOnce()
})

it('exits without setting an oversized timer when a validated cooldown exceeds the full wait budget', async () => {
  vi.useFakeTimers()
  const { run, request, locked } = pacedFixture()
  request.mockResolvedValueOnce(new Response(null, {
    status: 429, headers: { 'Retry-After': String(Number.MAX_SAFE_INTEGER) },
  }))
  expect(await run({ wait: true })).toMatchObject({
    status: 'rate_limit', retry_after_seconds: Number.MAX_SAFE_INTEGER,
    error: 'wait_budget_exhausted', resumable: true,
  })
  expect(request).toHaveBeenCalledOnce()
  expect(locked()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not require unrelated reminder settings for a read-only sync', async () => {
  vi.stubEnv('REMINDER_DELAY_MS', 'invalid')
  vi.stubEnv('HANDOFF_DELAY_MS', 'invalid')
  vi.stubEnv('TMS_API_KEY', apiKey)
  vi.stubEnv('TMS_DEMO_TENANT_ID', 'synthetic')
  vi.stubEnv('DATABASE_URL', 'synthetic')
  const { pool } = fixture()
  vi.spyOn(db, 'createPool').mockReturnValue(Object.assign(pool, { end: vi.fn() }))
  vi.spyOn(sharedTmsReliability, 'read').mockResolvedValue({
    kind: 'ok',
    body: { page: 1, next_page: null, data: [] },
  })
  expect(await syncDemo({ dryRun: true, maxPages: 1 })).toMatchObject({ status: 'complete' })
})

it('rejects untrimmed tenant labels before checkout', async () => {
  const { pool, request, query, reliability } = fixture()
  const result = await scanOpenNdrs(pool, { apiKey, tenant: ' demo ', maxPages: 1, fetch: request, reliability })
  expect(result.error).toBe('invalid_configuration')
  expect(query).not.toHaveBeenCalled()
})

it('reports only the invalid setting and distinguishes missing database configuration', async () => {
  vi.stubEnv('DATABASE_URL', undefined)
  vi.stubEnv('TMS_API_KEY', apiKey)
  vi.stubEnv('TMS_DEMO_TENANT_ID', 'synthetic')
  expect(await sharedTmsReliability.read(vi.fn(), apiKey, {})).toMatchObject({
    kind: 'missing_configuration',
    variables: ['DATABASE_URL'],
  })
  vi.stubEnv('DATABASE_URL', 'synthetic')
  vi.stubEnv('DATA_ENCRYPTION_KEY', 'PRIVATE_INVALID')
  const result = await syncDemo({ maxPages: 1 })
  expect(result).toMatchObject({ error: 'invalid_configuration', variables: ['DATA_ENCRYPTION_KEY'] })
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})
