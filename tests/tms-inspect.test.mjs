import { expect, it, vi } from 'vitest'
import { inspectTms as inspect } from '../scripts/tms-inspect.mjs'
import { probeTms as probe } from '../scripts/tms-probe.mjs'
import { createTmsReliability } from '../server/tms/reliability.ts'

const inspectTms = (key, request, report) => inspect(key, request, report, createTmsReliability())
const probeTms = (key, request, report) => probe(key, request, report, createTmsReliability())

const key = 'SYNTHETIC_KEY'
const awb = 'SYNTHETIC_AWB'
const json = body => Response.json(body)
function record(identifier = awb) {
  return {
    awb: identifier, ndr_id: 'SYNTHETIC_ID', brand: 'brand', status: 'open',
    reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-21T09:30:00+05:30',
  }
}

it('performs two bounded GETs and reports only allowlisted schema and an exact match', async () => {
  const sample = {
    data: [{
      awb, ndr_id: 'SYNTHETIC_ID',
      customer: { name: 'SYNTHETIC_NAME', phone: 'SYNTHETIC_PHONE', address: null },
      SYNTHETIC_DYNAMIC_KEY: { name: 'SYNTHETIC_VALUE' },
    }],
    next_page: null, page: 1, total: 2,
  }
  const request = vi.fn()
    .mockResolvedValueOnce(json(sample))
    .mockResolvedValueOnce(json({ data: [record()], next_page: null }))
  const reports = []
  expect(await inspectTms(key, request, report => reports.push(report))).toBe(0)

  expect(request).toHaveBeenCalledTimes(2)
  const [open, filtered] = request.mock.calls
  expect(open[0].searchParams.toString()).toBe('status=open&per_page=1')
  expect(filtered[0].searchParams.toString()).toBe('awb=SYNTHETIC_AWB')
  for (const [url, options] of request.mock.calls) {
    expect(url.origin).toBe('https://d2fx6o52qv8n2b.cloudfront.net')
    expect(url.pathname).toBe('/v1/ndr')
    expect(options).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${key}` } })
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(options.body).toBeUndefined()
  }
  expect(reports).toEqual([
    { http_status: 200 },
    { schema: { type: 'object', fields: {
      data: { type: 'array', items: [{ type: 'object', fields: {
        awb: 'string', ndr_id: 'string', customer: { type: 'object', fields: {
          name: 'string', phone: 'string', address: 'null',
        } },
      } }] },
      next_page: 'null', page: 'number', total: 'number',
    } } },
    { http_status: 200 },
    { schema: { type: 'object', fields: { data: { type: 'array', items: [
      { type: 'object', fields: {
        awb: 'string', ndr_id: 'string', brand: 'string', status: 'string', reason_code: 'string', attempted_at: 'string',
      } },
    ] }, next_page: 'null' } } },
    { contains_awb: true, matching_awb: true },
  ])
  expect(JSON.stringify(reports)).not.toContain('SYNTHETIC_')
})

it('reports a mismatch when the filtered response contains a different AWB', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ awb }] }))
    .mockResolvedValueOnce(json({ data: [{ awb: 'OTHER_AWB' }] }))
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenLastCalledWith({ contains_awb: false, matching_awb: false })
})

it.each([null, '', 'SYNTHETIC_AWB\n', '0\x851', 123456, Number.MAX_SAFE_INTEGER + 1])(
  'skips the second request for an unusable AWB', async invalidAwb => {
    const request = vi.fn().mockResolvedValueOnce(json({ data: [{ awb: invalidAwb }] }))
    const report = vi.fn()
    expect(await inspectTms(key, request, report)).toBe(1)
    expect(request).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(3)
    expect(report).toHaveBeenLastCalledWith({ awb_found: false })
  },
)

it('preserves leading zeroes, punctuation and internal spaces', async () => {
  const identifier = '001 /a.b'
  const request = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ awb: identifier }] }))
    .mockResolvedValueOnce(json({ data: [record(identifier)], next_page: null }))
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(0)
  expect(request.mock.calls[1][0].searchParams.get('awb')).toBe(identifier)
  expect(report).toHaveBeenLastCalledWith({ contains_awb: true, matching_awb: true })
})

it.each([
  { data: [record(), record('other')], next_page: null },
  { data: [record(), record()], next_page: null },
  { data: [record(), { awb: null }], next_page: null },
  { data: [{ awb }], next_page: null },
  { data: [record()] },
  { data: [record()], next_page: 2 },
  { data: [record()], next_page: null, page: 2 },
])('distinguishes presence from a single complete typed match', async body => {
  const request = vi.fn().mockResolvedValueOnce(json({ data: [{ awb }] })).mockResolvedValueOnce(json(body))
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(report).toHaveBeenLastCalledWith({ contains_awb: true, matching_awb: false })
})

it('skips the lookup with an empty data array or AWB hidden under an unknown key', async () => {
  for (const body of [{ data: [] }, { data: [{ SYNTHETIC_DYNAMIC_KEY: { awb } }] }]) {
    const request = vi.fn().mockResolvedValueOnce(json(body))
    const report = vi.fn()
    expect(await inspectTms(key, request, report)).toBe(1)
    expect(request).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenLastCalledWith({ awb_found: false })
    expect(JSON.stringify(report.mock.calls)).not.toContain('SYNTHETIC_')
  }
})

it.each([['30', 30], ['0', 0], ['005', 5]])('reports a validated Retry-After interval on HTTP 429', async (header, seconds) => {
  const response = new Response('SYNTHETIC_PRIVATE_BODY', { status: 429, headers: { 'Retry-After': header } })
  const readBody = vi.spyOn(response.body, 'getReader')
  const cancel = vi.spyOn(response.body, 'cancel')
  const request = vi.fn().mockResolvedValueOnce(response)
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(request).toHaveBeenCalledTimes(1)
  expect(report.mock.calls).toEqual([[{ http_status: 429 }], [{ retry_after_seconds: seconds }]])
  expect(readBody).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('reports a Retry-After HTTP date as seconds without retrying the filtered read', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T07:00:00.500Z'))
  try {
    const response = new Response(null, { status: 429, headers: { 'Retry-After': 'Tue, 22 Dec 2026 07:00:30 GMT' } })
    const request = vi.fn()
      .mockResolvedValueOnce(json({ data: [{ awb }] }))
      .mockResolvedValueOnce(response)
    const report = vi.fn()
    expect(await inspectTms(key, request, report)).toBe(1)
    expect(request).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenLastCalledWith({ retry_after_seconds: 30 })
  } finally {
    now.mockRestore()
  }
})

it.each([null, '', '-3', '1.5', '1e3', '9007199254740992', 'SYNTHETIC_PRIVATE_HEADER', 'Tue, 30 Feb 2026 07:00:30 GMT'])(
  'omits a missing or invalid Retry-After header', async header => {
    const headers = header === null ? {} : { 'Retry-After': header }
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers }))
    const report = vi.fn()
    expect(await inspectTms(key, request, report)).toBe(1)
    expect(request).toHaveBeenCalledTimes(1)
    expect(report.mock.calls).toEqual([[{ http_status: 429 }]])
  },
)

it('does not retry, parse error responses or print exception details', async () => {
  const report = vi.fn()
  const rejected = new Response('private', { status: 429 })
  const read = vi.spyOn(rejected.body, 'getReader')
  const request = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ awb }] }))
    .mockResolvedValueOnce(rejected)
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(read).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenLastCalledWith({ http_status: 429 })

  for (const failure of [
    vi.fn().mockRejectedValueOnce(new Error('SYNTHETIC_EXCEPTION')),
    vi.fn().mockResolvedValueOnce(new Response('SYNTHETIC_INVALID_JSON')),
  ]) {
    report.mockClear()
    expect(await inspectTms(key, failure, report)).toBe(1)
    expect(failure).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(report.mock.calls)).not.toContain('SYNTHETIC_')
  }
})

it('makes no request when the key is missing', async () => {
  const request = vi.fn()
  const report = vi.fn()
  expect(await inspectTms(undefined, request, report)).toBe(1)
  expect(request).not.toHaveBeenCalled()
  expect(report.mock.calls).toEqual([[{ status: 'invalid_credential' }]])
})

it.each(['', ' SYNTHETIC_KEY', 'SYNTHETIC_KEY ', 'SYNTHETIC KEY', 'SYNTHETIC\r\nKEY'])(
  'rejects empty or whitespace-containing credentials before making a request', async invalidKey => {
    const request = vi.fn()
    const report = vi.fn()
    expect(await inspectTms(invalidKey, request, report)).toBe(1)
    expect(request).not.toHaveBeenCalled()
    expect(report.mock.calls).toEqual([[{ status: 'invalid_credential' }]])
  },
)

it('rejects an oversized credential before making a request', async () => {
  const request = vi.fn()
  const report = vi.fn()
  expect(await inspectTms('K'.repeat(4097), request, report)).toBe(1)
  expect(request).not.toHaveBeenCalled()
  expect(report.mock.calls).toEqual([[{ status: 'invalid_credential' }]])
})

it('does not read or report a redirected response even when its status is 200', async () => {
  const response = json({ data: [{ awb }] })
  vi.spyOn(response, 'redirected', 'get').mockReturnValue(true)
  const readBody = vi.spyOn(response.body, 'getReader')
  const cancel = vi.spyOn(response.body, 'cancel')
  const request = vi.fn().mockResolvedValueOnce(response)
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(readBody).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
  expect(report.mock.calls).toEqual([[{ http_status: 200 }]])
})

it('safely handles cancellation failure on an unread error response', async () => {
  const response = new Response('SYNTHETIC_PRIVATE_BODY', { status: 503 })
  const cancel = vi.spyOn(response.body, 'cancel').mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_ERROR'))
  const readBody = vi.spyOn(response.body, 'getReader')
  const request = vi.fn().mockResolvedValueOnce(response)
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(readBody).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
  expect(report.mock.calls).toEqual([[{ http_status: 503 }]])
})

it.each(['fetch', 'body', 'filtered'])('times out during %s and releases late bodies without extra reports', async stage => {
  vi.useFakeTimers()
  try {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))
    const request = vi.fn()
    if (stage === 'filtered') request.mockResolvedValueOnce(json({ data: [{ awb }] }))
    request.mockImplementationOnce(() => stage === 'body'
      ? Promise.resolve(response) : new Promise(resolve => setTimeout(resolve, 4001, response)))
    const report = vi.fn()
    const pending = inspectTms(key, request, report)
    await vi.advanceTimersByTimeAsync(3999)
    const signal = request.mock.calls.at(-1)[1].signal
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe(1)
    expect(signal.aborted).toBe(true)
    const count = report.mock.calls.length
    await vi.advanceTimersByTimeAsync(1)
    expect(report).toHaveBeenCalledTimes(count)
    expect(report).toHaveBeenLastCalledWith({ status: 'timeout' })
    expect(cancel).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it.each([inspectTms, probeTms])('cancels oversized manual reads before reporting schema', async run => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2097153)) },
    cancel,
  }))
  const report = vi.fn()
  expect(await run(key, async () => response, report)).toBe(1)
  expect(cancel).toHaveBeenCalledOnce()
  expect(JSON.stringify(report.mock.calls)).toContain('malformed_response')
})

it('reports a safe retry interval for locally deferred probe and inspector reads', async () => {
  const reliability = createTmsReliability({ now: () => 0 })
  const request = vi.fn().mockImplementation(async () => json({ data: [] }))
  await Promise.all(Array.from({ length: 30 }, () => reliability.read(request, key, { status: 'open' })))
  const report = vi.fn()
  expect(await inspect(key, request, report, reliability)).toBe(1)
  expect(report.mock.calls).toEqual([[{ retry_after_seconds: 60 }], [{ status: 'rate_limit' }]])
  report.mockClear()
  expect(await probe(key, request, report, reliability)).toBe(1)
  expect(report.mock.calls).toEqual([['rate_limit'], ['retry_after_seconds', 60]])
  expect(request).toHaveBeenCalledTimes(30)
})

it('reports only validated retry seconds on a provider probe deferral', async () => {
  const request = vi.fn().mockResolvedValue(new Response('SYNTHETIC_PRIVATE', {
    status: 429, headers: { 'Retry-After': '15' },
  }))
  const report = vi.fn()
  expect(await probeTms(key, request, report)).toBe(1)
  expect(report.mock.calls).toEqual([['HTTP', 429], ['http_failure'], ['retry_after_seconds', 15]])
})
