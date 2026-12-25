import { z } from 'zod'
import { addressStatusCategory } from './address.ts'
import { collectEnvelopeRows, hasErrorValue, hasInvalidReturnBoolean, matchEnvelopeAwb, ownField,
  returnStatusCategory, returnStatusFields } from './envelope.ts'
import type { ReattemptWire } from './read-json.ts'
import { addressDispatchMarginMs, sharedTmsReliability, type MutationResult, type OperationOptions,
  type ReliableReadResult, type SandboxReliability } from './reliability.ts'
import { isValidShipmentAwb } from './request-values.ts'

export type ConfirmedDeliveryAction = 'prepaid' | 'rto'
export type DeliveryAction = ConfirmedDeliveryAction | 'opt_out'
export function deliveryActionAllowed(kind: ConfirmedDeliveryAction, reason: string) {
  return reason === (kind === 'prepaid' ? 'COD_NOT_READY' : 'CUSTOMER_REFUSED')
}

const bodies = {
  prepaid: '{"mode":"prepaid"}',
  rto: '{"reason":"customer_refused_delivery"}',
  opt_out: '{}',
} as const

const awbSchema = z.string().refine(isValidShipmentAwb)
const frozen = z.strictObject({ awb: awbSchema, body: z.string() })
const legacyStop = z.strictObject({ awb: awbSchema, kind: z.literal('opt_out') })

export function freezeDeliveryAction(kind: ConfirmedDeliveryAction, awb: string) {
  return JSON.stringify({ awb: awbSchema.parse(awb), body: bodies[kind] })
}

export function decodeDeliveryAction(kind: DeliveryAction, payload: string) {
  if (kind === 'opt_out') return { awb: legacyStop.parse(JSON.parse(payload)).awb, body: bodies.opt_out }
  const wire = frozen.parse(JSON.parse(payload))
  if (wire.body !== bodies[kind]) throw Error('Invalid delivery action wire')
  return wire
}

export function deliveryWire(kind: DeliveryAction, awb: string, idempotencyKey: string): ReattemptWire {
  return { awb: awbSchema.parse(awb), body: bodies[kind], idempotencyKey }
}

const fields = ['awb', 'status', 'outcome', 'ok', 'success', 'accepted', 'pending', 'error', 'errors',
  'idempotency_key', 'payment_mode', 'timeline', 'data', 'result', 'shipment'] as const

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function typeOf(value: unknown) {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

// Fixed field names only. Raw values and unknown keys never leave this adapter.
export function describeDeliveryResponse(body: unknown, awb: string, key?: string) {
  const top = record(body)
  const allRows = collectEnvelopeRows(body)
  const nested = allRows.filter(entry => entry.path !== 'root').map(entry => ({ path: entry.path, body: entry.row }))
  const rows = allRows.map(entry => entry.row)
  const keys = rows.flatMap(row => Object.hasOwn(row, 'idempotency_key') ? [row.idempotency_key] : [])
  const status = (value: unknown) => typeof value === 'string' && /^address[ _-]updated$/iu.test(value.trim()) ?
    'unrecognized' : addressStatusCategory(value)
  const statuses = rows.flatMap(row => [status(row.status), status(row.outcome)])
  const returnCategories = rows.flatMap(row => returnStatusFields.flatMap(field =>
    Object.hasOwn(row, field) ? [returnStatusCategory(ownField(row, field))] : []))
  const negative = statuses.includes('negative') || returnCategories.includes('negative') || rows.some(row =>
    [row.ok, row.success, row.accepted].includes(false) || hasErrorValue(row.error) || hasErrorValue(row.errors))
  const pending = statuses.includes('pending') || returnCategories.includes('pending') || rows.some(row => row.pending === true)
  const conflicting = statuses.some(category => ['unrecognized', 'invalid_type', 'empty'].includes(category)) ||
    returnCategories.includes('active_or_unknown') || hasInvalidReturnBoolean(allRows) ||
    rows.some(row => [row.ok, row.success, row.accepted].some(value => value !== undefined && typeof value !== 'boolean') ||
      (row.pending !== undefined && typeof row.pending !== 'boolean'))
  const modes = rows.flatMap(row => Object.hasOwn(row, 'payment_mode') ? [row.payment_mode] : [])
  const modeCategories = new Set(modes.map(value => typeof value !== 'string' ? 'invalid' :
    value.trim().toLowerCase() === 'prepaid' ? 'prepaid' : value.trim().toLowerCase() === 'cod' ? 'cod' : 'other_string'))
  return {
    awb_matches: matchEnvelopeAwb(allRows, awb),
    key_matches: keys.length && key !== undefined ? keys.every(value => value === key) : null,
    status: status(top?.status), outcome: status(top?.outcome),
    explicit_rejection: negative, pending, conflicting,
    positive: statuses.includes('positive') || rows.some(row => row.ok === true || row.success === true),
    prepaid_matches: modes.length && modes.every(value => typeof value === 'string') ?
      (modeCategories.has('prepaid') ? modeCategories.size === 1 ? true : null : false) : null,
    payment_mode_category: modeCategories.size > 1 ? 'conflicting' : modeCategories.values().next().value ?? 'missing',
    fields: Object.fromEntries(fields.map(name => [name, typeOf(top?.[name])])),
    nested_fields: Object.fromEntries(nested.map(({ path, body }) => [path, {
      fields: Object.fromEntries(fields.filter(name => Object.hasOwn(body, name)).map(name => [name, typeOf(body[name])])),
      status: status(body.status), outcome: status(body.outcome),
    }])),
    timeline_count: Array.isArray(top?.timeline) ? top.timeline.length : null,
    additional_field_count: rows.reduce((count, row) =>
      count + Object.keys(row).filter(name => !fields.some(field => field === name)).length, 0),
  }
}

export type DeliveryEvidenceSource = 'keyed_receipt' | 'keyed_readback' | 'sync_corroborated'
export type BaselineEligibility = 'eligible' | 'already_applied' | 'ineligible'

// The caller must supply semantics backed by the provider contract. The default
// client has no verified completion semantics and fails closed to unconfirmed.
export interface DeliveryEvidence {
  state?: (kind: DeliveryAction, shipment: unknown) => boolean | undefined
  receipt?: (kind: DeliveryAction, response: unknown, wire: ReattemptWire) => boolean
  baseline?: (kind: DeliveryAction, shipment: unknown, awb: string) => BaselineEligibility
  verify?: (kind: DeliveryAction, wire: ReattemptWire, result: MutationResult,
    before: ReliableReadResult, after: ReliableReadResult) => DeliveryEvidenceSource | null
}

export function classifyDelivery(kind: DeliveryAction, wire: ReattemptWire, result: MutationResult,
  before: ReliableReadResult, after: ReliableReadResult, evidence: DeliveryEvidence = {}) {
  const response = describeDeliveryResponse(result.kind === 'ok' ? result.body : null, wire.awb, wire.idempotencyKey)
  const receipt = { ...response, pending: response.pending || result.status === 202 }
  const baseline = describeDeliveryResponse(before.kind === 'ok' ? before.body : null, wire.awb)
  const readBack = describeDeliveryResponse(after.kind === 'ok' ? after.body : null, wire.awb)
  const rejected = result.kind === 'http_failure' && !result.redirected && [400, 422].includes(result.status)
  const status = result.status ?? 0
  const hasProviderVerifier = typeof evidence.verify === 'function'
  const contradictory = receipt.awb_matches === false || receipt.key_matches === false ||
    (!hasProviderVerifier && receipt.conflicting)
  const signalRejection = result.kind === 'ok' && receipt.awb_matches === true && receipt.explicit_rejection &&
    !receipt.pending && !receipt.positive && !receipt.conflicting && !contradictory
  let classification: 'confirmed' | 'rejected' | 'unconfirmed' = 'unconfirmed'
  let evidence_source: DeliveryEvidenceSource | null = null
  if (rejected || signalRejection) classification = 'rejected'
  else if (result.kind === 'ok' && status !== 202 && !receipt.explicit_rejection && !receipt.pending && !contradictory) {
    if (hasProviderVerifier) {
      const verified = status === 200 ? evidence.verify!(kind, wire, result, before, after) : null
      if (verified) {
        classification = 'confirmed'
        evidence_source = verified
      }
    } else if (receipt.awb_matches === true && evidence.receipt?.(kind, result.body, wire)) {
      classification = 'confirmed'
      evidence_source = receipt.key_matches === true ? 'keyed_receipt' : 'sync_corroborated'
    } else if (before.kind === 'ok' && after.kind === 'ok' && baseline.awb_matches === true && readBack.awb_matches === true &&
      !baseline.explicit_rejection && !baseline.pending && !baseline.conflicting &&
      !readBack.explicit_rejection && !readBack.pending && !readBack.conflicting &&
      evidence.state?.(kind, before.body) === false && evidence.state(kind, after.body) === true) {
      classification = 'confirmed'
      evidence_source = readBack.key_matches === true ? 'keyed_readback' : 'sync_corroborated'
    }
  }
  return { classification, evidence_source, receipt, before: baseline, after: readBack,
    observable_state_change: kind === 'prepaid' && baseline.awb_matches === true && readBack.awb_matches === true &&
      baseline.prepaid_matches !== null && readBack.prepaid_matches !== null ?
      baseline.prepaid_matches !== readBack.prepaid_matches : null }
}

export function deliveryRateLimited(result: MutationResult) {
  return result.kind === 'rate_limit' || (result.kind === 'http_failure' && !result.redirected && result.status === 429)
}

export function describeDeliveryTransport(result: MutationResult) {
  return { category: result.kind, http: result.status ?? null,
    redirected: result.kind === 'http_failure' ? result.redirected : null,
    rate_limit_source: 'rateLimitSource' in result ? result.rateLimitSource ?? null : null,
    retry_after_seconds: 'retryAfterSeconds' in result ? result.retryAfterSeconds ?? null : null }
}

export function createDeliveryClient(request: typeof fetch = fetch, transport: SandboxReliability = sharedTmsReliability,
  evidence?: DeliveryEvidence) {
  return {
    evidence,
    read: (key: string, awb: string, options: OperationOptions) =>
      transport.readShipment(request, key, awb, { ...options, maxAttempts: 1, deferRateLimit: true, stopOn429: true }),
    write: (kind: DeliveryAction, key: string, authorize: () => Promise<ReattemptWire | null>, options: OperationOptions) =>
      transport.writeDelivery(request, key, kind, authorize, options),
  }
}

export type DeliveryClient = ReturnType<typeof createDeliveryClient>
export const deliveryFinalizationMs = 500
export const deliveryDispatchMarginMs = addressDispatchMarginMs
