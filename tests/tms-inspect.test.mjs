import { expect, it, vi } from 'vitest'
import { inspectTms } from '../scripts/tms-inspect.mjs'

const key = 'SYNTHETIC_KEY'
const awb = 'SYNTHETIC_AWB'
const json = body => Response.json(body)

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
    .mockResolvedValueOnce(json({ data: [{ awb }, { awb }, { awb: null }] }))
  const reports = []
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    expect(await inspectTms(key, request, report => reports.push(report))).toBe(0)
    expect(timeout.mock.calls).toEqual([[5000], [5000]])
  } finally {
    timeout.mockRestore()
  }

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
      { type: 'object', fields: { awb: 'string' } },
      { type: 'object', fields: { awb: 'null' } },
    ] } } } },
    { matching_awb: true },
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
  expect(report).toHaveBeenLastCalledWith({ matching_awb: false })
})

it.each([null, '', 'SYNTHETIC_AWB\n', 'has space', Number.MAX_SAFE_INTEGER + 1])(
  'skips the second request for an unusable AWB', async invalidAwb => {
    const request = vi.fn().mockResolvedValueOnce(json({ data: [{ awb: invalidAwb }] }))
    const report = vi.fn()
    expect(await inspectTms(key, request, report)).toBe(1)
    expect(request).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(3)
    expect(report).toHaveBeenLastCalledWith({ awb_found: false })
  },
)

it('handles a numeric AWB and a nested filtered record without losing its identity', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ awb: 123456 }] }))
    .mockResolvedValueOnce(json({ data: { shipment: { awb: '123456' } } }))
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(0)
  expect(request.mock.calls[1][0].searchParams.get('awb')).toBe('123456')
  expect(report).toHaveBeenLastCalledWith({ matching_awb: true })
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
  const readBody = vi.spyOn(response, 'json')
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
  const rejected = { status: 429, ok: false, headers: new Headers(), json: vi.fn() }
  const request = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ awb }] }))
    .mockResolvedValueOnce(rejected)
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(rejected.json).not.toHaveBeenCalled()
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
  expect(report).not.toHaveBeenCalled()
})

it.each(['', ' SYNTHETIC_KEY', 'SYNTHETIC_KEY ', 'SYNTHETIC KEY', 'SYNTHETIC\r\nKEY'])(
  'rejects empty or whitespace-containing credentials before making a request', async invalidKey => {
    const request = vi.fn()
    const report = vi.fn()
    expect(await inspectTms(invalidKey, request, report)).toBe(1)
    expect(request).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  },
)

it('rejects an oversized credential before making a request', async () => {
  const request = vi.fn()
  const report = vi.fn()
  expect(await inspectTms('K'.repeat(4097), request, report)).toBe(1)
  expect(request).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
})

it('does not read or report a redirected response even when its status is 200', async () => {
  const response = json({ data: [{ awb }] })
  vi.spyOn(response, 'redirected', 'get').mockReturnValue(true)
  const readBody = vi.spyOn(response, 'json')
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
  const readBody = vi.spyOn(response, 'json')
  const request = vi.fn().mockResolvedValueOnce(response)
  const report = vi.fn()
  expect(await inspectTms(key, request, report)).toBe(1)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(readBody).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
  expect(report.mock.calls).toEqual([[{ http_status: 503 }]])
})
