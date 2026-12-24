import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createTmsClient } from '../server/tms/client.ts'
import { decodeAddress, decodePinResponse, describeAddressReceipt, describeAddressShipment, freezeAddress, snapshotMatches } from '../server/tms/address.ts'
import { createTmsReliability, sharedTmsReliability, type ReliableReadResult, type SandboxReliability } from '../server/tms/reliability.ts'
import { sandboxFixtureBody, sandboxFixtureResponse } from '../server/tms/sandbox.ts'
import { classifyDelivery, deliveryRateLimited, deliveryWire, describeDeliveryResponse, describeDeliveryTransport, type DeliveryAction,
  type DeliveryEvidence } from '../server/tms/delivery-actions.ts'
import { isValidApiKey, isValidShipmentAwb } from '../server/tms/request-values.ts'

const sample = { line: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pin: '600010' }
export const pinCandidates = [
  { pin: '110002', city: 'Delhi' },
  { pin: '110003', city: 'Delhi' },
  { pin: '110004', city: 'Delhi' },
  { pin: '400005', city: 'Mumbai' },
  { pin: '560008', city: 'Bengaluru' },
  { pin: sample.pin, city: sample.city },
] as const
const reason = 'ADDRESS_ISSUE'
const fixture = sandboxFixtureResponse.extend({ reason_code: z.literal(reason).optional() })
const known = ['pincode', 'serviceable', 'awb', 'address', 'line1', 'city', 'landmark', 'status', 'updated', 'idempotency_key']
function shape(body: unknown, prefix = '', depth = 0): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return []
  const fields = known.filter(name => Object.hasOwn(body, name)).map(name => prefix + name)
  if (depth < 3) {
    for (const name of ['data', 'result', 'address']) {
      if (Object.hasOwn(body, name))
        fields.push(...shape(Reflect.get(body, name), prefix + name + '.', depth + 1))
    }
  }
  return fields
}

function fieldType(record: object | null, name: string) {
  if (!record || !Object.hasOwn(record, name)) return 'missing'
  const value: unknown = Reflect.get(record, name)
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function pinDiagnostics(body: unknown, expectedPin: string = sample.pin) {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body : null
  const pincode: unknown = record && Object.hasOwn(record, 'pincode') ? Reflect.get(record, 'pincode') : undefined
  const serviceable: unknown = record && Object.hasOwn(record, 'serviceable') ? Reflect.get(record, 'serviceable') : undefined
  const extra_field_count = record ? Object.keys(record).filter(key => key !== 'pincode' && key !== 'serviceable').length : 0
  return {
    pincode_type: fieldType(record, 'pincode'),
    serviceable_type: fieldType(record, 'serviceable'),
    pincode_matches: typeof pincode === 'string' ? pincode === expectedPin : null,
    serviceable_true: typeof serviceable === 'boolean' ? serviceable === true : null,
    extra_field_count,
  }
}

function pinFailureReason(result: ReliableReadResult): 'authentication_failure' | 'rate_limit' | 'provider_unavailable' | null {
  if (result.kind === 'ok') return null
  if (result.kind === 'rate_limit') return 'rate_limit'
  if (result.kind === 'http_failure' && !result.redirected) {
    if (result.status === 401 || result.status === 403) return 'authentication_failure'
    if (result.status === 429) return 'rate_limit'
  }
  return 'provider_unavailable'
}

// Read-only discovery helper: uses transport.readPin (GET /v1/pincodes/{pin}) exclusively.
async function checkPins(request: typeof fetch, transport: SandboxReliability, key: string) {
  const budget = { deadlineMs: Date.now() + 18000, signal: AbortSignal.timeout(18000) }
  const candidates = []
  for (let index = 0; index < pinCandidates.length; index++) {
    const candidate = pinCandidates[index]!
    const result = await transport.readPin(request, key, candidate.pin, budget)
    const body = result.kind === 'ok' ? result.body : null
    const diagnostics = pinDiagnostics(body, candidate.pin)
    candidates.push({ candidate_index: index, pin_http: result.status ?? null, ...diagnostics })
    const failure = pinFailureReason(result)
    if (failure) {
      return { ok: false, found_serviceable: false, selected_candidate_index: null,
        strict_schema_matches: false, failure, candidates }
    }
    if (decodePinResponse(body, candidate.pin) === 'serviceable') {
      const strict_schema_matches = z.strictObject({ pincode: z.literal(candidate.pin), serviceable: z.literal(true) })
        .safeParse(body).success
      return { ok: true, found_serviceable: true, selected_candidate_index: index,
        strict_schema_matches, candidates }
    }
  }
  return { ok: false, found_serviceable: false, selected_candidate_index: null,
    strict_schema_matches: false, failure: 'no_serviceable_pin', candidates }
}

async function run(request: typeof fetch, transport: SandboxReliability, key: string) {
  const budget = { deadlineMs: Date.now() + 18000, signal: AbortSignal.timeout(18000) }
  const pin = await transport.readPin(request, key, sample.pin, budget)
  const body = pin.kind === 'ok' ? pin.body : null
  const observation = { pin_http: pin.status, pin_fields: shape(body), pin_diagnostics: pinDiagnostics(body) }
  // Require an explicit matching positive before even provisioning a fixture.
  if (decodePinResponse(body, sample.pin) !== 'serviceable')
    return { ok: false, ...observation, missing: 'matching_serviceable_pin' }
  const created = await transport.createFixture(request, key, {
    idempotencyKey: randomUUID(), body: sandboxFixtureBody(reason),
  }, budget)
  const fresh = fixture.safeParse(created.kind === 'ok' && created.status === 201 ? created.body : null)
  if (!fresh.success) return { ok: false, ...observation, missing: 'fresh_fixture', fixture_http: created.status }
  const { awb } = fresh.data
  const lookup = await createTmsClient({ fetch: request, reliability: transport, maxAttempts: 1 })
    .lookupNdr({ apiKey: key, awb, ...budget })
  if (lookup.kind !== 'found' || lookup.ndr.ndrId !== fresh.data.ndr_id || lookup.ndr.reasonCode !== reason ||
    lookup.ndr.status.toLowerCase() !== 'open') return { ok: false, ...observation, missing: 'matching_open_ndr' }
  const wire = decodeAddress(freezeAddress(awb, sample, 'probe'))
  const idempotencyKey = randomUUID()
  const sent = { awb, body: wire.body, idempotencyKey }
  const result = await transport.writeAddress(request, key, async () => sent, budget)
  const response = result.kind === 'ok' ? result.body : null
  const address_diagnostics = describeAddressReceipt(response, sent, result.status)
  const evidence = { ...observation, address_http: result.status, address_fields: shape(response), address_diagnostics }
  const read = await transport.readShipment(request, key, awb, { ...budget, maxAttempts: 1 })
  const snapshot = read.kind === 'ok' ? read.body : null
  const shipment_diagnostics = describeAddressShipment(snapshot, sent)
  const correlated = result.kind === 'ok' && address_diagnostics.receipt_kind === 'keyed_confirmed'
  const matched = read.kind === 'ok' && snapshotMatches(snapshot, sent)
  const ok = correlated ? matched : result.kind === 'ok' && address_diagnostics.receipt_kind === 'observed_positive' && matched
  return { ok, ...evidence, shipment_http: read.status, shipment_fields: shape(snapshot), shipment_diagnostics,
    receipt_correlated: correlated, shipment_matches: matched }
}

function offline(): typeof fetch {
  const ndr = { awb: 'fixture', ndr_id: 'local', reason_code: reason, attempted_at: '2026-12-24T00:00:00Z' }
  let address: unknown
  return async (url, init) => {
    switch (new URL(String(url)).pathname) {
      case '/v1/pincodes/600010': return Response.json({ pincode: sample.pin, serviceable: true })
      case '/v1/sandbox/ndr': return Response.json(ndr, { status: 201 })
      case '/v1/ndr': return Response.json({ data: [{ ...ndr, brand: 'fixture', status: 'open' }], next_page: null })
      case '/v1/shipments/fixture/address':
        address = JSON.parse(String(init?.body))
        return Response.json({ awb: ndr.awb, address, updated: true, idempotency_key: new Headers(init?.headers).get('idempotency-key') })
      case '/v1/shipments/fixture': return Response.json({ awb: ndr.awb, address })
      default: throw Error('Unexpected fixture request')
    }
  }
}

const deliveryCases = { prepaid: 'COD_NOT_READY', rto: 'CUSTOMER_REFUSED', 'opt-out': 'CUSTOMER_NOT_REACHABLE' } as const
type DeliveryCase = keyof typeof deliveryCases
const deliveryKinds: Record<DeliveryCase, DeliveryAction> = { prepaid: 'prepaid', rto: 'rto', 'opt-out': 'opt_out' }

function isDeliveryCase(value: string | undefined): value is DeliveryCase {
  return value !== undefined && Object.hasOwn(deliveryCases, value)
}

function statusValue(value: unknown) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'status')) return undefined
  const status: unknown = Reflect.get(value, 'status')
  return typeof status === 'string' && status.trim() !== '' ? status.trim().toLowerCase() : undefined
}

async function runDeliveryProbe(sampleCase: DeliveryCase, request: typeof fetch, transport: SandboxReliability, key: string,
  evidence?: DeliveryEvidence) {
  const budget = { deadlineMs: Date.now() + 20000, signal: AbortSignal.timeout(20000) }
  const reason = deliveryCases[sampleCase]
  const created = await transport.createFixture(request, key, {
    idempotencyKey: randomUUID(), body: sandboxFixtureBody(reason),
  }, budget)
  const fresh = sandboxFixtureResponse.extend({ reason_code: z.literal(reason).optional() })
    .safeParse(created.kind === 'ok' && created.status === 201 ? created.body : null)
  const fixture_result = describeDeliveryTransport(created)
  if (!fresh.success || !isValidShipmentAwb(fresh.data.awb)) return { ok: false, fixture_result, missing: 'fresh_fixture' }
  const { awb } = fresh.data
  const lookup = await createTmsClient({ fetch: request, reliability: transport, maxAttempts: 1 })
    .lookupNdr({ apiKey: key, awb, ...budget })
  const tenant_fixture_matches = lookup.kind === 'found' && lookup.ndr.ndrId === fresh.data.ndr_id &&
    lookup.ndr.reasonCode === reason && lookup.ndr.status.toLowerCase() === 'open'
  const observation = { fixture_result, lookup_category: lookup.kind, tenant_fixture_matches }
  if (!tenant_fixture_matches) return { ok: false, ...observation, missing: 'matching_open_ndr' }
  const before = await transport.readShipment(request, key, awb, { ...budget, maxAttempts: 1 })
  const baseline = describeDeliveryResponse(before.kind === 'ok' ? before.body : null, awb)
  if (before.kind !== 'ok' || baseline.awb_matches !== true || baseline.explicit_rejection || baseline.pending ||
    (sampleCase === 'prepaid' && baseline.prepaid_matches === true))
    return { ok: false, ...observation, before_result: describeDeliveryTransport(before), before: baseline,
      missing: 'matching_eligible_baseline' }
  const kind = deliveryKinds[sampleCase]
  const wire = deliveryWire(kind, awb, randomUUID())
  const result = await transport.writeDelivery(request, key, kind, async () => wire, budget)
  const cooldown = deliveryRateLimited(result)
  const after = cooldown ? { kind: 'cancelled' as const } :
    await transport.readShipment(request, key, awb, { ...budget, maxAttempts: 1, deferRateLimit: true, stopOn429: true })
  const classification = classifyDelivery(kind, wire, result, before, after, evidence)
  const beforeStatus = statusValue(before.body)
  const afterStatus = after.kind === 'ok' ? statusValue(after.body) : undefined
  const status_changed = classification.after.awb_matches === true && beforeStatus && afterStatus ?
    beforeStatus !== afterStatus : null
  return { ok: classification.classification === 'confirmed' && classification.after.awb_matches === true,
    ...observation, before_result: describeDeliveryTransport(before), mutation_result: describeDeliveryTransport(result),
    after_result: cooldown ? { category: 'skipped_rate_limit', http: null } : describeDeliveryTransport(after),
    status_changed, ...classification,
    timeline_count_changed: classification.after.awb_matches === true && classification.before.timeline_count !== null &&
      classification.after.timeline_count !== null ? classification.before.timeline_count !== classification.after.timeline_count : null,
    observable_state_change: classification.observable_state_change ?? status_changed,
    ...(classification.classification === 'unconfirmed' ? { missing: 'verified_exact_effect' } : {}) }
}

function offlineDelivery(sampleCase: DeliveryCase) {
  const ndr = { awb: 'fixture-' + sampleCase, ndr_id: 'offline', reason_code: deliveryCases[sampleCase],
    attempted_at: '2026-12-24T00:00:00Z' }
  let changed = false
  const request: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
    if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'fixture', status: 'open' }], next_page: null })
    if (path === '/v1/shipments/' + ndr.awb)
      return Response.json({ awb: ndr.awb, fixture_effect: changed,
        payment_mode: sampleCase === 'prepaid' && changed ? 'prepaid' : 'cod' })
    const endpoint = sampleCase === 'prepaid' ? 'payment-mode' : sampleCase
    if (path !== '/v1/shipments/' + ndr.awb + '/' + endpoint || init?.method !== 'POST' || changed)
      throw Error('Unexpected synthetic request')
    changed = true
    return Response.json({ awb: ndr.awb })
  }
  const evidence: DeliveryEvidence = {
    state: (_kind, snapshot) => snapshot && typeof snapshot === 'object' && Object.hasOwn(snapshot, 'fixture_effect') ?
      Reflect.get(snapshot, 'fixture_effect') === true : undefined,
  }
  return runDeliveryProbe(sampleCase, request, createTmsReliability(), 'synthetic', evidence)
}

export async function probe(args: string[], request: typeof fetch = fetch, transport = sharedTmsReliability,
  credential?: string) {
  try {
    if (!args.length) return { offline: true, ...await run(offline(), createTmsReliability(), 'synthetic') }
    const pinCheckArgs = ['--sandbox', '--case', 'pin-check']
    if (args.length === pinCheckArgs.length && args.every((arg, i) => arg === pinCheckArgs[i])) {
      const key = credential ?? process.env.TMS_API_KEY
      if (!isValidApiKey(key)) return { ok: false, failure: 'configuration' }
      return { offline: false, ...await checkPins(request, transport, key) }
    }
    const [mode, caseFlag, sampleCase, approval] = args
    if (mode === '--offline' && caseFlag === '--case' && isDeliveryCase(sampleCase) && args.length === 3)
      return { offline: true, ...await offlineDelivery(sampleCase) }
    if (args.length !== 4 || mode !== '--sandbox' || caseFlag !== '--case' || approval !== '--allow-write' ||
      (sampleCase !== 'address' && !isDeliveryCase(sampleCase))) return { ok: false, failure: 'options' }
    const key = credential ?? process.env.TMS_API_KEY
    if (!isValidApiKey(key)) return { ok: false, failure: 'configuration' }
    const result = sampleCase === 'address' ? await run(request, transport, key) :
      await runDeliveryProbe(sampleCase, request, transport, key)
    return { offline: false, ...result }
  } catch {
    return { ok: false, failure: 'unavailable' }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await probe(process.argv.slice(2))
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}
