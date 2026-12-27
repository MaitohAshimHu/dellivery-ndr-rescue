import { parseAddress, addressCopy, matchesConfirmation } from '../server/address.ts'
import { addressStatusCategory, createAddressClient, decodeAddress, decodePinResponse,
  describeAddressReceipt, describeAddressShipment, describeBaselineAddress, freezeAddress, snapshotMatches } from '../server/tms/address.ts'
import { probe, pinCandidates } from '../scripts/phase3-probe.ts'
import { expect, it, vi } from 'vitest'
import { createTmsReliability } from '../server/tms/reliability.ts'

it('corrects only the rejected PIN and binds confirmation to the current address', async () => {
  const pins: string[] = []
  let posts = 0
  const client = createAddressClient(async (url, init) => {
    if (init?.method === 'GET') {
      const pincode = String(url).slice(-6)
      pins.push(pincode)
      return Response.json({ pincode, serviceable: pincode === '222222' })
    }
    posts++
    return Response.json({ updated: true, awb: 'fixture', address: JSON.parse(String(init?.body)),
      idempotency_key: new Headers(init?.headers).get('idempotency-key') })
  }, createTmsReliability())
  const budget = { signal: new AbortController().signal, deadlineMs: Date.now() + 5000 }
  const first = parseAddress('Line: 12 Test Lane; Landmark: Fixture Gate; City: Testville; PIN: 111111', {})
  expect(await client.check('synthetic', first!.pin!, budget)).toBe('unserviceable')
  const next = { ...first, ...parseAddress('222222', first!) }
  expect(next).toEqual({ line: '12 Test Lane', landmark: 'Fixture Gate', city: 'Testville', pin: '222222' })
  expect(await client.check('synthetic', next.pin!, budget)).toBe('serviceable')
  expect(matchesConfirmation('yes', 3)).toBe(false)
  expect(matchesConfirmation('confirm #2', 3)).toBe(false)
  expect(matchesConfirmation('confirm #3', 3)).toBe(true)
  expect(posts).toBe(0)
  const wire = decodeAddress(freezeAddress('fixture', next, 'identity'))
  const authorize = async () => posts ? null : { ...wire, idempotencyKey: crypto.randomUUID() }
  expect(await client.write('synthetic', authorize, budget)).toBe('confirmed')
  await client.write('synthetic', authorize, budget)
  expect(posts).toBe(1)
  expect(pins).toEqual(['111111', '222222'])
})

const budget = () => ({ signal: new AbortController().signal, deadlineMs: Date.now() + 5000 })
const live = ['--sandbox', '--case', 'address', '--allow-write']
it.each([
  'Line: Lake Road; PIN: 123456; PIN: 654321', 'PIN: 012345', 'PIN: 123456 234567',
  'City: Town\u0000', 'City: A\u202eB', 'Line: OTP 4567', 'Phone: 123456',
  'Line: Gate +91 98765 43210', 'City: A; City: B', 'City: Town PIN 111111', 'Line: ' + 'a'.repeat(513),
])('rejects malformed or conflicting input without lookup %#', text => {
  expect(parseAddress(text, {})).toBeNull()
})

it.each([
  ['en', 'Line: 12/B Test St; Landmark: A & B; City: Town; PIN: 123456'],
  ['hinglish', 'Ghar: 12/B Test St; Nishani: Gate; Shehar: Town; PIN: 123456'],
  ['hi', 'पता: १२ रोड; लैंडमार्क: गेट; शहर: दिल्ली; पिन: 123456'],
  ['ta', 'முகவரி: 12 தெரு; அடையாளம்: பள்ளி; நகரம்: சென்னை; பின்: 123456'],
])('collects labeled fields and renders the current marker in %s', (language, text) => {
  const draft = parseAddress(text, {})
  expect(draft?.pin).toBe('123456')
  expect(Object.keys(draft!)).toHaveLength(4)
  expect(addressCopy(language).prompt(draft!, 4)).toContain('#4')
})

it.each([401, 403, 404, 429, 500, 503, 302, 204])('treats HTTP %i as unavailable', async status => {
  const request = vi.fn(async () => new Response(null, { status }))
  const client = createAddressClient(request, createTmsReliability({ sleep: async () => true }))
  expect(await client.check('fixture', '111111', budget())).toBe('unavailable')
  expect(request).toHaveBeenCalledTimes(status === 500 || status === 503 ? 3 : 1)
})

const pinSuccess = () => Response.json({ pincode: '111111', serviceable: true, extra: 'PRIVATE_SENTINEL' })

it.each([500, 502, 503, 504, 'transport'] as const)('recovers a transient PIN GET failure (%s)', async failure => {
  const request = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    if (failure === 'transport') throw Error('PRIVATE_SENTINEL')
    return new Response(null, { status: failure })
  }).mockResolvedValueOnce(pinSuccess())
  const reportPin = vi.fn()
  const client = createAddressClient(request, createTmsReliability({ sleep: async () => true }), { reportPin })
  expect(await client.check('fixture', '111111', budget(), true)).toBe('serviceable')
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET'])
  expect(reportPin).not.toHaveBeenCalled()
})

it('readmits each PIN attempt and backs off twice before success', async () => {
  const trace: string[] = []
  const transport = createTmsReliability({
    random: () => 0.5,
    sleep: async ms => { trace.push(String(ms)); return true },
    limiter: {
      tryAcquire: () => { trace.push('admit'); return { kind: 'admitted' } },
      imposeCooldown: () => { throw Error('Unexpected cooldown') },
    },
  })
  let calls = 0
  const client = createAddressClient(async () => {
    trace.push('GET')
    return ++calls === 3 ? pinSuccess() : new Response(null, { status: 502 })
  }, transport)
  expect(await client.check('fixture', '111111', budget())).toBe('serviceable')
  expect(trace).toEqual(['admit', 'GET', '300', 'admit', 'GET', '600', 'admit', 'GET'])
})

it('retries a PIN attempt timeout within the same turn and keeps the finalization reserve', async () => {
  vi.useFakeTimers()
  try {
    const request = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    const client = createAddressClient(request, createTmsReliability({ random: () => 0.5 }))
    const pending = client.check('fixture', '111111', budget())
    await vi.advanceTimersByTimeAsync(4299)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(450)
    expect(request.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    expect(await pending).toBe('unavailable')
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['deadline', 'cancel'] as const)('stops PIN retries on %s during backoff', async mode => {
  let elapsed = 0
  const controller = new AbortController()
  const sleep = vi.fn(async () => {
    if (mode === 'cancel') controller.abort()
    else elapsed = 5000
    return true
  })
  const request = vi.fn(async () => new Response(null, { status: 503 }))
  const client = createAddressClient(request, createTmsReliability({ now: () => elapsed, sleep }))
  expect(await client.check('fixture', '111111', { ...budget(), signal: controller.signal })).toBe('unavailable')
  expect(sleep).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
})

it.each([true, false])('stops on PIN 429 and coordinates cooldown (Retry-After present: %s)', async supplied => {
  const imposeCooldown = vi.fn()
  const transport = createTmsReliability({
    random: () => 0.5,
    limiter: { tryAcquire: () => ({ kind: 'admitted' }), imposeCooldown },
  })
  const request = vi.fn(async () => new Response(null, {
    status: 429, headers: supplied ? { 'Retry-After': '2' } : {},
  }))
  expect(await createAddressClient(request, transport).check('fixture', '111111', budget())).toBe('unavailable')
  expect(request).toHaveBeenCalledTimes(1)
  expect(imposeCooldown).toHaveBeenCalledExactlyOnceWith(expect.any(String), supplied ? 2000 : 300)
})

it.each(['status', 'outcome'])('checks both directions of exact PIN serviceability in %s', async field => {
  for (const token of ['unserviceable', 'un_serviceable', 'un-serviceable', 'unServiceable', 'un.serviceable',
    'UN  SERVICEABLE', 'un_serviceable!', 'not_serviceable', 'not_serviceable!', 'notServiceable', 'not.serviceable',
    'not-serviceable', 'NOT  SERVICEABLE', ' NOT-SERVICEABLE ', ' Not  Serviceable ',
    'non_serviceable', 'nonServiceable', 'non-serviceable', 'nonserviceable']) {
    const negative = { pincode: '111111', serviceable: false, [field]: token }
    expect(decodePinResponse(negative, '111111')).toBe('unserviceable')
    const request = vi.fn(async () => Response.json({ ...negative, serviceable: true }))
    const client = createAddressClient(request, createTmsReliability())
    expect(await client.check('fixture', '111111', budget())).toBe('unavailable')
    expect(request).toHaveBeenCalledTimes(1)
  }
  const negative = { pincode: '111111', serviceable: false }
  expect(decodePinResponse({ ...negative, [field]: ' SERVICEABLE ' }, '111111')).toBe('unavailable')
  expect(decodePinResponse({ ...negative, [field]: 'serviceable!' }, '111111')).toBe('unavailable')
  expect(decodePinResponse({ ...negative, [field]: 'ok' }, '111111')).toBe('unserviceable')
  expect(decodePinResponse({ ...negative, [field]: 'unknown_serviceable' }, '111111')).toBe('unserviceable')
})

it('treats explicit PIN rejection, recognized redirects and contradictory signals as terminal', async () => {
  const redirected = new Response(null, { status: 503 })
  Object.defineProperty(redirected, 'redirected', { value: true })
  for (const [response, expected] of [
    [redirected, 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: false }), 'unserviceable'],
    [Response.json({ pincode: '111111', serviceable: true, status: 'serviceable', outcome: 'unserviceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: true, status: 'serviceable', outcome: 'un_serviceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: true, status: 'serviceable', outcome: 'notServiceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: true, status: 'not.serviceable', outcome: 'serviceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: false, status: 'not_serviceable', outcome: 'serviceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: false, status: 'un_serviceable', outcome: 'serviceable' }), 'unavailable'],
    [Response.json({ pincode: '111111', serviceable: false, status: 'nonServiceable', outcome: 'SERVICEABLE' }), 'unavailable'],
  ] as const) {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response).mockResolvedValueOnce(pinSuccess())
    expect(await createAddressClient(request, createTmsReliability()).check('fixture', '111111', budget())).toBe(expected)
    expect(request).toHaveBeenCalledTimes(1)
  }
})

it.each([{ serviceable: false }, { pincode: '111111', serviceable: true, pending: true },
  { pincode: '222222', serviceable: false }, { pincode: '111111', serviceable: 'false' }])(
  'fails closed on ambiguous serviceability %#', async value => {
    const client = createAddressClient(async () => Response.json(value), createTmsReliability())
    expect(await client.check('fixture', '111111', budget())).toBe('unavailable')
  })

it('skips admission for malformed PIN and expired budget', async () => {
  let calls = 0
  const client = createAddressClient(async () => {
    calls++
    return Response.json({})
  }, createTmsReliability())
  await client.check('fixture', '012345', budget())
  await client.check('fixture', '123456', { ...budget(), remainingMs: () => 0 })
  expect(calls).toBe(0)
})

it.each([
  [new Response('PRIVATE_SENTINEL', { status: 429, headers: { 'Retry-After': '5' } }), 'http_failure', 429],
  [new Response('PRIVATE_SENTINEL', { status: 401 }), 'http_failure', 401],
  [new Response('PRIVATE_SENTINEL'), 'malformed_response', 200],
  [Response.json({ pincode: 111111, serviceable: true }), 'invalid_pincode', 200],
  [Response.json({ pincode: '111111', serviceable: 'PRIVATE_SENTINEL' }), 'invalid_serviceability', 200],
  [Response.json({ pincode: '222222', serviceable: true }), 'pincode_mismatch', 200],
  [Response.json({ pincode: '111111', serviceable: true, error: 'PRIVATE_SENTINEL' }), 'conflicting_response', 200],
  [null, 'unavailable', undefined],
] as const)('reports only bounded confirmation PIN failure evidence %#', async (response, reason, status) => {
  const reportPin = vi.fn()
  const request = vi.fn(async () => {
    if (!response) throw Error('PRIVATE_SENTINEL')
    return response
  })
  const client = createAddressClient(request, createTmsReliability({ sleep: async () => true }), { reportPin })
  expect(await client.check('KEY_SENTINEL', '111111', budget(), true)).toBe('unavailable')
  expect(request).toHaveBeenCalledTimes(response === null ? 3 : 1)
  expect(reportPin.mock.calls).toEqual([['address_pin_confirmation', reason, status, {
    request_started: true, ...(status === 429 ? { retry_after_present: true, cooldown_failed: false } : {}),
  }]])
})

it('distinguishes PIN budget, admission and quota coordination failures before fetch', async () => {
  const reportPin = vi.fn()
  const request = vi.fn<typeof fetch>()
  const transport = createTmsReliability()
  vi.spyOn(transport, 'readPin')
    .mockResolvedValueOnce({ kind: 'rate_limit', rateLimitSource: 'local' })
    .mockResolvedValueOnce({ kind: 'rate_limit', rateLimitSource: 'upstream' })
    .mockResolvedValueOnce({ kind: 'missing_configuration', variables: ['PRIVATE_SENTINEL'] })
    .mockResolvedValueOnce({ kind: 'quota_coordination_unavailable' })
    .mockResolvedValueOnce({ kind: 'timeout' })
    .mockResolvedValueOnce({ kind: 'cancelled' })
  const client = createAddressClient(request, transport, { reportPin })
  for (const reason of ['deadline_reserve', 'local_rate_limit', 'upstream_cooldown', 'missing_configuration',
    'quota_coordination_unavailable', 'timeout', 'cancelled']) {
    const time = reason === 'deadline_reserve' ? { ...budget(), remainingMs: () => 250 } : budget()
    expect(await client.check('KEY_SENTINEL', '111111', time)).toBe('unavailable')
    expect(reportPin.mock.calls).toEqual([['address_pin_proposal', reason, undefined, { request_started: false }]])
    reportPin.mockClear()
  }
  expect(request).not.toHaveBeenCalled()
})

it('runs offline by default and rejects partial approvals and supplied targets before transport', async () => {
  let calls = 0
  const request = async () => { calls++; return Response.json({}) }
  expect((await probe([], request)).ok).toBe(true)
  for (const args of [['--sandbox'], ['--allow-write'], live.slice(0, 3), [...live, '--awb=x'], [...live, '--sandbox']])
    expect((await probe(args, request, createTmsReliability(), 'fixture')).ok).toBe(false)
  expect(calls).toBe(0)
})

it('withholds probe writes without a correlated PIN and never prints provider values', async () => {
  let writes = 0
  const result = await probe(live, async (_, init) => {
    if (init?.method === 'POST') writes++
    return Response.json({ serviceable: true, phone: 'PHONE_SENTINEL', address: 'ADDRESS_SENTINEL' })
  }, createTmsReliability(), 'KEY_SENTINEL')
  expect(result.ok).toBe(false)
  expect(writes).toBe(0)
  expect(JSON.stringify(result)).not.toContain('SENTINEL')
})

it('does not accept fictional probe success', async () => {
  const onPost = vi.fn()
  const body = ({ awb }: { awb: string }) => ({ status: 'success', awb })
  const result = await probe(live, observedProbeFetch({ onPost, addressBody: body, shipmentBody: body }),
    createTmsReliability(), 'fixture')
  expect(onPost).toHaveBeenCalledOnce()
  expect(result).toMatchObject({ ok: false, observed_address_transition: null, receipt_correlated: false })
})

it.each([false, true])('requires exact read-only evidence after a lost write %#', async correlated => {
  const wire = { awb: 'fixture', idempotencyKey: crypto.randomUUID(),
    body: JSON.stringify({ line1: 'Lake Road', landmark: 'Gate', city: 'Testville', pincode: '111111' }) }
  let commits = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      commits++
      throw Error('Response lost')
    }
    return Response.json({ awb: wire.awb, address_update: { awb: wire.awb, updated: true,
      idempotency_key: correlated ? wire.idempotencyKey : crypto.randomUUID(), address: JSON.parse(wire.body) } })
  }, createTmsReliability())
  expect(await client.write('fixture', async () => wire, budget(), async () => true))
    .toBe(correlated ? 'confirmed' : 'unconfirmed')
  expect(commits).toBe(1)
})

it('leaves a timeout after provider commit unconfirmed without a second POST', async () => {
  vi.useFakeTimers()
  try {
    let commits = 0
    const client = createAddressClient(async () => {
      commits++
      return new Promise<Response>(() => {})
    }, createTmsReliability())
    const wire = { awb: 'fixture', idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify({ line1: 'Lake Road', landmark: 'Gate', city: 'Testville', pincode: '111111' }) }
    const outcome = client.write('fixture', async () => wire, budget())
    await vi.advanceTimersByTimeAsync(4001)
    expect(await outcome).toBe('unconfirmed')
    expect(commits).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

const complete = { line: '12 Test Lane', landmark: 'Fixture Gate', city: 'Testville', pin: '222222' }
it.each(['Confirm #3 ', 'Confirm #3.', ' Pakka #3!', 'पुष्टि #3।', 'உறுதி #3.'])(
  'accepts whitespace and final punctuation on the exact marker %#', text => {
    expect(matchesConfirmation(text, 3)).toBe(true)
    expect(matchesConfirmation(text, 2)).toBe(false)
    expect(matchesConfirmation(text + ' change', 3)).toBe(false)
  })

it('trims single fields and PIN replacements', () => {
  expect(parseAddress(' 222222 ', complete)).toEqual({ pin: '222222' })
  expect(parseAddress(' 12 Test Lane ', {})).toEqual({ line: complete.line })
})
it('trims positional addresses', () => {
  expect(parseAddress(' 12 Test Lane, Fixture Gate, Testville, 222222 ', {})).toEqual(complete)
})
it('preserves original script and casing after the language prefix', () => {
  expect(parseAddress('hi: पता: १२ रोड; लैंडमार्क: गेट; शहर: दिल्ली; पिन: 123456', {}))
    .toEqual({ line: '१२ रोड', landmark: 'गेट', city: 'दिल्ली', pin: '123456' })
  expect(parseAddress('English: City: Newtown', complete)).toEqual({ city: 'Newtown' })
})
it('keeps only independent corrections when a partial PIN edit is invalid', () => {
  expect(parseAddress('City: Newtown; PIN: 012345', complete)).toStrictEqual({ city: 'Newtown', pin: undefined })
  expect(parseAddress('City: OTP 4567; PIN: 012345', complete)).toBeNull()
})
it('clarifies unrecognized text for a complete address', () => {
  expect(parseAddress('where is my order?', complete)).toBeNull()
  expect(addressCopy('en').ask(complete)).toMatch(/address/i)
})

function addressWire() {
  return { ...decodeAddress(freezeAddress('fixture', complete, 'identity')), idempotencyKey: crypto.randomUUID() }
}

it.each(['abort', 'expire'])('skips reconciliation after authorization cutoff by %s', async mode => {
  let elapsed = 0
  const controller = new AbortController()
  const transport = createTmsReliability({ now: () => elapsed })
  const read = vi.spyOn(transport, 'readShipment')
  const request = vi.fn(async () => Response.json({}))
  const client = createAddressClient(request, transport)
  const outcome = await client.write('fixture', async () => {
    const wire = addressWire()
    if (mode === 'abort') controller.abort()
    else elapsed = 5000
    return wire
  }, { ...budget(), signal: controller.signal }, async () => true)
  expect(outcome).toBe('unconfirmed')
  expect(read).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('reserves time for dispatch before entering address authorization', async () => {
  const authorize = vi.fn(async () => addressWire())
  const request = vi.fn(async () => Response.json({}))
  const client = createAddressClient(request, createTmsReliability())
  const outcome = await client.write('fixture', authorize, { ...budget(), remainingMs: () => 260 })
  expect(authorize).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(outcome).toBe('deferred')
})

it.each([[400, 'rejected'], [422, 'rejected'], [401, 'unconfirmed'], [403, 'unconfirmed'],
  [201, 'confirmed'], [202, 'unconfirmed']] as const)('classifies address HTTP %i with exact evidence', async (status, expected) => {
  const wire = addressWire()
  const client = createAddressClient(async () => Response.json({ awb: wire.awb, updated: true,
    address: JSON.parse(wire.body), idempotency_key: wire.idempotencyKey }, { status }), createTmsReliability())
  expect(await client.write('fixture', async () => wire, budget())).toBe(expected)
})

it('requires correlated evidence even for accepted HTTP 202', async () => {
  const client = createAddressClient(async () => Response.json({ status: 'pending' }, { status: 202 }), createTmsReliability())
  expect(await client.write('fixture', async () => addressWire(), budget())).toBe('unconfirmed')
})

it('projects wrapped PIN fields without approving the unknown envelope', async () => {
  let calls = 0
  const result = await probe(live, async () => {
    calls++
    return Response.json({ data: { pincode: '600010', serviceable: true, secret_field: 'PRIVATE' } })
  }, createTmsReliability(), 'fixture')
  expect(result).toMatchObject({ ok: false, pin_fields: expect.arrayContaining(['data.pincode', 'data.serviceable']) })
  expect(calls).toBe(1)
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|secret_field|600010/)
})

it('projects nested allowlisted fields from an HTTP 201 probe without accepting a fictional receipt', async () => {
  const result = await probe(live, observedProbeFetch({
    addressStatus: 201,
    addressBody: () => ({ result: { address: { city: 'PRIVATE', secret_field: true } } }),
    shipmentBody: () => ({}),
  }), createTmsReliability(), 'fixture')
  expect(result).toMatchObject({ ok: false, address_http: 201, address_fields: expect.arrayContaining(['result.address.city']) })
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|secret_field/)
})

it.each([
  ['serviceable false', { pincode: '600010', serviceable: false },
    { pincode_type: 'string', serviceable_type: 'boolean', pincode_matches: true, serviceable_true: false, extra_field_count: 0 }],
  ['mismatched pincode', { pincode: '999999', serviceable: true },
    { pincode_type: 'string', serviceable_type: 'boolean', pincode_matches: false, serviceable_true: true, extra_field_count: 0 }],
  ['wrong pincode type', { pincode: 600010, serviceable: true },
    { pincode_type: 'number', serviceable_type: 'boolean', pincode_matches: null, serviceable_true: true, extra_field_count: 0 }],
  ['wrong serviceable type', { pincode: '600010', serviceable: 'true' },
    { pincode_type: 'string', serviceable_type: 'string', pincode_matches: true, serviceable_true: null, extra_field_count: 0 }],
  ['contradictory error field', { pincode: '600010', serviceable: true, error: 'VALUE_SENTINEL' },
    { pincode_type: 'string', serviceable_type: 'boolean', pincode_matches: true, serviceable_true: true, extra_field_count: 1 }],
])('reports sanitized PIN diagnostics without writes for %s', async (_, body, expected) => {
  let posts = 0
  const result = await probe(live, async (_, init) => {
    if (init?.method === 'POST') posts++
    return Response.json(body)
  }, createTmsReliability(), 'KEY_SENTINEL')
  expect(result).toMatchObject({ ok: false, pin_http: 200, missing: 'matching_serviceable_pin', pin_diagnostics: expected })
  expect(posts).toBe(0)
  expect(JSON.stringify(result)).not.toMatch(/600010|999999|SENTINEL/)
})

it('accepts harmless extra PIN metadata in the probe and strips it from the single address write', async () => {
  const fixture = { awb: 'synthetic', ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z' }
  const sentBodies: Record<string, unknown>[] = []
  let address: unknown = baselineAddress
  const result = await probe(live, async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/pincodes/600010') {
      return Response.json({ pincode: '600010', serviceable: true, UNKNOWN_KEY_SENTINEL: 'VALUE_SENTINEL' })
    }
    if (path === '/v1/sandbox/ndr') return Response.json(fixture, { status: 201 })
    if (path === '/v1/ndr') return Response.json({ data: [{ ...fixture, brand: 'test', status: 'open' }], next_page: null })
    if (path === '/v1/shipments/synthetic/address') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      sentBodies.push(body)
      address = body
      return Response.json({ awb: fixture.awb, address, updated: true,
        idempotency_key: new Headers(init?.headers).get('idempotency-key') })
    }
    if (path === '/v1/shipments/synthetic') return Response.json({ awb: fixture.awb, address })
    throw Error('Unexpected request: ' + path)
  }, createTmsReliability(), 'KEY_SENTINEL')

  expect(result).toMatchObject({
    ok: true,
    pin_http: 200,
    pin_diagnostics: {
      pincode_type: 'string', serviceable_type: 'boolean', pincode_matches: true,
      serviceable_true: true, extra_field_count: 1,
    },
    receipt_correlated: true,
    shipment_matches: true,
  })
  expect(sentBodies).toHaveLength(1)
  expect(Object.keys(sentBodies[0]!).sort()).toEqual(['city', 'landmark', 'line1', 'pincode'])
  expect(sentBodies[0]).toMatchObject({ city: 'Chennai', pincode: '600010' })
  expect(JSON.stringify(result)).not.toMatch(/SENTINEL|UNKNOWN_KEY_SENTINEL|600010|Chennai/)
  expect(JSON.stringify(sentBodies)).not.toMatch(/SENTINEL|UNKNOWN_KEY_SENTINEL/)
})

it.each([
  [{ pincode: '600010', serviceable: true, UNKNOWN_KEY_SENTINEL: 'PRIVATE_SENTINEL' }, 'serviceable'],
  [{ pincode: '600010', serviceable: false, UNKNOWN_KEY_SENTINEL: 'PRIVATE_SENTINEL' }, 'unserviceable'],
  [{ pincode: '600010', serviceable: true, error: null, errors: [], pending: false, status: 'ok' }, 'serviceable'],
  [{ pincode: '110001', serviceable: true }, 'unavailable'],
  [{ pincode: 600010, serviceable: true }, 'unavailable'],
  [{ pincode: '600010', serviceable: 'true' }, 'unavailable'],
  [{}, 'unavailable'],
  [{ pincode: '600010' }, 'unavailable'],
  [{ serviceable: true }, 'unavailable'],
  [null, 'unavailable'],
  [undefined, 'unavailable'],
  ['600010', 'unavailable'],
  [[], 'unavailable'],
  [{ pincode: null, serviceable: true }, 'unavailable'],
  [{ pincode: '600010', serviceable: null }, 'unavailable'],
  [{ data: { pincode: '600010', serviceable: true } }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, pending: true }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, ok: false }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, success: false }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, accepted: false }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, error: 'ERROR_SENTINEL' }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, errors: ['ERR'] }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, status: 'error' }, 'unavailable'],
  [{ pincode: '600010', serviceable: true, outcome: 'rejected' }, 'unavailable'],
  [{ pincode: '600010', serviceable: false, error: 'boom' }, 'unavailable'],
] as const)('decodes provider PIN response %# as %s', (body, expected) => {
  expect(decodePinResponse(body, '600010')).toBe(expected)
})

it('writes exactly once via createAddressClient after valid confirmation and ignores extra PIN metadata', async () => {
  const sentBodies: Record<string, unknown>[] = []
  const client = createAddressClient(async (url, init) => {
    if (init?.method === 'GET') {
      const pincode = String(url).slice(-6)
      return Response.json({ pincode, serviceable: true, extra_meta: 'PRIVATE_SENTINEL' })
    }
    const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
    sentBodies.push(parsed)
    return Response.json({ updated: true, awb: 'fixture', address: parsed,
      idempotency_key: new Headers(init?.headers).get('idempotency-key') })
  }, createTmsReliability())
  const chennai = { line: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pin: '600010' }
  expect(await client.check('synthetic', chennai.pin, budget())).toBe('serviceable')
  expect(sentBodies).toHaveLength(0)
  const wire = decodeAddress(freezeAddress('fixture', chennai, 'identity'))
  const authorize = async () => sentBodies.length ? null : { ...wire, idempotencyKey: crypto.randomUUID() }
  expect(await client.write('synthetic', authorize, budget())).toBe('confirmed')
  expect(await client.write('synthetic', authorize, budget())).toBe('deferred')
  expect(sentBodies).toHaveLength(1)
  expect(Object.keys(sentBodies[0]!).sort()).toEqual(['city', 'landmark', 'line1', 'pincode'])
  expect(JSON.stringify(sentBodies)).not.toMatch(/PRIVATE_SENTINEL|extra_meta/)
})

const pinCheck = ['--sandbox', '--case', 'pin-check']
const candidateKeys = ['candidate_index', 'pin_http', 'pincode_type', 'serviceable_type',
  'pincode_matches', 'serviceable_true', 'extra_field_count']

it('stops discovery at six PIN GETs even when the last candidate returns 503', async () => {
  const seen: string[] = []
  const result = await probe(pinCheck, async url => {
    const pincode = new URL(String(url)).pathname.split('/').pop()!
    seen.push(pincode)
    return seen.length === 6 ? new Response(null, { status: 503 }) : Response.json({ pincode, serviceable: false })
  }, createTmsReliability(), 'fixture')
  expect(result).toMatchObject({ ok: false, failure: 'provider_unavailable' })
  expect(seen).toEqual(pinCandidates.map(candidate => candidate.pin))
  expect(seen).toHaveLength(6)
})

it('discovers the first serviceable candidate via GET only, skips unserviceable ones, and stops early', async () => {
  const seen: { method: string; url: string }[] = []
  const transport = createTmsReliability()
  const writeAddress = vi.spyOn(transport, 'writeAddress')
  const createFixture = vi.spyOn(transport, 'createFixture')
  const result = await probe(pinCheck, async (url, init) => {
    const parsed = new URL(String(url))
    seen.push({ method: init?.method ?? 'GET', url: parsed.pathname })
    const pin = parsed.pathname.split('/').pop()!
    if (pin === '110002') return Response.json({ pincode: pin, serviceable: false, UNKNOWN_KEY_SENTINEL: 'VAL_SENTINEL' })
    if (pin === '110003') return Response.json({ pincode: pin, serviceable: true, UNKNOWN_KEY_SENTINEL: 'VAL_SENTINEL' })
    return Response.json({ pincode: pin, serviceable: true })
  }, transport, 'KEY_SENTINEL')

  expect(result).toMatchObject({
    offline: false,
    ok: true,
    found_serviceable: true,
    selected_candidate_index: 1,
    strict_schema_matches: false,
    candidates: [
      { candidate_index: 0, pin_http: 200, pincode_type: 'string', serviceable_type: 'boolean',
        pincode_matches: true, serviceable_true: false, extra_field_count: 1 },
      { candidate_index: 1, pin_http: 200, pincode_type: 'string', serviceable_type: 'boolean',
        pincode_matches: true, serviceable_true: true, extra_field_count: 1 },
    ],
  })
  expect(seen).toEqual([
    { method: 'GET', url: '/v1/pincodes/110002' },
    { method: 'GET', url: '/v1/pincodes/110003' },
  ])
  expect(writeAddress).not.toHaveBeenCalled()
  expect(createFixture).not.toHaveBeenCalled()
  for (const entry of (result as { candidates: Record<string, unknown>[] }).candidates) {
    expect(Object.keys(entry)).toEqual(candidateKeys)
  }
  expect(JSON.stringify(result)).not.toMatch(/SENTINEL|110002|110003|110004|Delhi|Mumbai|Bengaluru|Chennai/)
})

it('reports strict_schema_matches true when a serviceable candidate has no extra fields', async () => {
  const result = await probe(pinCheck, async url => {
    const pin = new URL(String(url)).pathname.split('/').pop()!
    return Response.json({ pincode: pin, serviceable: true })
  }, createTmsReliability(), 'KEY_SENTINEL')
  expect(result).toMatchObject({
    ok: true, found_serviceable: true, selected_candidate_index: 0, strict_schema_matches: true,
  })
})

it('rejects mismatched PINs and string "true", enforces the 6-candidate limit without duplicates', async () => {
  const seen: string[] = []
  const result = await probe(pinCheck, async (url, init) => {
    expect(init?.method).toBe('GET')
    const pin = new URL(String(url)).pathname.split('/').pop()!
    seen.push(pin)
    if (seen.length === 1) return Response.json({ pincode: '999999', serviceable: true })
    if (seen.length === 2) return Response.json({ pincode: pin, serviceable: 'true' })
    return Response.json({ pincode: pin, serviceable: false })
  }, createTmsReliability(), 'KEY_SENTINEL')

  expect(seen).toEqual(pinCandidates.map(c => c.pin))
  expect(seen).toHaveLength(6)
  expect(new Set(seen).size).toBe(6)
  expect(result).toMatchObject({
    offline: false, ok: false, found_serviceable: false, selected_candidate_index: null,
    strict_schema_matches: false, failure: 'no_serviceable_pin',
  })
  const candidates = (result as { candidates: Record<string, unknown>[] }).candidates
  expect(candidates).toHaveLength(6)
  expect(candidates[0]).toMatchObject({
    candidate_index: 0, pin_http: 200, pincode_type: 'string', serviceable_type: 'boolean',
    pincode_matches: false, serviceable_true: true, extra_field_count: 0,
  })
  expect(candidates[1]).toMatchObject({
    candidate_index: 1, pin_http: 200, pincode_type: 'string', serviceable_type: 'string',
    pincode_matches: true, serviceable_true: null, extra_field_count: 0,
  })
  expect(JSON.stringify(result)).not.toMatch(/KEY_SENTINEL|999999|110002|600010/)
})

it.each([
  [401, 'authentication_failure'],
  [403, 'authentication_failure'],
  [429, 'rate_limit'],
  [503, 'provider_unavailable'],
] as const)('stops pin-check immediately on HTTP %i (%s)', async (status, failure) => {
  let calls = 0
  const result = await probe(pinCheck, async () => {
    calls++
    return new Response(null, { status })
  }, createTmsReliability(), 'KEY_SENTINEL')
  expect(calls).toBe(1)
  expect(result).toMatchObject({
    offline: false, ok: false, found_serviceable: false, selected_candidate_index: null,
    strict_schema_matches: false, failure,
    candidates: [{
      candidate_index: 0, pin_http: status, pincode_type: 'missing', serviceable_type: 'missing',
      pincode_matches: null, serviceable_true: null, extra_field_count: 0,
    }],
  })
  expect(JSON.stringify(result)).not.toMatch(/KEY_SENTINEL/)
})

it('rejects extra arguments on pin-check including --allow-write before transport', async () => {
  let calls = 0
  const request = async () => { calls++; return Response.json({}) }
  for (const args of [
    [...pinCheck, '--allow-write'],
    [...pinCheck, '--awb=x'],
    [...pinCheck, '--url=https://example.invalid'],
  ]) {
    expect((await probe(args, request, createTmsReliability(), 'KEY_SENTINEL'))).toEqual({ ok: false, failure: 'options' })
  }
  expect(calls).toBe(0)
})

function observedProbeFetch(options: {
  addressStatus?: number
  addressBody: (ctx: { awb: string; address: Record<string, unknown>; idempotencyKey: string | null }) => unknown
  shipmentStatus?: number
  shipmentBody: (ctx: { awb: string; address: Record<string, unknown>; idempotencyKey: string | null }) => unknown
  onPost?: () => void
  onGetShipment?: () => void
  fixtureAwb?: string
  extraPinMeta?: Record<string, unknown>
  baselineBody?: unknown
}): typeof fetch {
  const awb = options.fixtureAwb ?? 'synthetic'
  const fixture = { awb, ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z' }
  let savedAddress: Record<string, unknown> = {}
  let savedKey: string | null = null
  return async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/pincodes/600010') {
      return Response.json({ pincode: '600010', serviceable: true, ...(options.extraPinMeta ?? { meta: 'PIN_META_SENTINEL' }) })
    }
    if (path === '/v1/sandbox/ndr') return Response.json(fixture, { status: 201 })
    if (path === '/v1/ndr') return Response.json({ data: [{ ...fixture, brand: 'test', status: 'open' }], next_page: null })
    if (path === `/v1/shipments/${encodeURIComponent(awb)}/address`) {
      options.onPost?.()
      savedAddress = JSON.parse(String(init?.body)) as Record<string, unknown>
      savedKey = new Headers(init?.headers).get('idempotency-key')
      return Response.json(options.addressBody({ awb, address: savedAddress, idempotencyKey: savedKey }),
        { status: options.addressStatus ?? 200 })
    }
    if (path === `/v1/shipments/${encodeURIComponent(awb)}`) {
      options.onGetShipment?.()
      if (!savedKey) return Response.json(options.baselineBody ?? { awb, address: baselineAddress })
      return Response.json(options.shipmentBody({ awb, address: savedAddress, idempotencyKey: savedKey }),
        { status: options.shipmentStatus ?? 200 })
    }
    throw Error('Unexpected probe request: ' + path)
  }
}

const baselineAddress = { line1: 'BASELINE_SENTINEL', landmark: 'Test Gate', city: 'Chennai', pincode: '600010' }

it.each([
  { awb: 'unrelated', address: baselineAddress },
  { awb: 'synthetic', address: { pincode: '600010' } },
  { awb: 'synthetic', address: { ...baselineAddress, line1: '12 Synthetic Lane' } },
])('requires a comparable, different address on the matching shipment before mutation', async baselineBody => {
  const onPost = vi.fn()
  const result = await probe(live, observedProbeFetch({
    baselineBody, onPost, addressBody: () => ({}), shipmentBody: () => ({}),
  }), createTmsReliability(), 'KEY_SENTINEL')
  expect(result).toMatchObject({ ok: false, missing: 'matching_eligible_baseline' })
  expect(onPost).not.toHaveBeenCalled()
  expect(JSON.stringify(result)).not.toMatch(/SENTINEL|600010|Synthetic Lane/u)
})

it('skips the address read-back after a mutation hits upstream quota', async () => {
  const onPost = vi.fn()
  const onGetShipment = vi.fn()
  const result = await probe(live, observedProbeFetch({
    onPost, onGetShipment, addressStatus: 429, addressBody: () => ({}), shipmentBody: () => ({}),
  }), createTmsReliability(), 'fixture')
  expect(result).toMatchObject({ ok: false, after_result: { category: 'skipped_rate_limit' } })
  expect(onPost).toHaveBeenCalledOnce()
  expect(onGetShipment).toHaveBeenCalledOnce()
})

function addressPayload(override: Record<string, unknown> = {}) {
  return { line1: complete.line, landmark: complete.landmark, city: complete.city, pincode: complete.pin, ...override }
}

it('confirms the observed address response shape only with explicit positive status and matching read-back', async () => {
  const wire = addressWire()
  const reordered = { pincode: complete.pin, city: complete.city, landmark: complete.landmark, line1: complete.line }
  let posts = 0
  let gets = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json({ awb: wire.awb, address: reordered, status: 'updated', extra: 'META_SENTINEL' })
    }
    gets++
    return Response.json({ awb: wire.awb, address: reordered, status: 'open', extra: 'GET_META_SENTINEL' })
  }, createTmsReliability())
  expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('confirmed')
  expect(posts).toBe(1)
  expect(gets).toBe(1)
})

it('reports observed positive shape in probe with honest receipt_correlated false when unkeyed and no sentinels', async () => {
  let posts = 0
  let gets = 0
  const result = await probe(live, observedProbeFetch({
    fixtureAwb: 'AWB_SENTINEL',
    onPost: () => { posts++ },
    onGetShipment: () => { gets++ },
    addressBody: ({ awb, address }) => ({ awb, address, status: 'Address Updated', UNKNOWN_SENTINEL: 'VAL_SENTINEL' }),
    shipmentBody: ({ awb, address }) => ({ awb, address, status: 'OPEN_STATUS_SENTINEL', GET_UNKNOWN_SENTINEL: 'VAL2_SENTINEL' }),
  }), createTmsReliability(), 'KEY_SENTINEL')

  expect(result).toMatchObject({
    offline: false,
    ok: true,
    address_http: 200,
    shipment_http: 200,
    receipt_correlated: false,
    shipment_matches: true,
    observed_address_transition: true,
    baseline: { awb_matches: true, address_schema_matches: true, address_matches: false },
    address_diagnostics: {
      awb_matches: true,
      address_matches: true,
      address_field_count: 4,
      extra_field_count: 1,
      status_category: 'positive',
      outcome_category: 'missing',
      has_updated_true: null,
      idempotency_key_matches: null,
      has_conflict: false,
      receipt_kind: 'observed_positive',
    },
    shipment_diagnostics: {
      awb_matches: true,
      address_matches: true,
      address_field_count: 4,
      extra_field_count: 1,
      status_category: 'unrecognized',
      outcome_category: 'missing',
      has_updated_true: null,
      idempotency_key_matches: null,
      has_conflict: false,
      keyed_update_matches: false,
    },
    contract_discovery: {
      diagnostic_only: true,
      shipment_status_vs_outcome: {
        receipt_statuses: { status: 'address_updated' },
        after_statuses: { status: 'unrecognized' },
      },
      address_signals: { update_applied_observed: true },
    },
  })
  expect(posts).toBe(1)
  expect(gets).toBe(2)
  expect(JSON.stringify(result)).not.toMatch(/SENTINEL|600010|Chennai|Synthetic Lane|Test Gate|Address Updated|OPEN_STATUS/)
})

it('fails closed in probe and runtime for unknown, empty, or invalid status even when read-back matches', async () => {
  for (const [status, category] of [
    ['open', 'unrecognized'],
    ['UNKNOWN_STATUS_SENTINEL', 'unrecognized'],
    ['   ', 'empty'],
    [200, 'invalid_type'],
    [null, 'invalid_type'],
    [undefined, 'missing'],
  ] as const) {
    let posts = 0
    const wire = addressWire()
    const client = createAddressClient(async (_, init) => {
      if (init?.method === 'POST') {
        posts++
        const body = status === undefined
          ? { awb: wire.awb, address: addressPayload() }
          : { awb: wire.awb, address: addressPayload(), status }
        return Response.json(body)
      }
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open' })
    }, createTmsReliability())
    expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
    expect(posts).toBe(1)

    let probePosts = 0
    const result = await probe(live, observedProbeFetch({
      onPost: () => { probePosts++ },
      addressBody: ({ awb, address }) => status === undefined ? { awb, address } : { awb, address, status },
      shipmentBody: ({ awb, address }) => ({ awb, address, status: 'open' }),
    }), createTmsReliability(), 'KEY_SENTINEL')
    expect(probePosts).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      receipt_correlated: false,
      shipment_matches: true,
      address_diagnostics: { status_category: category, receipt_kind: 'unconfirmed' },
    })
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL/)
  }
})

it('requires independent GET read-back for unkeyed observed positive responses and fails closed without it', async () => {
  const wire = addressWire()
  let posts = 0
  const client = createAddressClient(async () => {
    posts++
    return Response.json({ awb: wire.awb, address: addressPayload(), status: 'updated' })
  }, createTmsReliability())
  expect(await client.write('synthetic', async () => wire, budget())).toBe('unconfirmed')
  expect(posts).toBe(1)
  expect(await client.write('synthetic', async () => wire, { ...budget(), remainingMs: () => 200 }, async () => true)).toBe('deferred')
  expect(posts).toBe(1)
  expect(await client.write('synthetic', async () => wire, budget(), async () => false)).toBe('unconfirmed')
  expect(posts).toBe(2)
})

it('rejects unkeyed HTTP 202 even with positive status and matching read-back', async () => {
  const wire = addressWire()
  let posts = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'accepted' }, { status: 202 })
    }
    return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open' })
  }, createTmsReliability())
  expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
  expect(posts).toBe(1)
})

it.each([
  ['wrong AWB on POST', () => ({ awb: 'wrong-awb', address: addressPayload(), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['wrong line1 on POST', (awb: string) => ({ awb, address: addressPayload({ line1: '99 Other' }), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['wrong landmark on POST', (awb: string) => ({ awb, address: addressPayload({ landmark: 'Other Gate' }), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['wrong city on POST', (awb: string) => ({ awb, address: addressPayload({ city: 'Other City' }), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['wrong pincode on POST', (awb: string) => ({ awb, address: addressPayload({ pincode: '600011' }), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['missing line1', (awb: string) => { const a: Record<string, unknown> = addressPayload(); delete a.line1; return { awb, address: a, status: 'updated' } },
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['missing landmark', (awb: string) => { const a: Record<string, unknown> = addressPayload(); delete a.landmark; return { awb, address: a, status: 'updated' } },
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['missing city', (awb: string) => { const a: Record<string, unknown> = addressPayload(); delete a.city; return { awb, address: a, status: 'updated' } },
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['missing pincode', (awb: string) => { const a: Record<string, unknown> = addressPayload(); delete a.pincode; return { awb, address: a, status: 'updated' } },
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['empty address object', (awb: string) => ({ awb, address: {}, status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['missing address object', (awb: string) => ({ awb, status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['extra address field', (awb: string) => ({ awb, address: addressPayload({ line2: 'Unit 2' }), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload(), status: 'open' })],
  ['wrong AWB on GET', (awb: string) => ({ awb, address: addressPayload(), status: 'updated' }),
    () => ({ awb: 'wrong-awb', address: addressPayload(), status: 'open' })],
  ['wrong address on GET', (awb: string) => ({ awb, address: addressPayload(), status: 'updated' }),
    (awb: string) => ({ awb, address: addressPayload({ pincode: '600011' }), status: 'open' })],
  ['missing field on GET', (awb: string) => ({ awb, address: addressPayload(), status: 'updated' }),
    (awb: string) => { const a: Record<string, unknown> = addressPayload(); delete a.city; return { awb, address: a, status: 'open' } }],
])('leaves outcome unconfirmed without a second POST for %s', async (_, postBody, getBody) => {
  const wire = addressWire()
  let posts = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json(postBody(wire.awb))
    }
    return Response.json(getBody(wire.awb))
  }, createTmsReliability())
  expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
  expect(posts).toBe(1)
})

it.each([
  ['explicit failed status', { status: 'failed' }],
  ['explicit rejected status', { status: 'rejected' }],
  ['explicit error status', { status: 'error' }],
  ['pending status', { status: 'pending' }],
  ['queued status', { status: 'queued' }],
  ['in_progress status', { status: 'in_progress' }],
  ['processing status', { status: 'processing' }],
  ['requested status', { status: 'requested' }],
  ['pending true flag', { status: 'updated', pending: true }],
  ['pending non-boolean flag', { status: 'updated', pending: 'false' }],
  ['updated false contradiction', { status: 'updated', updated: false }],
  ['updated non-boolean contradiction', { status: 'updated', updated: 'true' }],
  ['ok false contradiction', { status: 'updated', ok: false }],
  ['success false contradiction', { status: 'updated', success: false }],
  ['accepted false contradiction', { status: 'updated', accepted: false }],
  ['error string contradiction', { status: 'updated', error: 'ERROR_SENTINEL' }],
  ['errors array contradiction', { status: 'updated', errors: ['ERR'] }],
  ['outcome rejected contradiction', { status: 'updated', outcome: 'rejected' }],
  ['outcome unknown contradiction', { status: 'updated', outcome: 'other_state' }],
  ['nested data conflict', { status: 'updated', data: { status: 'failed' } }],
  ['nested result pending conflict', { status: 'updated', result: { pending: true } }],
  ['keyed receipt with failed status', { updated: true, status: 'failed', useKey: true }],
  ['keyed receipt with pending status', { updated: true, status: 'pending', useKey: true }],
  ['keyed receipt with unknown status', { updated: true, status: 'open', useKey: true }],
  ['keyed receipt with wrong idempotency_key', { updated: true, status: 'updated', idempotency_key: crypto.randomUUID() }],
  ['observed positive with wrong idempotency_key', { status: 'updated', idempotency_key: crypto.randomUUID() }],
  ['observed positive with null idempotency_key', { status: 'updated', idempotency_key: null }],
  ['observed positive with non-uuid idempotency_key', { status: 'updated', idempotency_key: 'not-a-uuid' }],
])('fails closed on %s without a second POST', async (_, overrides) => {
  const wire = addressWire()
  const { useKey, ...rest } = overrides as Record<string, unknown>
  const body = { awb: wire.awb, address: addressPayload(), ...rest, ...(useKey ? { idempotency_key: wire.idempotencyKey } : {}) }
  let posts = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json(body)
    }
    return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open' })
  }, createTmsReliability())
  expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
  expect(posts).toBe(1)
})

it('fails closed when GET read-back has failure, pending, error, or key mismatch after observed positive POST', async () => {
  for (const getPatch of [
    { status: 'failed' },
    { status: 'pending' },
    { error: 'ERROR_SENTINEL' },
    { pending: true },
    { updated: false },
    { idempotency_key: crypto.randomUUID() },
    { address_update: { awb: 'fixture', address: addressPayload(), updated: true, idempotency_key: crypto.randomUUID() } },
  ]) {
    const wire = addressWire()
    let posts = 0
    const client = createAddressClient(async (_, init) => {
      if (init?.method === 'POST') {
        posts++
        return Response.json({ awb: wire.awb, address: addressPayload(), status: 'updated' })
      }
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open', ...getPatch })
    }, createTmsReliability())
    expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
    expect(posts).toBe(1)
  }
})

it('never treats flat shipment read-back alone as proof of causation after lost or failed POST', async () => {
  for (const mode of ['throw', '500', '401', '403', '200_missing_status'] as const) {
    const wire = addressWire()
    let posts = 0
    let gets = 0
    const client = createAddressClient(async (_, init) => {
      if (init?.method === 'POST') {
        posts++
        if (mode === 'throw') throw Error('connection dropped')
        if (mode === '200_missing_status') return Response.json({ awb: wire.awb, address: addressPayload() })
        return new Response(null, { status: Number(mode) })
      }
      gets++
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'updated' })
    }, createTmsReliability())
    expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('unconfirmed')
    expect(posts).toBe(1)
    expect(gets).toBe(1)
  }
})

it('returns rejected on HTTP 400 and 422 without read-back or replay and handles duplicate confirmation once', async () => {
  for (const status of [400, 422]) {
    const wire = addressWire()
    let posts = 0
    let gets = 0
    const client = createAddressClient(async (_, init) => {
      if (init?.method === 'POST') {
        posts++
        return Response.json({ error: 'invalid' }, { status })
      }
      gets++
      return Response.json({})
    }, createTmsReliability())
    expect(await client.write('synthetic', async () => wire, budget(), async () => true)).toBe('rejected')
    expect(posts).toBe(1)
    expect(gets).toBe(0)
  }

  const wire = addressWire()
  let posts = 0
  const authorize = async () => posts ? null : wire
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'updated' })
    }
    return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open' })
  }, createTmsReliability())
  expect(await client.write('synthetic', authorize, budget(), async () => true)).toBe('confirmed')
  expect(await client.write('synthetic', authorize, budget(), async () => true)).toBe('deferred')
  expect(posts).toBe(1)
})

it('classifies status categories and diagnostics without leaking raw values', () => {
  expect(addressStatusCategory(undefined)).toBe('missing')
  expect(addressStatusCategory(123)).toBe('invalid_type')
  expect(addressStatusCategory('   ')).toBe('empty')
  expect(addressStatusCategory('Address Updated')).toBe('positive')
  expect(addressStatusCategory('FAILED')).toBe('negative')
  expect(addressStatusCategory('In-Progress')).toBe('pending')
  expect(addressStatusCategory('OPEN_SECRET_SENTINEL')).toBe('unrecognized')

  const wire = addressWire()
  const receipt = describeAddressReceipt(
    { awb: wire.awb, address: addressPayload(), status: 'RAW_STATUS_SENTINEL', secret_key: 'SECRET_VAL_SENTINEL' },
    wire, 200,
  )
  expect(receipt).toEqual({
    awb_matches: true, address_matches: true, address_field_count: 4, extra_field_count: 1,
    status_category: 'unrecognized', outcome_category: 'missing', has_updated_true: null,
    idempotency_key_matches: null, has_conflict: true, receipt_kind: 'unconfirmed',
  })
  const shipment = describeAddressShipment(
    { awb: wire.awb, address: addressPayload(), status: 'OPEN_SENTINEL', secret_key: 'SECRET_VAL_SENTINEL' },
    wire,
  )
  expect(shipment).toEqual({
    awb_matches: true, address_schema_matches: true, address_matches: true, address_field_count: 4, extra_field_count: 1,
    status_category: 'unrecognized', outcome_category: 'missing', has_updated_true: null,
    idempotency_key_matches: null, has_conflict: false, keyed_update_matches: false,
  })
  expect(snapshotMatches({ awb: wire.awb, address: addressPayload(), status: 'open' }, wire)).toBe(true)
  expect(snapshotMatches({ awb: wire.awb, address: addressPayload(), status: 'failed' }, wire)).toBe(false)
  expect(JSON.stringify({ receipt, shipment })).not.toMatch(/SENTINEL|secret_key|fixture|222222|Testville/)
})

it('keeps HTTP 200 accepted status unconfirmed even when the shipment already matches', async () => {
  const wire = addressWire()
  let posts = 0
  const client = createAddressClient(async (_, init) => {
    if (init?.method === 'POST') {
      posts++
      return Response.json({ awb: wire.awb, address: addressPayload(), status: 'accepted' })
    }
    return Response.json({ awb: wire.awb, address: addressPayload(), status: 'open' })
  }, createTmsReliability())
  const authorize = async () => posts ? null : wire
  expect(await client.write('synthetic', authorize, budget(), async () => true)).toBe('unconfirmed')
  expect(await client.write('synthetic', authorize, budget(), async () => true)).toBe('deferred')
  expect(posts).toBe(1)
})

it.each([
  'landmark', 'line1', 'city', 'pincode',
] as const)('accepts a legitimate three-field baseline address missing %s without assuming which field is missing', async omitted => {
  const wire = addressWire()
  const partial: Record<string, unknown> = {
    line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010',
  }
  delete partial[omitted]
  const baselineInfo = describeBaselineAddress({ awb: wire.awb, address: partial }, wire)
  expect(baselineInfo).toMatchObject({
    address_present: true,
    address_type: 'object',
    present_field_count: 3,
    missing_field_count: 1,
    invalid_field_count: 0,
    extra_field_count: 0,
    completeness: 'partial_3_of_4',
    known_fields_valid: true,
    differs_from_expected: true,
    eligible: true,
  })
  expect(baselineInfo.fields[omitted]).toEqual({ present: false, type: 'missing', valid: false })

  const postedBodies: Record<string, unknown>[] = []
  let gets = 0
  const result = await probe(live, async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/pincodes/600010') return Response.json({ pincode: '600010', serviceable: true })
    if (path === '/v1/sandbox/ndr') {
      return Response.json({ awb: 'synthetic', ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z' }, { status: 201 })
    }
    if (path === '/v1/ndr') {
      return Response.json({ data: [{ awb: 'synthetic', ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z', brand: 'test', status: 'open' }], next_page: null })
    }
    if (path === '/v1/shipments/synthetic/address') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      postedBodies.push(body)
      return Response.json({ awb: 'synthetic', address: body, updated: true,
        idempotency_key: new Headers(init?.headers).get('idempotency-key') })
    }
    gets++
    return Response.json(gets === 1
      ? { awb: 'synthetic', address: partial, status: 'open' }
      : { awb: 'synthetic', address: postedBodies[0], status: 'open' })
  }, createTmsReliability(), 'KEY_SENTINEL')

  expect(postedBodies).toHaveLength(1)
  expect(Object.keys(postedBodies[0]!).sort()).toEqual(['city', 'landmark', 'line1', 'pincode'])
  expect(result).toMatchObject({
    ok: true,
    receipt_correlated: true,
    shipment_matches: true,
    baseline: { address_schema_matches: false },
    baseline_address: { completeness: 'partial_3_of_4', eligible: true },
    contract_discovery: { diagnostic_only: true },
  })
  expect(JSON.stringify(result)).not.toMatch(/KEY_SENTINEL|600010|Chennai|Synthetic Lane/u)
})

it.each([
  ['missing address', {}, 'missing'],
  ['null address', { address: null }, 'invalid'],
  ['array address', { address: [] }, 'invalid'],
  ['empty address object', { address: {} }, 'too_incomplete'],
  ['two-field address', { address: { line1: 'Old', city: 'Chennai' } }, 'too_incomplete'],
  ['empty line1 string', { address: { line1: '   ', city: 'Chennai', pincode: '600010' } }, 'invalid'],
  ['non-string city', { address: { line1: 'Old', city: 42, pincode: '600010' } }, 'invalid'],
  ['numeric pincode', { address: { line1: 'Old', city: 'Chennai', pincode: 600010 } }, 'invalid'],
  ['invalid pincode string', { address: { line1: 'Old', city: 'Chennai', pincode: '000010' } }, 'invalid'],
  ['control character in field', { address: { line1: 'Old\u0000St', city: 'Chennai', pincode: '600010' } }, 'invalid'],
  ['extra unknown field', { address: { line1: 'Old', city: 'Chennai', pincode: '600010', SECRET_KEY_SENTINEL: 'VAL' } }, 'invalid'],
  ['identical four-field address', { address: addressPayload() }, 'complete_4_of_4'],
] as const)('rejects malformed or non-eligible baseline address: %s', (_, patch, completeness) => {
  const wire = addressWire()
  const info = describeBaselineAddress({ awb: wire.awb, ...patch }, wire)
  expect(info.eligible).toBe(false)
  expect(info.completeness).toBe(completeness)
  expect(JSON.stringify(info)).not.toMatch(/SENTINEL|600010|Chennai|Testville|Old/u)
})

it('still rejects a three-field address in outgoing write and post-mutation verification', async () => {
  const wire = addressWire()
  const partial: Record<string, unknown> = addressPayload()
  delete partial.landmark
  expect(() => freezeAddress('fixture', { line: '12 St', city: 'Chennai', pin: '600010' }, 'id')).toThrow()
  expect(snapshotMatches({ awb: wire.awb, address: partial }, wire)).toBe(false)
  expect(describeAddressReceipt({ awb: wire.awb, address: partial, status: 'updated' }, wire, 200).receipt_kind)
    .toBe('unconfirmed')
})

it('Commit 19B: rejects non-boolean PIN flags, invalid status types, nested envelope conflicts and additional negative statuses', () => {
  const valid = { pincode: '600010', serviceable: true }
  for (const bad of [
    // Non-boolean pending / ok / success / accepted / updated flags.
    { ...valid, pending: 'true' },
    { ...valid, pending: 1 },
    { ...valid, pending: null },
    { ...valid, ok: 'false' },
    { ...valid, success: 0 },
    { ...valid, accepted: null },
    { ...valid, updated: 'no' },
    // Non-string or empty status / outcome.
    { ...valid, status: false },
    { ...valid, status: 0 },
    { ...valid, status: '' },
    { ...valid, outcome: [] },
    { ...valid, outcome: null },
    // Nested envelope conflicts (data / result / shipment, depth <= 2).
    { ...valid, data: { serviceable: false } },
    { ...valid, data: { pincode: '600099' } },
    { ...valid, result: { error: 'unserviceable' } },
    { ...valid, shipment: { status: 'not_serviceable' } },
    { ...valid, data: { result: { serviceable: false } } },
    { ...valid, result: { ok: 'false' } },
    // Additional negative / unavailable statuses.
    { ...valid, status: 'not_ok' },
    { ...valid, status: 'unavailable' },
    { ...valid, status: 'service_unavailable' },
    { ...valid, status: 'pin_unserviceable' },
    { ...valid, outcome: 'notServiceable' },
    { pincode: '600010', serviceable: false, data: { serviceable: true } },
    { pincode: '600010', serviceable: false, data: { pincode: '600099' } },
  ]) {
    expect(decodePinResponse(bad, '600010'), JSON.stringify(bad)).toBe('unavailable')
  }
  // Consistent nested duplicates and existing valid responses remain accepted.
  expect(decodePinResponse({ ...valid, data: { pincode: '600010', serviceable: true } }, '600010')).toBe('serviceable')
  expect(decodePinResponse({ pincode: '600010', serviceable: false, status: 'ok' }, '600010')).toBe('unserviceable')
  expect(decodePinResponse({ pincode: '600010', serviceable: false, status: 'not_serviceable' }, '600010')).toBe('unserviceable')
  expect(decodePinResponse({ ...valid, error: null, errors: [], pending: false, status: 'ok' }, '600010')).toBe('serviceable')
})

it('keeps incremental fields independent of order and never guesses the city from the locality', () => {
  let draft = {}
  for (const text of ['मेरा पता गलत है।', 'मैं अपना डिलीवरी पता बदलना चाहता हूँ।',
    'Why did my delivery fail, my address is 12 Example Street']) expect(parseAddress(text, draft)).toBeNull()
  for (const text of ['House 42, Example Street, Example Nagar', 'Near Example Library', '110001'])
    draft = { ...draft, ...parseAddress(text, draft) }
  expect(draft).toEqual({ line: 'House 42, Example Street, Example Nagar', landmark: 'Near Example Library', pin: '110001' })
  expect(addressCopy('hi').ask(draft)).toBe('शहर?')
  expect(parseAddress('City: Exampleville', draft)).toEqual({ city: 'Exampleville' })
  expect(parseAddress('My new address is 10 Test Lane', draft)).toEqual({ line: '10 Test Lane' })
  expect(parseAddress('My address is 10 Test Lane 1234567890', draft)).toBeNull()
  expect(parseAddress('House 43, Example Street', draft)).toEqual({ line: 'House 43, Example Street' })
})
