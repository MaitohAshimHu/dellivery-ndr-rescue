import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { ndrSampleEnvelope } from '../server/tms/contracts.ts'
import { sharedTmsReliability, sleepUntilReady } from '../server/tms/reliability.ts'
import type { MutationResult, ReliableReadResult, SandboxReliability, ShipmentReliability } from '../server/tms/reliability.ts'
import { isValidApiKey, isValidShipmentAwb } from '../server/tms/request-values.ts'
import { deliveryWindow } from '../server/window.ts'
import { slots } from '../shared/contracts.ts'
import { decodeReattempt, freezeReattempt, shipmentTimeline } from '../server/tms/reattempt.ts'
import { describeSandboxReceipt, describeSandboxShipment, isScheduleEvent, sandboxEnum, sandboxEventNames,
  sandboxEvidence, sandboxFixtureBody, sandboxReason, scheduleCount, scheduledEvent } from '../server/tms/sandbox.ts'

const defaultLanguage = 'en'

// These are candidate field names, not a provider response contract.
const envelopes = ['data', 'shipment', 'shipments', 'result', 'results', 'record']
const identifiers = ['awb', 'awb_number']
const containers = new Set([
  ...envelopes, 'items', 'entries', 'records', 'timeline', 'events', 'history', 'tracking', 'tracking_history',
  'tracking_events', 'shipment_timeline', 'shipment_events', 'status_history', 'event_history', 'delivery_attempts', 'attempts',
  'appointment', 'appointments', 'schedule', 'delivery_schedule', 'reattempt', 'reattempts', 'metadata',
])
const statuses = [
  'open', 'closed', 'scheduled', 'rescheduled', 'pending', 'accepted', 'confirmed', 'applied', 'booked',
  scheduledEvent, 'completed', 'success', 'succeeded', 'failed', 'rejected', 'cancelled', 'canceled', 'not_applied',
  'in_progress', 'in_transit', 'out_for_delivery', 'delivered', 'undelivered', 'returned',
]
const enums = new Map<string, readonly string[]>([
  ['type', sandboxEventNames], ['event', sandboxEventNames], ['event_type', sandboxEventNames], ['action', sandboxEventNames],
  ['action_type', sandboxEventNames], ['event_name', sandboxEventNames], ['status', statuses], ['state', statuses], ['outcome', statuses],
  ['shipment_status', statuses], ['delivery_status', statuses],
  ['reason_code', ['customer_not_reachable']], ['slot', slots], ['delivery_slot', slots],
  ['scheduled_slot', slots], ['reattempt_slot', slots],
])
const fields = [
  ...containers, ...identifiers, ...enums.keys(), 'id', 'shipment_id', 'ndr_id', 'event_id', 'action_id',
  'request_id', 'idempotency_key', 'correlation_id', 'reference', 'reference_id', 'note', 'date', 'delivery_date',
  'scheduled_date', 'reattempt_date', 'timestamp', 'occurred_at', 'created_at', 'updated_at', 'attempted_at',
  'scheduled_at', 'scheduled_for', 'appointment_date', 'appointment_slot', 'requested_date', 'requested_slot',
  'external_reference', 'idempotency_token', 'page', 'next_page', 'total', 'per_page', 'language', 'reattempt_id', 'booking_id', 'ok', 'accepted',
  'updated',
]
const allowedFieldSet = new Set(fields)

type Shape = { type: string; classification?: string; count?: number; inspected_count?: number;
  fields?: Record<string, Shape>; items?: Shape[] }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function describeShipment(body: unknown) {
  let remaining = 500

  function describe(value: unknown, depth: number, name?: string): Shape {
    remaining--
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const allowed = name ? enums.get(name) : undefined
    if (allowed && typeof value === 'string') {
      const spelling = sandboxEnum(value)
      return { type, classification: allowed.find(token => token === spelling) ?? 'unrecognized' }
    }
    if (depth >= 8 || (name && !containers.has(name))) return { type }
    if (Array.isArray(value)) {
      const items = new Map<string, Shape>()
      let inspected = 0
      for (const item of value.slice(0, 25)) {
        if (remaining <= 0) break
        const shape = describe(item, depth + 1)
        items.set(JSON.stringify(shape), shape)
        inspected++
      }
      return { type, count: value.length, inspected_count: inspected, items: [...items.values()] }
    }
    if (!object(value)) return { type }
    const projected: Record<string, Shape> = {}
    for (const field of fields) {
      if (remaining <= 0) break
      if (Object.hasOwn(value, field)) projected[field] = describe(value[field], depth + 1, field)
    }
    return { type, fields: projected }
  }

  return describe(body, 0)
}

type Identity = 'match' | 'mismatch' | 'unobserved' | 'unusable' | 'ambiguous'

function shipmentIdentity(body: unknown, awb: string): Identity {
  const observed = new Set<Identity>()
  function visit(value: unknown, depth: number) {
    if (depth >= 8) return
    if (Array.isArray(value)) {
      if (value.length > 1) observed.add('ambiguous')
      else if (value.length === 1) visit(value[0], depth + 1)
    } else if (object(value)) {
      for (const field of identifiers) {
        if (!Object.hasOwn(value, field)) continue
        const identifier = value[field]
        observed.add(!isValidShipmentAwb(identifier) ? 'unusable' : identifier === awb ? 'match' : 'mismatch')
      }
      for (const field of envelopes) {
        if (Object.hasOwn(value, field)) visit(value[field], depth + 1)
      }
    }
  }
  visit(body, 0)
  for (const identity of ['mismatch', 'ambiguous', 'unusable', 'match'] as const) {
    if (observed.has(identity)) return identity
  }
  return 'unobserved'
}

type ReadStatus = { status: ReliableReadResult['kind']; http_status?: number;
  cooldown_error?: 'quota_coordination_unavailable' }
type Summary = {
  sample: Omit<ReadStatus, 'status'> & {
    status: ReadStatus['status'] | 'invalid_credential' | 'not_found' | 'invalid_awb' | 'found'; count?: number
  }
  shipment: Omit<ReadStatus, 'status'> & { status: ReadStatus['status'] | 'not_attempted'; identity?: Identity; schema?: Shape }
}

function status(result: ReliableReadResult): ReadStatus {
  return {
    status: result.kind,
    ...(result.status !== undefined ? { http_status: result.status } : {}),
    ...(result.kind === 'http_failure' && result.cooldownError ? { cooldown_error: result.cooldownError } : {}),
  }
}

const diagnosticRead = () => ({ deadlineMs: Date.now() + 5000, maxAttempts: 1 as const, deferRateLimit: true, stopOn429: true })

export async function inspectShipment(
  apiKey: unknown, request: typeof fetch = fetch, reliability: ShipmentReliability = sharedTmsReliability,
): Promise<Summary> {
  const summary: Summary = { sample: { status: 'invalid_credential' }, shipment: { status: 'not_attempted' } }
  if (!isValidApiKey(apiKey)) return summary

  summary.sample.status = 'unavailable'
  try {
    const open = await reliability.read(request, apiKey, { status: 'open', per_page: '1' }, diagnosticRead())
    summary.sample = status(open)
    if (open.kind !== 'ok') return summary
    const sample = ndrSampleEnvelope.safeParse(open.body)
    if (!sample.success) {
      summary.sample.status = 'malformed_response'
      return summary
    }
    summary.sample.count = sample.data.data.length
    const awb = sample.data.data[0]?.awb
    summary.sample.status = awb === undefined ? 'not_found' : isValidShipmentAwb(awb) ? 'found' : 'invalid_awb'
    if (!isValidShipmentAwb(awb)) return summary

    summary.shipment.status = 'unavailable'
    const shipment = await reliability.readShipment(request, apiKey, awb, diagnosticRead())
    summary.shipment = status(shipment)
    if (shipment.kind === 'ok') {
      const identity = shipmentIdentity(shipment.body, awb)
      summary.shipment.identity = identity
      if (identity !== 'mismatch') summary.shipment.schema = describeShipment(shipment.body)
    }
  } catch {
    // Provider and database exceptions can include identifiers or credentials.
  }
  return summary
}

export type DiscoverOptions = {
  discover?: boolean
  verifyReplay?: boolean
  allowWrite?: boolean
  reasonCode?: string
  language?: string
}

export function parseInspectOptions(args: string[]): DiscoverOptions | null {
  const options: DiscoverOptions = {}
  for (const arg of args) {
    if (arg === '--discover-contract' && options.discover === undefined) options.discover = true
    else if (arg === '--verify-replay' && options.verifyReplay === undefined) options.verifyReplay = true
    else if (arg === '--allow-write' && options.allowWrite === undefined) options.allowWrite = true
    else if (arg.startsWith('--reason-code=') && options.reasonCode === undefined) {
      const value = arg.slice('--reason-code='.length)
      if (!/^[A-Z0-9_]{1,64}$/.test(value)) return null
      options.reasonCode = value
    } else if (arg.startsWith('--language=') && options.language === undefined) {
      const value = arg.slice('--language='.length)
      if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(value)) return null
      options.language = value
    } else return null
  }
  if (!options.discover && (options.allowWrite || options.reasonCode || options.language || options.verifyReplay)) return null
  return options
}

function extractCreatedAwb(body: unknown): { awb: string | null; field: string | null; ambiguous: boolean } {
  const found: { awb: string; field: string }[] = []
  function visit(value: unknown, path: string, depth: number) {
    if (depth >= 4 || !object(value)) return
    for (const idField of identifiers) {
      if (Object.hasOwn(value, idField) && isValidShipmentAwb(value[idField])) {
        found.push({ awb: value[idField], field: path ? `${path}.${idField}` : idField })
      }
    }
    for (const env of envelopes) {
      if (Object.hasOwn(value, env)) visit(value[env], path ? `${path}.${env}` : env, depth + 1)
    }
  }
  visit(body, '', 0)
  const unique = new Set(found.map(item => item.awb))
  if (unique.size > 1) return { awb: null, field: null, ambiguous: true }
  return { awb: found[0]?.awb ?? null, field: found[0]?.field ?? null, ambiguous: false }
}

function findMatchingPaths(body: unknown, target: string, redactUnlisted = false): string[] {
  const matches = new Set<string>()
  let remaining = 500
  function visit(value: unknown, path: string, depth: number) {
    if (depth >= 8 || remaining-- <= 0) return
    if (typeof value === 'string') {
      if (value === target && path) matches.add(path)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 25)) visit(item, `${path}[]`, depth + 1)
      return
    }
    if (!object(value)) return
    for (const key of Object.keys(value)) {
      const field = allowedFieldSet.has(key) ? key : redactUnlisted ? '[unlisted]' : null
      if (field) visit(value[key], path ? `${path}.${field}` : field, depth + 1)
    }
  }
  visit(body, '', 0)
  return [...matches].sort()
}

function timelineCount(body: unknown): number | null {
  function visit(value: unknown, depth: number): number | null {
    if (depth >= 8 || !object(value)) return null
    for (const key of ['timeline', 'events', 'history', 'shipment_timeline', 'shipment_events', 'tracking_events']) {
      if (Array.isArray(value[key])) return value[key].length
    }
    for (const env of envelopes) {
      if (Object.hasOwn(value, env)) {
        const count = visit(value[env], depth + 1)
        if (count !== null) return count
      }
    }
    return null
  }
  return visit(body, 0)
}

type PostDiscoveryResult = {
  ok: boolean
  http_status?: number
  redirected?: boolean
  retry_after_seconds?: number
  body_present?: boolean
  body_parsed?: boolean
  schema?: Shape
  error?: string
}

function describePost(result: MutationResult): PostDiscoveryResult {
  const meta = result.status === undefined ? {} : { http_status: result.status }
  if (result.kind === 'ok') {
    return { ...meta, ok: true, redirected: false, body_parsed: true,
      body_present: true, schema: describeShipment(result.body) }
  }
  if (result.kind === 'malformed_response' && result.status && result.status >= 200 && result.status < 300)
    return { ...meta, ok: true, redirected: false, body_parsed: false }
  if (result.kind === 'rate_limit' || (result.kind === 'http_failure' && result.status === 429 && !result.redirected)) {
    return { ...meta, ok: false, error: 'rate_limited',
      ...(result.retryAfterSeconds === undefined ? {} : { retry_after_seconds: result.retryAfterSeconds }) }
  }
  return { ...meta, ok: false, error: result.kind,
    ...(result.kind === 'http_failure' ? { redirected: result.redirected } : {}) }
}

export type ContractDiscoverySummary = {
  ok: boolean
  failure?: string
  replay?: { same_key_and_body: true; acknowledged: boolean; post: PostDiscoveryResult;
    after?: ReadStatus & { snapshot?: ReturnType<typeof describeSandboxShipment> }; schedule_delta?: number }
  fixture_create?: PostDiscoveryResult & { awb_field?: string | null; awb_ambiguous?: boolean }
  baseline?: Omit<ReadStatus, 'status'> & { status: ReadStatus['status'] | 'not_attempted'; identity?: Identity;
    schema?: Shape; timeline_count?: number | null; snapshot?: ReturnType<typeof describeSandboxShipment> }
  ndr_lookup?: Omit<ReadStatus, 'status'> & { status: ReadStatus['status'] | 'not_attempted'; count?: number; reason_match?: boolean; schema?: Shape }
  reattempt_post?: PostDiscoveryResult & { correlation_fields_matching_key?: string[];
    identity?: Identity; appointment_fields_matching_date?: string[]; appointment_fields_matching_slot?: string[];
    receipt?: ReturnType<typeof describeSandboxReceipt> }
  after?: Omit<ReadStatus, 'status'> & {
    status: ReadStatus['status'] | 'not_attempted'
    identity?: Identity
    schema?: Shape
    timeline_count?: number | null
    timeline_delta?: number | null
    snapshot?: ReturnType<typeof describeSandboxShipment>
    appointment_fields_matching_date?: string[]
    appointment_fields_matching_slot?: string[]
    correlation_fields_matching_key?: string[]
    scheduled_event_matches?: { date: string[]; slot: string[]; key: string[] }[]
  }
}

// Operator-only contract discovery on one freshly created synthetic sandbox shipment.
// The explicit verification mode can replay one acknowledged write on this fresh fixture.
export async function discoverContract(
  apiKey: unknown,
  options: DiscoverOptions,
  request: typeof fetch = fetch,
  reliability: SandboxReliability = sharedTmsReliability,
  now: () => Date = () => new Date(),
): Promise<ContractDiscoverySummary> {
  if (!options.allowWrite) return { ok: false, failure: 'write_approval_required' }
  if (!isValidApiKey(apiKey)) return { ok: false, failure: 'invalid_credential' }
  const reasonCode = options.reasonCode ?? sandboxReason
  const language = options.language ?? defaultLanguage

  const created = await reliability.createFixture(request, apiKey, {
    idempotencyKey: randomUUID(),
    body: sandboxFixtureBody(reasonCode, language),
  }, diagnosticRead())
  const createdMeta = describePost(created)
  if (created.kind !== 'ok')
    return { ok: false, failure: createdMeta.error ?? 'fixture_create_failed', fixture_create: createdMeta }
  const createdBody = created.body
  const extracted = extractCreatedAwb(createdBody)
  const summary: ContractDiscoverySummary = {
    ok: false,
    fixture_create: { ...createdMeta, awb_field: extracted.field, awb_ambiguous: extracted.ambiguous },
  }
  if (!extracted.awb || extracted.ambiguous) return { ...summary, failure: 'fixture_awb_unobserved' }
  const awb = extracted.awb

  const baselineRead = await reliability.readShipment(request, apiKey, awb, diagnosticRead())
  const baselineMeta = status(baselineRead)
  if (baselineRead.kind !== 'ok') return { ...summary, failure: 'baseline_unavailable', baseline: baselineMeta }
  const baselineIdentity = shipmentIdentity(baselineRead.body, awb)
  const baselineCount = timelineCount(baselineRead.body)
  summary.baseline = {
    ...baselineMeta,
    identity: baselineIdentity,
    timeline_count: baselineCount,
    snapshot: describeSandboxShipment(baselineRead.body, { awb }),
    ...(baselineIdentity !== 'mismatch' ? { schema: describeShipment(baselineRead.body) } : {}),
  }
  if (baselineIdentity !== 'match') return { ...summary, failure: 'baseline_identity_unverified' }
  const baselineTimeline = shipmentTimeline(baselineRead.body, awb)
  if (!baselineTimeline || baselineTimeline.some(entry => isScheduleEvent(entry.event)))
    return { ...summary, failure: 'baseline_unverified' }

  const ndrRead = await reliability.read(request, apiKey, { awb }, {
    ...diagnosticRead(), deadlineMs: Date.now() + 8000, maxAttempts: 3,
  })
  const ndrMeta = status(ndrRead)
  if (ndrRead.kind !== 'ok') return { ...summary, failure: 'ndr_lookup_unavailable', ndr_lookup: ndrMeta }
  const ndrParsed = ndrSampleEnvelope.safeParse(ndrRead.body)
  const ndrRecords = ndrParsed.success ? ndrParsed.data.data : []
  const reasonMatch = ndrRecords.length === 1 && object(ndrRead.body) &&
    Array.isArray(ndrRead.body.data) && object(ndrRead.body.data[0]) &&
    ndrRead.body.next_page === null && ndrRead.body.data[0].status === 'open' &&
    ndrRead.body.data[0].awb === awb &&
    ndrRead.body.data[0].reason_code === reasonCode
  summary.ndr_lookup = {
    ...ndrMeta,
    count: ndrRecords.length,
    reason_match: reasonMatch,
    schema: describeShipment(ndrRead.body),
  }
  if (!reasonMatch) return { ...summary, failure: 'reason_unverified' }

  const appointment = deliveryWindow(now()).find(day => day.eligible)
  if (!appointment) return { ...summary, failure: 'no_eligible_date' }
  const reattemptKey = randomUUID()
  const target = { ...decodeReattempt(freezeReattempt(awb, appointment.date, 'morning')), idempotencyKey: reattemptKey }
  const posted = await reliability.writeReattempt(request, apiKey, async () => target, { ...diagnosticRead(), readBody: true })
  const postedMeta = describePost(posted)
  summary.reattempt_post = {
    ...postedMeta,
    ...(posted.kind === 'ok' ? {
      identity: shipmentIdentity(posted.body, awb),
      receipt: describeSandboxReceipt(posted.body, target),
      appointment_fields_matching_date: findMatchingPaths(posted.body, appointment.date),
      appointment_fields_matching_slot: findMatchingPaths(posted.body, 'morning'),
      correlation_fields_matching_key: findMatchingPaths(posted.body, reattemptKey),
    } : {}),
  }
  if (summary.reattempt_post.receipt?.semantic_rejection) summary.failure = 'receipt_reports_rejection'
  else if (summary.reattempt_post.receipt?.pending) summary.failure = 'receipt_reports_pending'
  if (!postedMeta.ok) {
    summary.failure = postedMeta.error ?? 'reattempt_post_failed'
    const ambiguous = posted.kind === 'timeout' || posted.kind === 'unavailable' ||
      (posted.kind === 'http_failure' && !posted.redirected && posted.status >= 500)
    if (!ambiguous) return summary
  }

  const afterRead = await reliability.readShipment(request, apiKey, awb, diagnosticRead())
  const afterMeta = status(afterRead)
  if (afterRead.kind !== 'ok') return { ...summary, failure: 'after_unavailable', after: afterMeta }
  const afterIdentity = shipmentIdentity(afterRead.body, awb)
  const afterCount = timelineCount(afterRead.body)
  summary.after = {
    ...afterMeta,
    identity: afterIdentity,
    timeline_count: afterCount,
    timeline_delta: baselineCount !== null && afterCount !== null ? afterCount - baselineCount : null,
    snapshot: describeSandboxShipment(afterRead.body, target),
    ...(afterIdentity !== 'mismatch' ? {
      schema: describeShipment(afterRead.body),
      appointment_fields_matching_date: findMatchingPaths(afterRead.body, appointment.date),
      appointment_fields_matching_slot: findMatchingPaths(afterRead.body, 'morning'),
      correlation_fields_matching_key: findMatchingPaths(afterRead.body, reattemptKey),
      scheduled_event_matches: shipmentTimeline(afterRead.body, awb)?.filter(entry => isScheduleEvent(entry.event))
        .slice(0, 10).map(entry => ({
          date: findMatchingPaths(entry, appointment.date, true),
          slot: findMatchingPaths(entry, 'morning', true),
          key: findMatchingPaths(entry, reattemptKey, true),
        })),
    } : {}),
  }
  if (afterIdentity !== 'match') return { ...summary, failure: 'after_identity_unverified' }
  summary.ok = postedMeta.ok && !summary.failure
  if (options.verifyReplay) {
    summary.ok = false
    const firstTimeline = shipmentTimeline(afterRead.body, awb)
    if (summary.failure || posted.kind !== 'ok' || posted.status !== 200 ||
        sandboxEvidence.confirmsWrite?.(posted.body, target) !== true ||
        !firstTimeline || scheduleCount(firstTimeline) !== 1)
      return { ...summary, failure: 'initial_booking_unverified' }
    const replayed = await reliability.writeReattempt(request, apiKey, async () => target, { ...diagnosticRead(), readBody: true })
    const acknowledged = replayed.kind === 'ok' && replayed.status === 200 &&
      sandboxEvidence.confirmsWrite?.(replayed.body, target) === true
    summary.replay = { same_key_and_body: true, acknowledged, post: describePost(replayed) }
    if (replayed.kind === 'rate_limit' || (replayed.kind === 'http_failure' && (replayed.status === 429 || replayed.redirected)))
      return { ...summary, failure: 'replay_response_unverified' }
    if (acknowledged) await sleepUntilReady(400)
    const read = await reliability.readShipment(request, apiKey, awb, diagnosticRead())
    summary.replay.after = status(read)
    const timeline = read.kind === 'ok' ? shipmentTimeline(read.body, awb) : null
    if (read.kind === 'ok') summary.replay.after.snapshot = describeSandboxShipment(read.body, target)
    if (!timeline) return { ...summary, failure: 'replay_timeline_unverified' }
    summary.replay.schedule_delta = scheduleCount(timeline) - 1
    if (summary.replay.schedule_delta !== 0) return { ...summary, failure: 'replay_schedule_count_changed' }
    if (!acknowledged) return { ...summary, failure: 'replay_response_unverified' }
    summary.ok = true
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseInspectOptions(process.argv.slice(2))
  if (!options) {
    console.log(JSON.stringify({ ok: false, failure: 'invalid_arguments' }))
    process.exitCode = 1
  } else if (options.discover) {
    const summary = await discoverContract(process.env.TMS_API_KEY, options)
    console.log(JSON.stringify(summary))
    process.exitCode = summary.ok ? 0 : 1
  } else {
    const summary = await inspectShipment(process.env.TMS_API_KEY)
    console.log(JSON.stringify(summary))
    process.exitCode = summary.shipment.identity === 'match' && summary.shipment.schema ? 0 : 1
  }
}
