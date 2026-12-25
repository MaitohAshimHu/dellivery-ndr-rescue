import { describe, expect, it } from 'vitest'
import { probe } from '../scripts/phase3-probe.ts'
import { deliveryConfirmation, deliveryPrompt, requestsPrepaid, requestsReturn } from '../server/delivery-copy.ts'
import { explicitRequest, interpret, isStop, responseLanguage } from '../server/conversation-intent.ts'
import { classifyDelivery, decodeDeliveryAction, deliveryWire, describeDeliveryTransport, freezeDeliveryAction, type DeliveryAction,
  type DeliveryEvidence } from '../server/tms/delivery-actions.ts'
import { classifyPreDispatchFailure } from '../server/reattempt.ts'
import { createTmsReliability, type MutationResult } from '../server/tms/reliability.ts'

const secret = 'REMOTE-SECRET-SENTINEL'
const awb = 'OPAQUE-SHIPMENT-SENTINEL'
const before = { kind: 'ok', body: { awb, effect: false } } as const
const after = { kind: 'ok', body: { awb, effect: true } } as const
const state: DeliveryEvidence = { state: (_kind, snapshot) => (snapshot as { effect?: boolean }).effect }
const success = { kind: 'ok', status: 200, body: { awb } } as const

describe('delivery confirmation and outcome evidence', () => {
  it.each(['en', 'hinglish', 'hi', 'ta'])('binds both %s commands to their exact action and revision', language => {
    for (const kind of ['prepaid', 'rto'] as const) {
      const command = deliveryPrompt(language, kind, 14).split('“')[1]!.split('”')[0]!
      expect(deliveryConfirmation(command)).toEqual({ kind, revision: 14 })
      expect(deliveryConfirmation(command + ', but cancel it')).toBeNull()
      expect(deliveryConfirmation(command + '?')).toBeNull()
    }
    expect(deliveryConfirmation('yes')).toBeNull()
  })

  it.each(['is prepaid available?', 'confirm prepaid', 'yes, but cancel it', 'haan, lekin delivery kal karo',
    'switch to prepaid and return it', 'stop wasting my time', 'can I return it?', 'I did not order this'])
  ('treats %s as neither an exact new prepaid request nor a return request', text => {
    expect(requestsPrepaid(explicitRequest(text))).toBe(false)
    expect(requestsReturn(explicitRequest(text))).toBe(false)
    expect(deliveryConfirmation(text)).toBeNull()
  })

  it('switches on clear English return requests and preserves language on neutral or localized replies', () => {
    const now = new Date()
    for (const [words, language] of [['return to sender', 'en'], ['reject delivery', 'en'],
      ['delivery nahi chahiye', 'hinglish'], ['RTO', 'ta'], ['yes', 'ta']] as const) {
      expect(responseLanguage(words, interpret(words, now), 'ta')).toBe(language)
    }
  })

  it('separates explicit withdrawal from frustration and abuse', () => {
    expect(isStop('Stop messaging me')).toBe(true)
    expect(isStop('Stop wasting my time')).toBe(false)
    expect(interpret('Stop wasting my time', new Date()).kind).toBe('abuse')
  })

  it.each([
    ['prepaid', '{"mode":"prepaid"}'], ['rto', '{"reason":"customer_refused_delivery"}'], ['opt_out', '{}'],
  ] as const)('freezes the exact %s request', (kind, body) => {
    const stored = kind === 'opt_out' ? JSON.stringify({ kind, awb }) : freezeDeliveryAction(kind, awb)
    expect(decodeDeliveryAction(kind, stored)).toEqual({ awb, body })
    expect(() => decodeDeliveryAction(kind, JSON.stringify({ awb: '../x', body }))).toThrow()
    if (kind !== 'opt_out') expect(() => decodeDeliveryAction(kind, JSON.stringify({ awb, body: '{}' }))).toThrow()
  })

  it.each(['prepaid', 'rto', 'opt_out'] as const)('requires known completion evidence for %s', kind => {
    const wire = deliveryWire(kind, awb, secret)
    expect(classifyDelivery(kind, wire, success, before, after).classification).toBe('unconfirmed')
    expect(classifyDelivery(kind, wire, success, before, after, state).classification).toBe('confirmed')
    expect(classifyDelivery(kind, wire, success, after, after, state).classification).toBe('unconfirmed')
    expect(classifyDelivery(kind, wire, success, before, { ...after, body: { ...after.body, awb: 'different' } }, state)
      .classification).toBe('unconfirmed')
    expect(classifyDelivery(kind, wire, success, before, { kind: 'timeout' }, {
      receipt: () => true,
    }).classification).toBe('confirmed')
  })

  it.each([
    [200, { status: 'unknown-provider-value' }, 'unconfirmed'],
    [200, { status: 'success', error: 'conflict' }, 'unconfirmed'],
    [200, { idempotency_key: 'incorrect' }, 'unconfirmed'],
    [200, { data: { status: 'pending' } }, 'unconfirmed'],
    [200, { result: { shipment: { success: false } }, status: 'success' }, 'unconfirmed'],
    [200, { success: false, status: 'rejected' }, 'rejected'],
    [200, { success: false, status: 'rejected', result: { idempotency_key: 'another-attempt' } }, 'unconfirmed'],
    [202, {}, 'unconfirmed'],
  ] as const)('uses negative, pending and contradictory signals for HTTP %s', (status, body, expected) => {
    const wire = deliveryWire('prepaid', awb, secret)
    const result = classifyDelivery('prepaid', wire, { kind: 'ok', body: { awb, ...body }, status }, before, after, state)
    expect(result.classification).toBe(expected)
  })

  it.each([401, 403, 404])('leaves marked HTTP %s unconfirmed even with state evidence', status => {
    for (const kind of ['prepaid', 'rto', 'opt_out'] as const) {
      expect(classifyDelivery(kind, deliveryWire(kind, awb, secret),
        { kind: 'http_failure', status, redirected: false }, before, after, state).classification).toBe('unconfirmed')
    }
  })

  it.each(['prepaid', 'opt_out'] as const)('keeps operator-like %s timeline growth unconfirmed', kind => {
    const wire = deliveryWire(kind, awb, secret)
    const observed = { awb, status: 'UNRECOGNIZED-SENTINEL', payment_mode: 'OTHER-VALUE-SENTINEL' }
    const result = classifyDelivery(kind, wire, { kind: 'ok', status: 200, body: observed },
      { kind: 'ok', body: { ...observed, timeline: [{}] } },
      { kind: 'ok', body: { ...observed, timeline: [{}, {}] } })
    expect(result).toMatchObject({ classification: 'unconfirmed', receipt: { awb_matches: true,
      key_matches: null, payment_mode_category: 'other_string' }, before: { timeline_count: 1 }, after: { timeline_count: 2 } })
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL/u)
  })

  it.each([
    ['rate_limit', 'quota_deferred'], ['timeout', 'deadline_deferred'], ['missing_configuration', 'configuration_deferred'],
    ['database_unavailable', 'database_deferred'], ['unavailable', 'dispatch_deferred'],
  ] as const)('classifies %s before dispatch', (kind, expected) => {
    const budget = { signal: AbortSignal.timeout(1000), deadlineMs: Date.now() + 1000 }
    expect(classifyPreDispatchFailure({ kind }, budget)).toBe(expected)
  })

  it('preserves sanitized redirect and quota diagnostics', () => {
    expect(describeDeliveryTransport({ kind: 'http_failure', status: 302, redirected: true })).toMatchObject({
      category: 'http_failure', http: 302, redirected: true, retry_after_seconds: null,
    })
    expect(describeDeliveryTransport({ kind: 'rate_limit', rateLimitSource: 'local', retryAfterSeconds: 2 })).toMatchObject({
      category: 'rate_limit', rate_limit_source: 'local', retry_after_seconds: 2,
    })
  })

  it.each([
    [{ kind: 'malformed_response', status: 200 }, 'unconfirmed'],
    [{ kind: 'http_failure', status: 400, redirected: false }, 'rejected'],
    [{ kind: 'http_failure', status: 400, redirected: true }, 'unconfirmed'],
    [{ kind: 'http_failure', status: 409, redirected: false }, 'unconfirmed'],
    [{ kind: 'http_failure', status: 429, redirected: false }, 'unconfirmed'],
    [{ kind: 'timeout' }, 'unconfirmed'],
  ] satisfies [MutationResult, string][])('classifies a transport outcome without replay', (result, expected) => {
    expect(classifyDelivery('rto', deliveryWire('rto', awb, secret), result, before, after, state).classification)
      .toBe(expected)
  })
})

const cases = [
  ['prepaid', 'COD_NOT_READY', 'payment-mode', '{"mode":"prepaid"}'],
  ['rto', 'CUSTOMER_REFUSED', 'rto', '{"reason":"customer_refused_delivery"}'],
  ['opt-out', 'CUSTOMER_NOT_REACHABLE', 'opt-out', '{}'],
] as const

describe('phase3 delivery probes', () => {
  it.each(cases)('runs %s offline without an external request', async sample => {
    const result = await probe(['--offline', '--case', sample], async () => { throw Error('unexpected network') })
    expect(result).toMatchObject({ ok: true, offline: true, classification: 'confirmed',
      before: { payment_mode_category: 'cod' },
      after: { payment_mode_category: sample === 'prepaid' ? 'prepaid' : 'cod' } })
  })

  it.each(cases)('confines the %s probe to a fresh, scoped mutation and sanitizes discovery output',
    async (sample, reason, endpoint, body) => {
      const paths: string[] = []
      const ndr = { awb, ndr_id: 'OPAQUE-NDR-SENTINEL', reason_code: reason, attempted_at: '2026-12-24T00:00:00Z' }
      let posted = false
      let mutationKey: string | null = null
      const event = { prepaid: 'payment_mode_changed', rto: 'rto_initiated', 'opt-out': 'opted_out' }[sample]
      const undisclosed = 'https://example.invalid/PAYMENT-SENTINEL'
      const request: typeof fetch = async (url, init) => {
        const { origin, pathname, searchParams } = new URL(String(url))
        paths.push(pathname)
        expect(origin).toBe('https://d2fx6o52qv8n2b.cloudfront.net')
        expect(init?.redirect).toBe('error')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret)
        if (pathname === '/v1/sandbox/ndr') {
          expect(JSON.parse(String(init?.body)).reason_code).toBe(reason)
          return Response.json(ndr, { status: 201 })
        }
        if (pathname === '/v1/ndr') {
          expect(searchParams.get('awb')).toBe(awb)
          return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
        }
        if (pathname.endsWith('/' + endpoint)) {
          expect(init?.method).toBe('POST')
          expect(init?.body).toBe(body)
          mutationKey = new Headers(init?.headers).get('idempotency-key')
          expect(mutationKey).toMatch(/^[a-f0-9-]{36}$/u)
          expect(posted).toBe(false)
          posted = true
          return Response.json({ awb, status: 'UNDOCUMENTED-SENTINEL', unknownFieldSentinel: undisclosed,
            data: { outcome: 'queued', unknownNestedField: undisclosed } })
        }
        expect(init?.method).toBe('GET')
        return Response.json({ awb, payment_mode: posted && sample === 'prepaid' ? 'prepaid' : 'cod', extra: undisclosed,
          timeline: [{ event: 'TIMELINE_SENTINEL' }, ...(posted ? [{ event, idempotency_key: mutationKey }] : [])] })
      }
      const result = await probe(['--sandbox', '--case', sample, '--allow-write'], request, createTmsReliability(), secret)
      expect(result).toMatchObject({ ok: false, offline: false, tenant_fixture_matches: true,
        classification: 'unconfirmed', missing: 'verified_exact_effect', receipt: {
          awb_matches: true, status: 'unrecognized', fields: { awb: 'string' }, additional_field_count: 2,
          pending: true, nested_fields: { data: { fields: { outcome: 'string' }, outcome: 'pending' } },
        }, payment_mode_transition: sample === 'prepaid' ? 'cod_to_prepaid' : null,
        after_evidence: { timeline: { applied: 1, matching_key_applied: 1, unknown: 1 } },
        timeline_evidence_delta: { applied_delta: 1, matching_key_applied_delta: 1 } })
      expect(paths).toEqual(['/v1/sandbox/ndr', '/v1/ndr', '/v1/shipments/' + awb,
        '/v1/shipments/' + awb + '/' + endpoint, '/v1/shipments/' + awb])
      expect(JSON.stringify(result)).not.toMatch(/SENTINEL|unknownField|unknownNestedField/u)
      expect(JSON.stringify(result)).not.toContain(mutationKey)
    })

  it.each(['different_ndr', 'different_baseline', 'baseline_500', 'baseline_already_returning', 'lost_response', 'mutation_429'])('fences or observes %s without a replay', async mode => {
    const calls: string[] = []
    const ndr = { awb, ndr_id: 'local-fixture', reason_code: 'CUSTOMER_REFUSED', attempted_at: '2026-12-24T00:00:00Z' }
    const request: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      calls.push(path)
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr,
        ndr_id: mode === 'different_ndr' ? 'other-fixture' : ndr.ndr_id, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        if (mode === 'mutation_429') return new Response('', { status: 429, headers: { 'Retry-After': '20' } })
        throw Error('Synthetic lost response')
      }
      if (mode === 'baseline_500') return new Response('', { status: 500 })
      return Response.json({ awb: mode === 'different_baseline' ? 'other-awb' : awb,
        status: mode === 'baseline_already_returning' ? 'rto_initiated' : 'open' })
    }
    const result = await probe(['--sandbox', '--case', 'rto', '--allow-write'], request,
      createTmsReliability({ sleep: async () => true }), secret)
    expect(result.ok).toBe(false)
    expect(calls.filter(path => path.endsWith('/rto'))).toHaveLength(mode === 'lost_response' || mode === 'mutation_429' ? 1 : 0)
    expect(calls.filter(path => path.endsWith('/' + awb))).toHaveLength(
      mode === 'lost_response' ? 2 : mode === 'different_ndr' ? 0 : mode === 'baseline_500' ? 3 : 1,
    )
    if (mode === 'mutation_429') expect(result).toMatchObject({ classification: 'unconfirmed',
      mutation_result: { rate_limit_source: 'upstream', retry_after_seconds: 20, redirected: false },
      after_result: { category: 'skipped_rate_limit' } })
    if (mode === 'baseline_500') expect(result).toMatchObject({ before_result: { http: 500 },
      missing: 'matching_eligible_baseline' })
  })

  it.each([
    ['--sandbox', '--case', 'prepaid'], ['--sandbox', '--case', 'rto', '--allow-write', '--awb=existing'],
    ['--sandbox', '--case', 'opt-out', '--allow-write', '--origin=https://example.invalid'],
    ['--offline', '--case', 'address'], ['--sandbox', '--case', 'unknown', '--allow-write'],
  ])('rejects invalid options before reading the fixture or provider', async (...args) => {
    let calls = 0
    const result = await probe(args, async () => { calls++; throw Error('Unexpected request') }, createTmsReliability(), secret)
    expect(result).toEqual({ ok: false, failure: 'options' })
    expect(calls).toBe(0)
  })

  it('recovers from transient GET failures on NDR lookup, baseline and read-back without replaying POSTs', async () => {
    const ndr = { awb, ndr_id: 'fixture', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-24T00:00:00Z' }
    let ndrCalls = 0
    let getCalls = 0
    let fixturePosts = 0
    let mutationPosts = 0
    const request: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') {
        fixturePosts++
        return Response.json(ndr, { status: 201 })
      }
      if (path === '/v1/ndr') {
        ndrCalls++
        if (ndrCalls === 1) return new Response('', { status: 503 })
        return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      }
      if (init?.method === 'POST') {
        mutationPosts++
        return Response.json({ awb, status: 'opted_out' })
      }
      getCalls++
      if (getCalls === 1 || getCalls === 3) return new Response('', { status: 500 })
      return Response.json({ awb, status: 'open', opted_out: mutationPosts === 1,
        timeline: mutationPosts === 1 ? [{ event: 'opted_out' }] : [] })
    }
    const result = await probe(['--sandbox', '--case', 'opt-out', '--allow-write'], request,
      createTmsReliability({ sleep: async () => true }), secret)
    expect(ndrCalls).toBe(2)
    expect(getCalls).toBe(4)
    expect(fixturePosts).toBe(1)
    expect(mutationPosts).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      tenant_fixture_matches: true,
      classification: 'unconfirmed',
      after_result: { category: 'ok', http: 200 },
      contract_discovery: { diagnostic_only: true, opt_out_signals: { suppression_observed: true } },
    })
  })

  it.each([401, 403, 302, 429] as const)('stops immediately without retrying GET HTTP %i during probe lookup', async status => {
    let ndrCalls = 0
    let mutationPosts = 0
    const ndr = { awb, ndr_id: 'fixture', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-24T00:00:00Z' }
    const request: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') {
        ndrCalls++
        if (status === 302) return Response.redirect('https://example.invalid/redirect', 302)
        return new Response('', { status, headers: status === 429 ? { 'Retry-After': '30' } : undefined })
      }
      if (init?.method === 'POST') mutationPosts++
      return Response.json({ awb })
    }
    const result = await probe(['--sandbox', '--case', 'opt-out', '--allow-write'], request,
      createTmsReliability({ sleep: async () => true }), secret)
    expect(ndrCalls).toBe(1)
    expect(mutationPosts).toBe(0)
    expect(result).toMatchObject({
      ok: false,
      missing: 'matching_open_ndr',
      lookup_category: status === 401 || status === 403 ? 'authentication' : status === 429 ? 'rate_limit' : 'unavailable',
    })
  })
})
