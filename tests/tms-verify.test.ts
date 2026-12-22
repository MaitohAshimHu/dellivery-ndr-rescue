import { describe, expect, it, vi } from 'vitest'
import { verifyTms as verify } from '../scripts/tms-verify.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

function verifyTms(apiKey: string | undefined, request: typeof fetch) {
  return verify(apiKey, request, createTmsReliability())
}

const apiKey = 'SYNTHETIC_KEY'
const awb = '00012345'
const pii = 'SYNTHETIC_CUSTOMER_PII'
const origin = 'https://d2fx6o52qv8n2b.cloudfront.net'

function sample() {
  return Response.json({ data: [{ awb, customer: { name: pii } }] })
}

function filtered(...awbs: string[]) {
  return Response.json({
    data: awbs.map(awb => ({
      awb, ndr_id: 'ndr-synthetic', brand: 'brand-synthetic', status: 'open',
      reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-21T09:30:00+05:30',
      customer: { name: pii, phone: 'SYNTHETIC_PHONE' },
    })),
    next_page: null, page: 1, total: 300,
  })
}

const skipped = { awb_found: false, lookup_status: 'not_attempted', matching_awb: false, required_fields_valid: false }

describe('manual typed TMS verification', () => {
  it.each([undefined, '', ' SYNTHETIC_KEY', 'SYNTHETIC KEY', 'SYNTHETIC\r\nKEY'])('rejects an invalid credential before fetching', async key => {
    const request = vi.fn<typeof fetch>()
    expect(await verifyTms(key, request)).toEqual({ sample_status: 'invalid_credential', ...skipped })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects an oversized credential before fetching', async () => {
    const request = vi.fn<typeof fetch>()
    expect(await verifyTms('K'.repeat(4097), request)).toEqual({ sample_status: 'invalid_credential', ...skipped })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([204, 302, 401, 500])('preserves sample HTTP %i without reading the error body or looking up an AWB', async status => {
    const response = new Response(status === 204 ? null : pii, { status })
    const readBody = response.body && vi.spyOn(response.body, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: status, sample_status: 'http_failure', ...skipped })
    if (readBody) expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects a redirected sample with HTTP 200', async () => {
    const response = sample()
    vi.spyOn(response, 'redirected', 'get').mockReturnValue(true)
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'http_failure', ...skipped })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports transport and redirect rejections without exception details', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError(`${apiKey} ${pii}`))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_status: 'unavailable', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports invalid sample JSON as malformed_response after HTTP 200', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(`${pii}{`))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'malformed_response', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports sample body stream failures as unavailable', async () => {
    const response = new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(pii)) } }))
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'unavailable', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each(['fetch', 'body'])('reports a sample timeout during %s', async stage => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn()
      const response = new Response(new ReadableStream({ cancel }))
      const request = vi.fn<typeof fetch>().mockImplementation(() => stage === 'body'
        ? Promise.resolve(response) : new Promise(resolve => setTimeout(resolve, 4001, response)))
      const pending = verifyTms(apiKey, request)
      await vi.advanceTimersByTimeAsync(4000)
      const result = await pending
      expect(result).toEqual({
        ...(stage === 'body' ? { sample_http_status: 200 } : {}), sample_status: 'timeout', ...skipped,
      })
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(cancel).toHaveBeenCalledOnce()
      expect(request).toHaveBeenCalledTimes(1)
      expect(result.sample_status).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an empty sample without making a second request', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [] }))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'not_found', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([12345, '0\x851', '', ' 00012345', '000\x0012345', '000\x7f12345', '000\uD80012345'])('rejects an invalid sample AWB before making a lookup', async invalidAwb => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ awb: invalidAwb }] }))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'malformed_response', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized sample AWB before making a lookup', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ awb: '0'.repeat(129) }] }))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'malformed_response', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('fails safely when the sample request returns more than one record', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ awb }, { awb: '00012346' }] }))
    expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'malformed_response', ...skipped })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('uses the real typed reader for an exact match and reports only safe summary fields', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(filtered(awb))
    const result = await verifyTms(apiKey, request)
    expect(result).toEqual({
      sample_http_status: 200, sample_status: 'found', awb_found: true,
      lookup_status: 'found', matching_awb: true, required_fields_valid: true,
    })
    expect(request).toHaveBeenCalledTimes(2)
    const urls = request.mock.calls.map(([url, init]) => {
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${apiKey}` } })
      const parsed = new URL(String(url))
      expect(parsed.origin).toBe(origin)
      expect(parsed.pathname).toBe('/v1/ndr')
      expect(parsed.href).not.toContain(apiKey)
      return parsed.search
    })
    expect(urls).toEqual(['?status=open&per_page=1', `?awb=${awb}`])
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_')
    expect(JSON.stringify(result)).not.toContain(awb)
  })

  it.each([
    { awbs: ['12345'], expected: 'awb_mismatch' },
    { awbs: [awb, awb], expected: 'ambiguous' },
  ])('does not report success when the real reader returns $expected', async ({ awbs, expected }) => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(filtered(...awbs))
    expect(await verifyTms(apiKey, request)).toEqual({
      sample_http_status: 200, sample_status: 'found', awb_found: true,
      lookup_status: expected, matching_awb: false, required_fields_valid: false,
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([
    { header: '30', seconds: 30 }, { header: '0', seconds: 0 }, { header: pii, seconds: undefined }, { header: null, seconds: undefined },
  ])('reports a validated sample Retry-After interval, if present, without retrying', async ({ header, seconds }) => {
    const headers = new Headers()
    if (header !== null) headers.set('Retry-After', header)
    const response = new Response(pii, { status: 429, headers })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await verifyTms(apiKey, request)).toEqual({
      sample_http_status: 429, sample_status: 'http_failure', ...skipped,
      ...(seconds === undefined ? {} : { retry_after_seconds: seconds }),
    })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    { header: '30', seconds: 30 }, { header: '0', seconds: 0 }, { header: pii, seconds: undefined }, { header: null, seconds: undefined },
  ])('preserves a validated lookup Retry-After interval, if present, without retrying', async ({ header, seconds }) => {
    const headers = new Headers()
    if (header !== null) headers.set('Retry-After', header)
    const response = new Response(pii, { status: 429, headers })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample()).mockResolvedValueOnce(response)
    expect(await verifyTms(apiKey, request)).toEqual({
      sample_http_status: 200, sample_status: 'found', awb_found: true,
      lookup_status: 'rate_limit', matching_awb: false, required_fields_valid: false,
      ...(seconds === undefined ? {} : { retry_after_seconds: seconds }),
    })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(2)
  })
})

it('rejects oversized valid sample JSON before lookup', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ awb }], pad: 'x'.repeat(2097152) }))
  expect(await verifyTms(apiKey, request)).toEqual({ sample_http_status: 200, sample_status: 'malformed_response', ...skipped })
  expect(request).toHaveBeenCalledOnce()
})

it.each([
  ['not_found', filtered()], ['unavailable', new Response(null, { status: 503 })],
  ['malformed_response', new Response('{')], ['request_rejected', new Response(null, { status: 422 })],
  ['timeout', null],
] as const)('reports lookup %s without claiming verification', async (kind, response) => {
  vi.useFakeTimers()
  try {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(sample())
      .mockImplementationOnce(() => response ? Promise.resolve(response) : new Promise(() => {}))
    const pending = verifyTms(apiKey, request)
    await vi.advanceTimersByTimeAsync(4000)
    expect(await pending).toMatchObject({ lookup_status: kind, matching_awb: false, required_fields_valid: false })
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})
