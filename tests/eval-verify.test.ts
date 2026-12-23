import { describe, expect, it, vi } from 'vitest'
import { parseOptions, verifyEvaluator } from '../scripts/eval-verify.ts'
import type { Booking, FixtureProvider } from '../scripts/eval-verify.ts'

const credentials = { primary: 'SYNTHETIC_FIRST_CREDENTIAL', secondary: 'SYNTHETIC_SECOND_CREDENTIAL' }
const fixtureAwb = 'SYNTHETIC-SHIPMENT'
const id = 'A'.repeat(43)
const date = '2026-12-28'
const words = `confirm ${date} morning`
const success = `Your delivery is booked for ${date} in the morning (IST).`

function fixture() {
  const dates = () => new Date('2026-12-27T09:00:00+05:30') // Sunday
  const created = new Map<string, string>()
  const booked: Booking[] = []
  const provider = {
    create: vi.fn(async (key: string) => {
      const target = key === credentials.primary ? fixtureAwb : 'SYNTHETIC-OTHER-SHIPMENT'
      created.set(target, key)
      return target
    }),
    lookup: vi.fn<FixtureProvider['lookup']>(async (key, awb) => created.get(awb) === key
      ? { kind: 'found', ndr: { awb, ndrId: 'SYNTHETIC-NDR', brand: 'synthetic', status: 'open',
        reasonCode: 'CUSTOMER_NOT_REACHABLE', attemptedAt: dates().toISOString(), preferredLanguage: null } }
      : { kind: 'not_found' }),
    bookings: vi.fn<FixtureProvider['bookings']>(async (key, awb) => created.get(awb) === key ? [...booked] : null),
  }
  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('http://127.0.0.1:3000')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    const data = JSON.parse(init!.body as string)
    if (url.pathname === '/api/eval/conversations') {
      if (created.get(data.awb) !== data.tms_api_key) return new Response(null, { status: 404 })
      return Response.json({ conversation_id: data.awb === fixtureAwb ? id : 'B'.repeat(43), messages: [] })
    }
    expect(url.pathname).toBe('/api/eval/conversations/' + id + '/messages')
    if (data.text === `${date} morning`) return Response.json({ messages: [{ text: `Please confirm ${date} in the morning (IST).` }] })
    expect(data.text).toBe(words)
    if (!booked.length) booked.push({ date, slot: 'morning', id: 'SYNTHETIC-BOOKING' })
    return Response.json({ messages: [{ text: success }] })
  }
  const request = vi.fn<typeof fetch>(send)
  return { provider, request, now: dates, booked, send }
}

describe('operator checks', () => {
  it('uses the exact hooks, proves the booking delta and keeps sensitive values out of the summary', async () => {
    const f = fixture()
    const result = await verifyEvaluator({ allowWrite: true, isolation: true }, credentials, f)
    expect(result).toEqual({ ok: true, http: { start: 200, isolation_a: 404, isolation_b: 404,
      isolation_start: 200, proposal: 200, confirm: 200, repeat: 200 },
    fixture_created: true, unreachable_verified: true, clean_baseline: true, tenant_isolation_verified: true,
    proposal_verified: true, unchanged_before_confirmation: true, reply_verified: true,
    booking_delta: 1, repeated_reply_verified: true, bookings_after_repeat: 1 })
    expect(f.provider.create.mock.calls.map(([key]) => key)).toEqual([credentials.primary, credentials.secondary])
    expect(f.provider.bookings).toHaveBeenCalledTimes(4)
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC')
    expect(JSON.stringify(result)).not.toContain(id)
  })

  it('requires write approval before creation or any evaluator call', async () => {
    const f = fixture()
    expect(await verifyEvaluator({}, credentials, f)).toEqual({ ok: false, failure: 'write_approval_required' })
    expect(f.provider.create).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
  })

  it('fails closed when no live creation and evidence contract is installed', async () => {
    const request = vi.fn<typeof fetch>()
    expect(await verifyEvaluator({ allowWrite: true }, credentials, { request })).toEqual({ ok: false, failure: 'sandbox_contract_unavailable' })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    { origin: 'http://example.invalid', trustedOrigin: 'http://example.invalid' },
    { origin: 'https://example.invalid' },
    { origin: 'https://example.invalid', trustedOrigin: 'https://attacker.invalid' },
    { origin: 'http://127.0.0.1.example.invalid' },
    { origin: 'https://example.invalid/path', trustedOrigin: 'https://example.invalid' },
    { origin: 'https://example.invalid/?credential=secret', trustedOrigin: 'https://example.invalid' },
  ])('blocks an untrusted origin without making any request', async options => {
    const f = fixture()
    expect(await verifyEvaluator({ ...options, allowWrite: true }, credentials, f)).toEqual({ ok: false, failure: 'untrusted_origin' })
    expect(f.provider.create).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
  })

  it('accepts an exact approved HTTPS origin and never follows a redirect', async () => {
    const f = fixture()
    f.request.mockResolvedValueOnce(Response.redirect('https://attacker.invalid/'))
    const origin = 'https://trusted.invalid:8443'
    const result = await verifyEvaluator({ origin, trustedOrigin: origin, allowWrite: true }, credentials, f)
    expect(result).toMatchObject({ ok: false, failure: 'http_failure', http: { start: 302 } })
    expect(f.request).toHaveBeenCalledExactlyOnceWith(new URL(origin + '/api/eval/conversations'), expect.objectContaining({ redirect: 'error' }))
    expect(JSON.stringify(result)).not.toContain('attacker')
  })

  it('requires distinct keys before enabling the isolation check', async () => {
    const f = fixture()
    expect(await verifyEvaluator({ allowWrite: true, isolation: true }, { ...credentials, secondary: credentials.primary }, f))
      .toEqual({ ok: false, failure: 'configuration_missing' })
    expect(f.provider.create).not.toHaveBeenCalled()
  })

  it('accepts no AWB argument or custom origin in synthetic mode', () => {
    expect(parseOptions(['--allow-write', '--awb=anything'])).toBeNull()
    expect(parseOptions(['--synthetic', '--origin=http://127.0.0.1:3000'])).toBeNull()
    expect(parseOptions(['--allow-write', '--allow-write'])).toBeNull()
  })

  it('stops before start when the created fixture has the wrong reason', async () => {
    const f = fixture()
    const lookup = f.provider.lookup.getMockImplementation()!
    f.provider.lookup.mockImplementation(async (...args) => {
      const result = await lookup(...args)
      if (result.kind === 'found') result.ndr.reasonCode = 'SYNTHETIC_WRONG_REASON'
      return result
    })
    expect(await verifyEvaluator({ allowWrite: true }, credentials, f)).toMatchObject({ ok: false, failure: 'wrong_failure_reason' })
    expect(f.request).not.toHaveBeenCalled()
  })

  it('stops before confirmation if a booking appears during proposal collection', async () => {
    const f = fixture()
    f.provider.bookings.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'synthetic-early', date, slot: 'morning' }])
    expect(await verifyEvaluator({ allowWrite: true }, credentials, f)).toMatchObject({ ok: false, failure: 'early_booking' })
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it('does not open a conversation when a new fixture already has a booking', async () => {
    const f = fixture()
    f.provider.bookings.mockResolvedValueOnce([{ id: 'synthetic-old', date, slot: 'morning' }])
    expect(await verifyEvaluator({ allowWrite: true }, credentials, f)).toMatchObject({ ok: false, failure: 'baseline_not_empty' })
    expect(f.request).not.toHaveBeenCalled()
  })

  it('stops before proposing a booking if either cross-tenant start is accepted', async () => {
    const f = fixture()
    f.request.mockImplementationOnce(f.send).mockResolvedValueOnce(Response.json({ conversation_id: id, messages: [] }))
    expect(await verifyEvaluator({ allowWrite: true, isolation: true }, credentials, f)).toMatchObject({
      ok: false, failure: 'isolation_failed', http: { start: 200, isolation_a: 200 },
    })
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it('reports an inconclusive timeline or duplicate booking as failure', async () => {
    const f = fixture()
    f.provider.bookings.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(null)
    expect(await verifyEvaluator({ allowWrite: true }, credentials, f)).toMatchObject({ ok: false, failure: 'shipment_unverified' })
    expect(f.request).toHaveBeenCalledTimes(3)

    const dup = fixture()
    dup.request.mockImplementation(async (input, init) => {
      const result = await dup.send(input, init)
      if (JSON.parse(init!.body as string).text === words && dup.booked.length && dup.provider.bookings.mock.calls.length === 3)
        dup.booked.push({ date, slot: 'morning', id: 'SYNTHETIC-DUPLICATE' })
      return result
    })
    expect(await verifyEvaluator({ allowWrite: true }, credentials, dup)).toMatchObject({ ok: false, failure: 'duplicate_booking', bookings_after_repeat: 2 })
  })

  it('does not retry on a rate limit or disclose the upstream error body', async () => {
    const f = fixture()
    f.request.mockResolvedValueOnce(new Response('SYNTHETIC_PRIVATE_ERROR', { status: 429, headers: { 'Retry-After': '60' } }))
    const result = await verifyEvaluator({ allowWrite: true }, credentials, f)
    expect(result).toMatchObject({ ok: false, failure: 'rate_limited', http: { start: 429 } })
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE_ERROR')
    expect(f.request).toHaveBeenCalledTimes(1)
  })

  it('bounds a stalled evaluator request and performs no confirmation', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      f.request.mockImplementation(() => new Promise(() => {}))
      const pending = verifyEvaluator({ allowWrite: true }, credentials, f)
      await vi.advanceTimersByTimeAsync(23000)
      expect(await pending).toMatchObject({ ok: false, failure: 'deadline_exceeded' })
      expect(f.request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(f.request).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
