import { describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

// These tests exercise one transport attempt and its classification.
// Default retry behavior and shared state have dedicated reliability tests.
function singleAttemptClient(options: { fetch?: typeof fetch }) {
  return createTmsClient({ ...options, reliability: createTmsReliability(), maxAttempts: 1 })
}

const apiKey = 'SYNTHETIC_SECRET_KEY'
const awb = '00012345'
const pii = 'SYNTHETIC_CUSTOMER_PII'
const origin = 'https://d2fx6o52qv8n2b.cloudfront.net'

function record(overrides: Record<string, unknown> = {}) {
  return {
    ndr_id: 'ndr-synthetic', awb, brand: 'brand-synthetic', status: 'open',
    reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-21T09:30:00+05:30',
    customer: { name: pii, phone: 'SYNTHETIC_PHONE', preferred_language: 'hi' },
    address: { line1: 'SYNTHETIC_ADDRESS', city: 'SYNTHETIC_CITY', pincode: 'SYNTHETIC_PIN' },
    items: [{ name: 'SYNTHETIC_ITEM' }], payment_mode: 'COD', cod_amount: 200,
    ...overrides,
  }
}

function envelope(data: unknown[], metadata: Record<string, unknown> = {}) {
  // Total may be tenant-wide. The observed continuation field is the completeness signal.
  return { data, next_page: null, page: 1, total: 300, ...metadata }
}

function fakeResponse(body: unknown) {
  return vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body))
}

describe('TMS AWB lookup', () => {
  describe('trusted customer.phone identity', () => {
    const domestic = '9000000001'
    const config = persistenceConfig({
      IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    })
    const reportFailure = vi.fn()
    const lookup = (customer: unknown, tenant = 'tenant-a') => createTmsClient({
      fetch: fakeResponse(envelope([record({ customer, phone: domestic })])),
      maxAttempts: 1, reliability: createTmsReliability(), reportFailure,
    }).lookupNdr({ apiKey, awb, identity: { tenant, config } })

    it('matches the existing qualified digest without exporting the phone or sharing it across tenants', async () => {
      const expected = config.customer('tenant-a', '+91 ' + domestic)
      expect(expected).not.toBeNull()
      expect(config.customer('tenant-a', domestic)).toBeNull()
      const result = await lookup({ phone: domestic })
      expect(result).toMatchObject({ kind: 'found', customerRef: expected })
      expect(await lookup({ phone: '+91-' + domestic })).toEqual(result)
      expect(await lookup({ phone: domestic }, 'tenant-b')).toMatchObject({
        kind: 'found', customerRef: config.customer('tenant-b', '+91' + domestic),
      })
      expect(config.customer('tenant-b', '+91' + domestic)).not.toEqual(expected)
      expect(JSON.stringify(result)).not.toContain(domestic)
      expect(reportFailure).not.toHaveBeenCalled()
    })

    it('rejects ambiguous inputs and ignores unverified alternative fields', async () => {
      for (const phone of [undefined, null, Number(domestic), '', '9000XXXX01', '9999999999',
        '+919999999999', '0' + domestic, '91' + domestic, '+44' + domestic, domestic + 'x',
        ' ' + domestic, domestic + '\n', '90000 00001', '９' + domestic.slice(1), '5000000001']) {
        expect(await lookup({ phone, mobile: domestic, phone_number: domestic })).toMatchObject({
          kind: 'found', customerRef: null,
        })
      }
      expect(await lookup(undefined)).toMatchObject({ kind: 'found', customerRef: null })
      expect(reportFailure).not.toHaveBeenCalled()
    })
  })

  it('returns only the validated projection of an exact AWB match, even without per_page', async () => {
    const request = fakeResponse(envelope([record()]))
    const client = singleAttemptClient({ fetch: request })
    expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'found', ndr: {
      ndrId: 'ndr-synthetic', awb, brand: 'brand-synthetic', status: 'open',
      reasonCode: 'CUSTOMER_NOT_REACHABLE', attemptedAt: '2026-12-21T09:30:00+05:30',
      preferredLanguage: 'hi',
    } })
    expect(request).toHaveBeenCalledTimes(1)
    const [input, init] = request.mock.calls[0] ?? []
    const url = new URL(String(input))
    expect(url.origin).toBe(origin)
    expect(url.pathname).toBe('/v1/ndr')
    expect([...url.searchParams.entries()]).toEqual([['awb', awb]])
    expect(url.href).not.toContain(apiKey)
    expect(url.username).toBe('')
    expect(url.password).toBe('')
    expect([...new Headers(init?.headers).entries()]).toEqual([['authorization', `Bearer ${apiKey}`]])
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) })
    expect(init?.body).toBeUndefined()
  })

  it('reports a complete empty result without interpreting total as a filtered count', async () => {
    const request = fakeResponse(envelope([]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'not_found' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    [record({ awb: '12345' })], // Leading zeroes are significant.
    [record({ awb: '00012346' })],
    [record(), record({ awb: '00012346' })],
  ])('rejects any mismatching record without leaking its identity', async (...data) => {
    const request = fakeResponse(envelope(data))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'awb_mismatch' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports ambiguous results even for duplicate exact matches', async () => {
    const request = fakeResponse(envelope([record(), record({ ndr_id: 'ndr-other' })]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'ambiguous' })
  })

  it.each([[], [record()]])('fails safely when the result indicates another page', async (...data) => {
    const request = fakeResponse(envelope(data, { next_page: 2 }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'ambiguous' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('treats missing or invalid continuation metadata as malformed', async () => {
    for (const body of [{ data: [record()] }, envelope([record()], { next_page: '2' })]) {
      const request = fakeResponse(body)
      expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
    }
  })

  it('fails safely if the default lookup returns a later page even with no continuation', async () => {
    const request = fakeResponse(envelope([record()], { page: 2 }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'ambiguous' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('accepts a complete result without optional pagination counts', async () => {
    const request = fakeResponse({ data: [record()], next_page: null })
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toMatchObject({ kind: 'found', ndr: { awb } })
  })

  it.each([401, 403])('classifies HTTP %i as authentication failure without fallback', async status => {
    const response = new Response(`${apiKey} ${pii}`, { status })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'authentication' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(readBody).not.toHaveBeenCalled()
  })

  it('classifies HTTP 404 as request_rejected until missing-shipment status semantics are verified', async () => {
    const response = new Response(pii, { status: 404 })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'request_rejected', httpStatus: 404 })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([400, 422])('classifies HTTP %i as request_rejected without reading or retrying', async status => {
    const response = new Response(pii, { status })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'request_rejected', httpStatus: status })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('classifies HTTP 204 as a malformed response, since a lookup requires a 200 envelope', async () => {
    const response = new Response(null, { status: 204 })
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
    expect(response.body).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([['30', 30], ['0', 0], ['005', 5]])('reports a validated numeric Retry-After on HTTP 429', async (header, seconds) => {
    const response = new Response(pii, { status: 429, headers: { 'Retry-After': header } })
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit', retryAfterSeconds: seconds })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports only the interval from a valid Retry-After HTTP date', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T07:00:00.500Z'))
    try {
      const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
        status: 429, headers: { 'Retry-After': 'Tue, 22 Dec 2026 07:00:30 GMT' },
      }))
      expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit', retryAfterSeconds: 30 })
    } finally {
      now.mockRestore()
    }
  })

  it('clamps a past Retry-After date to zero', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T07:01:00Z'))
    try {
      const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
        status: 429, headers: { 'Retry-After': 'Tue, 22 Dec 2026 07:00:30 GMT' },
      }))
      expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit', retryAfterSeconds: 0 })
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      now.mockRestore()
    }
  })

  it('preserves a large valid retry interval for the caller to compare with its budget', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
      status: 429, headers: { 'Retry-After': String(Number.MAX_SAFE_INTEGER) },
    }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit', retryAfterSeconds: Number.MAX_SAFE_INTEGER })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([null, pii, '-1', '1.5', '1e3', '9007199254740992', 'Tue, 30 Feb 2026 07:00:30 GMT'])('omits missing or invalid Retry-After metadata', async header => {
    const headers = new Headers()
    if (header !== null) headers.set('Retry-After', header)
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'rate_limit' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([500, 503])('classifies HTTP %i as unavailable, without retrying', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(pii, { status }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('classifies invalid JSON without exposing the response text', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(`${pii}{`))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
  })

  it('classifies body stream failures without exposing exception details', async () => {
    const response = new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(pii)) } }))
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('keeps the HTTP classification when unread body cancellation rejects', async () => {
    const response = new Response(pii, { status: 403 })
    const cancel = vi.spyOn(response.body!, 'cancel').mockRejectedValueOnce(new Error(pii))
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'authentication' })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each([
    null, { data: 'not an array', next_page: null },
    envelope([record({ awb: 12345 })]), envelope([record({ ndr_id: '' })]),
    envelope([record({ status: undefined })]), envelope([record({ customer: { preferred_language: 42 } })]),
    envelope([record({ attempted_at: '2026-12-21T09:30:00' })]),
    envelope([record({ attempted_at: '2026-02-30T09:30:00Z' })]),
    envelope([record({ attempted_at: '2026-12-21T09:30:00+99:99' })]),
  ])('rejects malformed response schema or invalid timestamp', async body => {
    const request = fakeResponse(body)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
  })

  it('classifies network failure without retrying', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(`${apiKey} ${pii}`))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('enforces the default four-second deadline even when injected fetch never settles', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn<typeof fetch>().mockImplementation(() => new Promise<Response>(() => {}))
      const pending = singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })
      await vi.advanceTimersByTimeAsync(3999)
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toEqual({ kind: 'timeout' })
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shares a shorter deadline across fetch and body consumption', async () => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn()
      const response = new Response(new ReadableStream({ cancel }))
      const request = vi.fn<typeof fetch>().mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 15))
        return response
      })
      const pending = singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb, timeoutMs: 20 })
      await vi.advanceTimersByTimeAsync(15)
      expect(response.body?.locked).toBe(true)
      await vi.advanceTimersByTimeAsync(5)
      expect(cancel).toHaveBeenCalledOnce()
      expect(await pending).toEqual({ kind: 'timeout' })
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['fetch', 'body'])('handles a late %s rejection after the timeout has resolved', async stage => {
    vi.useFakeTimers()
    try {
      const rejected = vi.fn()
      const request = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const rejectOnAbort = <T>() => new Promise<T>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => setTimeout(() => {
            rejected()
            reject(new DOMException('Synthetic abort', 'AbortError'))
          }, 0), { once: true })
        })
        if (stage === 'fetch') return rejectOnAbort<Response>()
        return new Response(new ReadableStream({ pull: () => rejectOnAbort<void>() }))
      })
      const pending = singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb, timeoutMs: 20 })
      await vi.advanceTimersByTimeAsync(20)
      expect(await pending).toEqual({ kind: 'timeout' })
      expect(rejected).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(rejected).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([0, -1, 1.5, NaN, Infinity, 4001])('rejects an invalid or excessive timeout before fetching', async timeoutMs => {
    const request = vi.fn<typeof fetch>()
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb, timeoutMs })).toEqual({ kind: 'invalid_input' })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([undefined, null, {}, { preferred_language: null }, { preferred_language: '' }, { preferred_language: '  ' }])('normalizes absent or blank language to null', async customer => {
    const request = fakeResponse(envelope([record({ customer })]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toMatchObject({ kind: 'found', ndr: { preferredLanguage: null } })
  })

  it('preserves exact AWB identity and encodes URL-reserved characters', async () => {
    const specialAwb = '0001+&awb=other?#/'
    const request = fakeResponse(envelope([record({ awb: specialAwb })]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb: specialAwb })).toMatchObject({ kind: 'found', ndr: { awb: specialAwb } })
    const url = new URL(String(request.mock.calls[0]?.[0]))
    expect(url.origin).toBe(origin)
    expect([...url.searchParams]).toEqual([['awb', specialAwb]])
    expect(url.search).toBe('?awb=0001%2B%26awb%3Dother%3F%23%2F')
    expect(url.href).not.toContain(apiKey)
  })

  it('rejects a case-changed AWB', async () => {
    const request = fakeResponse(envelope([record({ awb: '000abc' })]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb: '000ABC' })).toEqual({ kind: 'awb_mismatch' })
  })

  it('rejects redirects and never forwards credentials to another origin', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { Location: 'https://other.invalid/' },
    }))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]?.[1]?.redirect).toBe('error')
    expect(new URL(String(request.mock.calls[0]?.[0])).origin).toBe(origin)
  })

  it('handles the fetch rejection caused by redirect: error', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Synthetic redirect'))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]?.[1]?.redirect).toBe('error')
  })

  it('rejects a redirected HTTP 200 without reading its body', async () => {
    const response = Response.json(envelope([record()]))
    vi.spyOn(response, 'redirected', 'get').mockReturnValue(true)
    const readBody = vi.spyOn(response.body!, 'getReader')
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb })).toEqual({ kind: 'unavailable' })
    expect(readBody).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each(['', ' ', '0\x801', '0\x9f1', '\n', '00012345\n', '000\x0012345', '000\uD80012345', '000\uDC0012345'])('rejects empty or invalid AWBs before fetching', async invalidAwb => {
    const request = vi.fn<typeof fetch>()
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb: invalidAwb })).toEqual({ kind: 'invalid_input' })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects an oversized credential before fetching', async () => {
    const request = vi.fn<typeof fetch>()
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey: 'K'.repeat(4097), awb })).toEqual({ kind: 'authentication' })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects an oversized AWB before fetching', async () => {
    const request = vi.fn<typeof fetch>()
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey, awb: '0'.repeat(129) })).toEqual({ kind: 'invalid_input' })
    expect(request).not.toHaveBeenCalled()
  })

  it('accepts exact values at the defensive input limits', async () => {
    const boundedAwb = '0'.repeat(128)
    const request = fakeResponse(envelope([record({ awb: boundedAwb })]))
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey: 'K'.repeat(4096), awb: boundedAwb })).toMatchObject({ kind: 'found', ndr: { awb: boundedAwb } })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each(['', ' ', 'SYNTHETIC_KEY\r\nInjected: yes'])('rejects empty or invalid credentials before fetching', async invalidKey => {
    const request = vi.fn<typeof fetch>()
    expect(await singleAttemptClient({ fetch: request }).lookupNdr({ apiKey: invalidKey, awb })).toEqual({ kind: 'authentication' })
    expect(request).not.toHaveBeenCalled()
  })

  function tenantFetch() {
    return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const key = new Headers(init?.headers).get('authorization')
      expect(new URL(String(input)).origin).toBe(origin)
      expect(String(input)).not.toContain('SYNTHETIC_TENANT_KEY')
      await Promise.resolve()
      if (key === 'Bearer SYNTHETIC_TENANT_KEY_A') return Response.json(envelope([record({ ndr_id: 'tenant-a-ndr' })]))
      if (key === 'Bearer SYNTHETIC_TENANT_KEY_B') return Response.json(envelope([record({ ndr_id: 'tenant-b-ndr' })]))
      return new Response(null, { status: 401 })
    })
  }

  it('keeps fake tenants with the same AWB separate and does not fall back on invalid keys', async () => {
    const request = tenantFetch()
    const client = singleAttemptClient({ fetch: request })
    expect(await client.lookupNdr({ apiKey: 'SYNTHETIC_TENANT_KEY_A', awb })).toMatchObject({ kind: 'found', ndr: { ndrId: 'tenant-a-ndr' } })
    expect(await client.lookupNdr({ apiKey: 'SYNTHETIC_TENANT_KEY_B', awb })).toMatchObject({ kind: 'found', ndr: { ndrId: 'tenant-b-ndr' } })
    expect(await client.lookupNdr({ apiKey: 'SYNTHETIC_TENANT_KEY_INVALID', awb })).toEqual({ kind: 'authentication' })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('keeps concurrent calls bound to their own credentials', async () => {
    const request = tenantFetch()
    const client = singleAttemptClient({ fetch: request })
    const results = await Promise.all([
      client.lookupNdr({ apiKey: 'SYNTHETIC_TENANT_KEY_A', awb }),
      client.lookupNdr({ apiKey: 'SYNTHETIC_TENANT_KEY_B', awb }),
    ])
    expect(results).toMatchObject([
      { kind: 'found', ndr: { ndrId: 'tenant-a-ndr' } },
      { kind: 'found', ndr: { ndrId: 'tenant-b-ndr' } },
    ])
    expect(request.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual([
      'Bearer SYNTHETIC_TENANT_KEY_A', 'Bearer SYNTHETIC_TENANT_KEY_B',
    ])
  })

  it('never exposes raw response, Zod error detail or transport exceptions in errors or logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const request = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(`${apiKey} ${pii}`, { status: 401 }))
        .mockResolvedValueOnce(new Response(`${pii}{`))
        .mockResolvedValueOnce(Response.json(envelope([record({ attempted_at: `${apiKey} ${pii}` })])))
        .mockRejectedValueOnce(new Error(`${apiKey} ${pii}`))
      const client = singleAttemptClient({ fetch: request })
      const results = []
      for (let i = 0; i < 4; i++) results.push(await client.lookupNdr({ apiKey, awb }))
      expect(results).toEqual([
        { kind: 'authentication' }, { kind: 'malformed_response' },
        { kind: 'malformed_response' }, { kind: 'unavailable' },
      ])
      expect(JSON.stringify(results)).not.toContain(apiKey)
      expect(JSON.stringify(results)).not.toContain(pii)
      expect(log).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
  })
})

it.each([undefined, '12'])('cancels a streamed overflow with Content-Length %s', async length => {
  const cancel = vi.fn()
  const headers = new Headers()
  if (length) headers.set('Content-Length', length)
  const chunk = new TextEncoder().encode('é'.repeat(512 * 1024))
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(chunk)
      controller.enqueue(chunk)
      controller.enqueue(new Uint8Array([32]))
    },
    cancel,
  }), { headers })
  const client = singleAttemptClient({ fetch: vi.fn<typeof fetch>().mockResolvedValue(response) })
  expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
  expect(cancel).toHaveBeenCalledOnce()
})

it('accepts a split UTF-8 identifier and a body exactly at the limit', async () => {
  const special = '000 é/.'
  const bytes = new TextEncoder().encode(JSON.stringify(envelope([record({ awb: special })])))
  const split = bytes.indexOf(0xc3) + 1
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split))
      controller.enqueue(bytes.slice(split))
      controller.enqueue(new Uint8Array(2 * 1024 * 1024 - bytes.length).fill(32))
      controller.close()
    },
  }))
  const client = singleAttemptClient({ fetch: vi.fn<typeof fetch>().mockResolvedValue(response) })
  expect(await client.lookupNdr({ apiKey, awb: special })).toMatchObject({ kind: 'found', ndr: { awb: special } })
})

it('rejects a control character in a returned AWB as malformed', async () => {
  const client = singleAttemptClient({ fetch: fakeResponse(envelope([record({ awb: '0\x851' })])) })
  expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
})

it('cancels an unread 200 arriving after the lookup deadline', async () => {
  vi.useFakeTimers()
  try {
    const response = Response.json(envelope([]))
    const cancel = vi.spyOn(response.body!, 'cancel')
    const client = singleAttemptClient({ fetch: () => new Promise(resolve => setTimeout(resolve, 4001, response)) })
    const pending = client.lookupNdr({ apiKey, awb })
    await vi.advanceTimersByTimeAsync(4000)
    expect(await pending).toEqual({ kind: 'timeout' })
    await vi.advanceTimersByTimeAsync(1)
    expect(cancel).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('accepts a 50-record page within the budget for ambiguity checking', async () => {
  const data = Array.from({ length: 50 }, () => record({ padding: 'x'.repeat(32 * 1024) }))
  const client = singleAttemptClient({ fetch: fakeResponse(envelope(data)) })
  expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'ambiguous' })
})

it('rejects invalid UTF-8 even in an otherwise unused JSON field', async () => {
  const body = new Blob(['{"data":[],"next_page":null,"extra":"', new Uint8Array([255]), '"}'])
  const client = singleAttemptClient({ fetch: async () => new Response(body) })
  expect(await client.lookupNdr({ apiKey, awb })).toEqual({ kind: 'malformed_response' })
})
