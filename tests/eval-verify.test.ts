import { describe, expect, it, vi } from 'vitest'
import { parseOptions, verifyEvaluator } from '../scripts/eval-verify.ts'
import type { Booking, FixtureProvider } from '../scripts/eval-verify.ts'
import { selectActionCredentials, verifyActionEvaluator, type ActionFixtureProvider } from '../scripts/eval-verify-actions.ts'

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
    if (data.text === `${date} morning`) return Response.json({ messages: [{ text: `Would you like another delivery attempt on Monday, 28 December in the morning (IST)? Reply “confirm ${date} morning” or “Yes, correct”.` }] })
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
    expect(parseOptions(['--allow-write', '--optout-key=secret'])).toBeNull()
    expect(parseOptions(['--allow-write', '--api-key=secret'])).toBeNull()
    expect(parseOptions(['--allow-write', '--tms-api-key=secret'])).toBeNull()
    expect(parseOptions(['--synthetic', '--origin=http://127.0.0.1:3000'])).toBeNull()
    expect(parseOptions(['--allow-write', '--allow-write'])).toBeNull()
  })

  it('requires a dedicated distinct opt-out credential for live opt-out verification with zero traffic on error', async () => {
    const optOut = 'SYNTHETIC_OPTOUT_CREDENTIAL'
    const provider: ActionFixtureProvider = {
      create: vi.fn(async () => fixtureAwb),
      lookup: vi.fn<ActionFixtureProvider['lookup']>(async (key, awb) => ({
        kind: 'found', ndr: { awb, ndrId: 'SYNTHETIC-NDR', brand: 'synthetic', status: 'open',
          reasonCode: 'CUSTOMER_NOT_REACHABLE', attemptedAt: '2026-12-27T09:00:00Z', preferredLanguage: 'en' },
      })),
      snapshot: vi.fn<ActionFixtureProvider['snapshot']>(async (_kind, _key, _awb) => ({
        awb_matches: true, http_status: 200, state_category: 'eligible', timeline_count: 0, matching_event_count: null, opted_out_value: false,
      })),
    }
    const request = vi.fn<typeof fetch>()
    const badConfigs = [
      { primary: credentials.primary, secondary: credentials.secondary },
      { primary: credentials.primary, secondary: credentials.secondary, optOut: '' },
      { primary: credentials.primary, secondary: credentials.secondary, optOut: 'bad key' },
      { primary: credentials.primary, secondary: credentials.secondary, optOut: 'key\nval' },
      { primary: credentials.primary, secondary: credentials.secondary, optOut: credentials.primary },
      { primary: credentials.primary, secondary: credentials.secondary, optOut: credentials.secondary },
      { primary: credentials.primary, optOut },
      { primary: credentials.primary, secondary: 'bad key', optOut },
    ]
    for (const creds of badConfigs) {
      expect(selectActionCredentials('opt-out', creds, { isolation: true })).toBeNull()
      const res = await verifyActionEvaluator('opt-out', { allowWrite: true, isolation: true }, creds, { provider, request })
      expect(res).toEqual({ ok: false, failure: 'configuration_missing' })
      expect(JSON.stringify(res)).not.toContain('SYNTHETIC_')
    }
    // Even without --check-isolation, equality with TMS_API_KEY or secondary is rejected.
    expect(selectActionCredentials('opt-out', { primary: credentials.primary, optOut: credentials.primary }, {})).toBeNull()
    expect(selectActionCredentials('opt-out', { secondary: credentials.secondary, optOut: credentials.secondary }, {})).toBeNull()
    expect(provider.create).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()

    // Other cases keep using primary/secondary without needing optOut.
    expect(selectActionCredentials('address', credentials, { isolation: true })).toEqual(credentials)
    expect(selectActionCredentials('prepaid', credentials, { isolation: true })).toEqual(credentials)
    expect(selectActionCredentials('rto', credentials, { isolation: true })).toEqual(credentials)

    // Valid dedicated opt-out credential preserves secondary for tenant isolation.
    expect(selectActionCredentials('opt-out', { ...credentials, optOut }, { isolation: true }))
      .toEqual({ primary: optOut, secondary: credentials.secondary })
    const startKeys: string[] = []
    const okProvider: ActionFixtureProvider = {
      create: vi.fn(async (key: string) => key === optOut ? fixtureAwb : 'SYNTHETIC-OTHER-SHIPMENT'),
      lookup: vi.fn<ActionFixtureProvider['lookup']>(async (key, awb) =>
        (key === optOut && awb === fixtureAwb) || (key === credentials.secondary && awb === 'SYNTHETIC-OTHER-SHIPMENT')
          ? { kind: 'found', ndr: { awb, ndrId: awb, brand: 'synthetic', status: 'open',
            reasonCode: 'CUSTOMER_NOT_REACHABLE', attemptedAt: '2026-12-27T09:00:00Z', preferredLanguage: 'en' } }
          : { kind: 'not_found' }),
      snapshot: vi.fn<ActionFixtureProvider['snapshot']>(async () => ({
        awb_matches: true, http_status: 200, state_category: 'eligible', timeline_count: 0, matching_event_count: null, opted_out_value: false,
      })),
    }
    const okRequest = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      const data = JSON.parse(String(init?.body))
      if (url.pathname === '/api/eval/conversations') {
        startKeys.push(data.tms_api_key)
        if ((data.awb === fixtureAwb && data.tms_api_key !== optOut) ||
          (data.awb === 'SYNTHETIC-OTHER-SHIPMENT' && data.tms_api_key !== credentials.secondary))
          return new Response(null, { status: 404 })
        return Response.json({ conversation_id: data.awb === fixtureAwb ? id : 'B'.repeat(43), messages: [] })
      }
      if (data.text === 'Stop messaging me') {
        vi.mocked(okProvider.snapshot).mockResolvedValue({
          awb_matches: true, http_status: 200, state_category: 'already_applied', timeline_count: 1, matching_event_count: null, opted_out_value: true,
        })
        return Response.json({ messages: [] })
      }
      return new Response(null, { status: 404 })
    })
    const okResult = await verifyActionEvaluator('opt-out', { allowWrite: true, isolation: true },
      { ...credentials, optOut }, { provider: okProvider, request: okRequest })
    expect(okResult).toMatchObject({ ok: true, case: 'opt-out', tenant_isolation_verified: true })
    expect(startKeys).toEqual([optOut, credentials.secondary, optOut, credentials.secondary])
    expect(JSON.stringify(okResult)).not.toContain('SYNTHETIC_')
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
