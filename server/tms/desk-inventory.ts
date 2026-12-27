import { storedLanguage } from '../conversation-intent.ts'
import type { DeskStore } from '../persistence/sandbox-desk.ts'
import { createTmsClient } from './client.ts'
import type { NdrRecord } from './contracts.ts'
import { collectEnvelopeRows, splitContractTokenParts } from './envelope.ts'
import { isValidApiKey, isValidShipmentAwb } from './request-values.ts'
import { shipmentTimeline } from './reattempt.ts'
import type { ShipmentReliability } from './reliability.ts'
import { inspectOptOutState, sandboxAddressEvidence, sandboxDeliveryEvidence } from './sandbox-delivery.ts'
import { sandboxEnum, scheduleCount } from './sandbox.ts'

export const scenarios = [
  ['CUSTOMER_NOT_REACHABLE', 'en'],
  ['ADDRESS_ISSUE', 'hi'],
  ['COD_NOT_READY', 'ta'],
  ['FUTURE_DELIVERY_REQUESTED', 'hinglish'],
  ['CUSTOMER_REFUSED', 'en'],
  ['CUSTOMER_NOT_REACHABLE', 'en'],
] as const

export type Candidate = NdrRecord & { customer: Buffer }
export type DeskReads = { control: string; request: typeof fetch; transport: ShipmentReliability }
export type Verified = { record: Candidate; baseline: string }
export class Refused extends Error {}

export function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refused(reason)
}

export function budget(deadlineMs = Date.now() + 12_000) {
  return { priority: 'background' as const, deadlineMs, deferRateLimit: true, stopOn429: true }
}

export function usableAwb(awb: string) {
  return isValidShipmentAwb(awb) && !/^SAMPLE\d+$/i.test(awb)
}

// Bind the full snapshot without storing provider data. Object key order is
// immaterial. Preserve timeline order and reject excessive nesting.
function canonical(value: unknown, depth = 0): unknown {
  requireSafe(depth <= 24, 'shipment_invalid')
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1))
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item, depth + 1)]))
}

export function inventorySeal(store: DeskStore, batch: string, control: string, items: Verified[]) {
  return store.config.digest('shipment', 'desk-baseline-v1', store.demoCredential.tenant,
    batch.toLowerCase(), control, ...items.map(item => item.baseline))
}

const previousActions = new Set([
  'reattempt_scheduled','re_attempt_scheduled','reattempt_requested','rescheduled','address_updated',
  'payment_link_sent','prepaid_pending','rto_confirmed','rto_initiated','opt_out_recorded',
  'opted_out','suppressed','delivered','cancelled','canceled',
])

function cleanShipment(body: unknown, awb: string, position: number) {
  const timeline = shipmentTimeline(body, awb)
  requireSafe(timeline, 'shipment_invalid')
  if (sandboxDeliveryEvidence.baseline!('opt_out', body, awb) !== 'eligible' ||
      inspectOptOutState(body, awb).remote_state !== 'not_suppressed_observed') return false
  if (scheduleCount(timeline) || timeline.some(row =>
    ['event','event_type','event_name','type','action','action_type','status','state','outcome','kind','code','name']
      .some(field => previousActions.has(splitContractTokenParts(row[field])?.join('_') ?? '')))) return false
  // A link or pending conversion signals prior use even on a non-COD scenario.
  if (collectEnvelopeRows(body).some(({ row }) => sandboxEnum(row.payment_mode) === 'prepaid_pending' ||
      row.payment_link_sent === true || ['payment_link','payment_url','checkout_url','pay_url'].some(k => !!row[k])))
    return false
  if (position === 2) return sandboxAddressEvidence.baseline(body, { awb,
    body: JSON.stringify({ line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010' }),
  }) === 'eligible'
  if (position === 3 || position === 5)
    return sandboxDeliveryEvidence.baseline!(position === 3 ? 'prepaid' : 'rto', body, awb) === 'eligible'
  return true
}

// A control-key hit is a hard stop, including when the two responses differ.
// A 404, uncertain transport or ambiguous envelope never establishes isolation.
export async function inspectCase(store: DeskStore, reads: DeskReads, position: number, awb: string,
  deadlineMs?: number): Promise<Verified> {
  const { config, demoCredential: { tenant, apiKey } } = store
  const { control, request, transport } = reads
  requireSafe(isValidApiKey(control) && control !== apiKey && usableAwb(awb), 'configuration')
  const reader = createTmsClient({ fetch: request, reliability: transport, deferRateLimit: true, requireConsistentTotal: true })
  const found = await reader.lookupNdr({ apiKey, awb, identity: { tenant, config }, ...budget(deadlineMs) })
  requireSafe(found.kind !== 'rate_limit', 'quota')
  requireSafe(found.kind !== 'not_found', 'ndr_missing')
  requireSafe(found.kind === 'found', 'lookup_unverified')
  const { ndr, customerRef } = found
  requireSafe(customerRef && ndr.status.toLowerCase() === 'open' && ndr.reasonCode === scenarios[position - 1]?.[0] &&
    Date.parse(ndr.attemptedAt) <= Date.now(), 'ndr_mismatch')
  const other = await reader.lookupNdr({ apiKey: control, awb, ...budget(deadlineMs) })
  requireSafe(other.kind !== 'rate_limit', 'quota')
  requireSafe(other.kind !== 'found', 'isolation_overlap')
  requireSafe(other.kind === 'not_found', 'isolation_unverified')
  const shipment = await transport.readShipment(request, apiKey, awb, budget(deadlineMs))
  requireSafe(shipment.kind !== 'rate_limit' && shipment.status !== 429, 'quota')
  requireSafe(shipment.kind === 'ok' && shipment.status === 200, 'shipment_unavailable')
  requireSafe(cleanShipment(shipment.body, awb, position), 'shipment_ineligible')
  const record = { ...ndr, customer: customerRef }
  return { record, baseline: config.digest('shipment', 'desk-case-v1', tenant, String(position),
    JSON.stringify(record), JSON.stringify(canonical(shipment.body))).toString('hex') }
}

export function sameRecord(a: Candidate, b: Candidate) {
  return a.awb === b.awb && a.ndrId === b.ndrId && a.reasonCode === b.reasonCode &&
    a.brand === b.brand && a.status.toLowerCase() === b.status.toLowerCase() &&
    a.preferredLanguage === b.preferredLanguage && Date.parse(a.attemptedAt) === Date.parse(b.attemptedAt) &&
    a.customer.equals(b.customer)
}

export function languagesMatch(record: NdrRecord, position: number) {
  return storedLanguage(record.preferredLanguage) === scenarios[position - 1]?.[1]
}

export async function revalidateDesk(store: DeskStore, reads: DeskReads, batch: string,
  records: Candidate[], seal: Buffer) {
  const deadline = Date.now() + 15_000
  const verified: Verified[] = []
  try {
    for (const [index, record] of records.entries()) {
      const current = await inspectCase(store, reads, index + 1, record.awb, deadline)
      if (!sameRecord(current.record, record)) return 'changed'
      verified.push(current)
    }
    return verified.length === 6 && inventorySeal(store, batch, reads.control, verified).equals(seal)
      ? 'valid' : 'changed'
  } catch (error) {
    return error instanceof Refused && ['ndr_missing','ndr_mismatch','shipment_ineligible','isolation_overlap']
      .includes(error.message) ? 'changed' : 'unavailable'
  }
}
