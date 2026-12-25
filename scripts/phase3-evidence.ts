import { createHash } from 'node:crypto'
import { addressStatusCategory } from '../server/tms/address.ts'
import { sandboxEnum, sandboxEventNames } from '../server/tms/sandbox.ts'
import type { DeliveryAction } from '../server/tms/delivery-actions.ts'

export type ProbeAction = DeliveryAction | 'address'
const signals = {
  address: { requested: 'address_update_requested', applied: 'address_updated' },
  prepaid: { requested: 'payment_mode_change_requested', applied: 'payment_mode_changed' },
  rto: { requested: 'rto_requested', applied: 'rto_initiated' },
  opt_out: { requested: 'opt_out_requested', applied: 'opted_out' },
} as const
const terminal = ['delivered', 'returned_to_origin', 'returned_to_sender', 'cancelled', 'canceled'] as const
export const timelineLimit = 256
const maxTokenLength = 96
const maxNewRecognizedEvents = 25
const maxNewUnknownEvents = 10
const maxBaselineRecognizedEvents = 10

const envelopeNames = ['data', 'result', 'shipment'] as const
const timelineContainerNames = [
  'timeline', 'events', 'history', 'shipment_timeline', 'shipment_events', 'tracking_events',
  'status_history', 'event_history',
] as const
export const eventDiscriminatorFields = [
  'event', 'event_type', 'type', 'action', 'action_type', 'event_name',
  'status', 'outcome', 'state', 'kind', 'code', 'name',
] as const
type DiscriminatorField = (typeof eventDiscriminatorFields)[number]

export const optOutBooleanFields = [
  'opted_out', 'opt_out', 'is_opted_out', 'suppressed', 'is_suppressed',
  'do_not_contact', 'dnc', 'dnd', 'unsubscribed', 'contact_suppressed',
  'communication_suppressed', 'outreach_suppressed', 'messaging_disabled', 'notifications_disabled',
] as const
export const returnBooleanFields = [
  'rto', 'is_rto', 'rto_initiated', 'rto_completed', 'return_initiated', 'return_completed', 'returned',
] as const
export const paymentBooleanFields = ['is_prepaid', 'prepaid', 'cod', 'payment_link_sent'] as const
export const addressBooleanFields = ['address_updated', 'updated'] as const
const outcomeBooleanFields = ['ok', 'success', 'accepted', 'updated', 'pending'] as const
const paymentLinkPresenceFields = ['payment_link', 'payment_url', 'checkout_url', 'pay_url'] as const
export const correlationFields = [
  'idempotency_key', 'request_id', 'correlation_id', 'reference_id',
  'idempotency_token', 'external_reference', 'action_id', 'event_id',
] as const
type CorrelationField = (typeof correlationFields)[number]

const tokenAliases = new Map<string, string>([
  ['canceled', 'cancelled'],
  ['pre_paid', 'prepaid'],
  ['c_o_d', 'cod'],
  ['optout', 'opt_out'],
  ['optedout', 'opted_out'],
  ['re_attempt', 'reattempt'],
  ['re_attempt_scheduled', 'reattempt_scheduled'],
  ['rto_canceled', 'rto_cancelled'],
  ['return_canceled', 'return_cancelled'],
  ['payment_link_canceled', 'payment_link_cancelled'],
])

const codFamilyTokens = ['cod', 'cash_on_delivery', 'cash', 'pay_on_delivery', 'pod', 'postpaid'] as const
const prepaidFamilyTokens = [
  'prepaid', 'prepaid_online', 'prepaid_confirmed', 'prepaid_completed',
  'converted_to_prepaid', 'cod_to_prepaid', 'switched_to_prepaid', 'zero_cod', 'no_cod',
] as const
const onlinePaidFamilyTokens = [
  'online', 'paid', 'upi', 'card', 'netbanking', 'wallet', 'digital', 'bank_transfer',
  'online_payment', 'payment_completed', 'payment_confirmed', 'payment_received', 'payment_captured',
  'cod_to_online', 'cod_converted', 'switched_to_online',
] as const
const paymentLinkFamilyTokens = [
  'payment_link', 'payment_link_sent', 'payment_link_pending', 'payment_link_created',
  'payment_link_initiated', 'payment_link_generated', 'payment_link_issued',
  'payment_pending', 'pending_payment', 'awaiting_payment', 'awaiting_online_payment',
  'prepaid_pending', 'prepaid_initiated', 'prepaid_requested',
  'payment_initiated', 'payment_processing', 'payment_authorized',
  'prepaid_link', 'link_sent', 'link_created', 'link_generated', 'link_pending',
] as const
const paymentPartialFamilyTokens = ['partial_prepaid', 'partially_paid'] as const
const paymentNegativeFamilyTokens = [
  'unpaid', 'payment_failed', 'prepaid_failed', 'payment_link_expired', 'payment_link_cancelled',
  'link_expired', 'refund_pending', 'refunded', 'cancelled',
] as const

const paymentModeTokenSet = new Set<string>([
  ...codFamilyTokens,
  ...prepaidFamilyTokens,
  ...onlinePaidFamilyTokens,
  ...paymentLinkFamilyTokens,
  ...paymentPartialFamilyTokens,
  ...paymentNegativeFamilyTokens,
  'credit', 'payment_mode_updated', 'payment_mode_changed', 'payment_mode_change_requested',
  'payment_mode_converted', 'payment_mode_switched', 'payment_mode_switch',
])

const returnInitiationTokens = [
  'rto_requested', 'rto_initiated', 'rto_created', 'rto_triggered', 'rto_marked',
  'rto_pending', 'rto_approved', 'rto_scheduled', 'rto_in_transit',
  'return_requested', 'return_initiated', 'return_created', 'return_triggered', 'return_marked',
  'return_pending', 'return_approved', 'return_scheduled', 'return_in_transit',
  'customer_refused', 'customer_refused_delivery', 'refused', 'refused_delivery', 'delivery_refused',
] as const
const returnCompletionTokens = [
  'rto_completed', 'rto_delivered', 'rto_closed',
  'return_completed', 'return_delivered', 'return_closed',
  'returned', 'returned_to_origin', 'returned_to_sender', 'rts',
] as const
const returnFailureTokens = ['rto_cancelled', 'rto_failed', 'rto_rejected', 'return_cancelled', 'return_failed', 'return_rejected'] as const

const paymentConversionTokens = [
  ...prepaidFamilyTokens,
  ...onlinePaidFamilyTokens,
  'payment_mode_changed', 'payment_mode_updated', 'payment_mode_converted', 'payment_mode_switched',
  'payment_mode_switch', 'prepaid_updated', 'prepaid_converted',
] as const
const paymentLinkInitiationTokens = [
  ...paymentLinkFamilyTokens,
  'payment_mode_change_requested',
] as const

const optOutInitiationTokens = [
  'opt_out_requested', 'opt_out_initiated', 'opt_out_pending', 'unsubscribe_requested',
  'suppression_requested', 'stop_requested',
] as const
const optOutSuppressionTokens = [
  'opt_out', 'opted_out', 'opt_out_confirmed', 'opt_out_applied', 'opt_out_completed',
  'opt_out_recorded', 'opt_out_updated', 'unsubscribed', 'do_not_contact', 'dnc', 'dnd',
  'suppressed', 'suppression_applied', 'suppression_confirmed',
  'communication_stopped', 'communications_stopped', 'outreach_stopped', 'messaging_stopped',
  'contact_suppressed', 'whatsapp_opt_out', 'sms_opt_out', 'notifications_disabled', 'consent_withdrawn',
] as const
const optOutFailureTokens = ['opt_out_failed', 'opt_out_rejected'] as const

const addressRequestTokens = [
  'address_update_requested', 'address_update_initiated', 'address_update_pending',
  'address_change_requested', 'address_correction_requested',
] as const
const addressAppliedTokens = [
  'address_update', 'address_updated', 'address_update_confirmed', 'address_update_applied',
  'address_update_completed', 'address_change', 'address_changed', 'address_change_confirmed',
  'address_change_applied', 'address_correction', 'address_corrected',
  'address_correction_applied', 'address_correction_confirmed',
  'address_edited', 'address_modified', 'address_verified', 'address_issue_resolved',
] as const
const addressFailureTokens = ['address_update_failed', 'address_update_rejected'] as const

const lifecycleTokens = [
  'ok', 'success', 'succeeded', 'accepted', 'confirmed', 'applied', 'updated', 'completed',
  'complete', 'done', 'recorded', 'saved', 'processed', 'acknowledged',
  'open', 'closed', 'active', 'inactive', 'resolved', 'pending', 'queued', 'in_progress',
  'processing', 'requested', 'initiated', 'created', 'sent', 'triggered', 'booked', 'draft',
  'hold', 'on_hold', 'paused', 'skipped', 'duplicate', 'already_applied', 'already_exists',
  'unchanged', 'no_change', 'scheduled', 'rescheduled', 'ndr', 'ndr_open', 'ndr_created',
  'ndr_updated', 'ndr_resolved', 'ndr_closed', 'in_transit', 'out_for_delivery', 'ofd',
  'picked_up', 'manifested', 'shipped', 'dispatched', 'attempted', 'delivery_attempt',
  'delivery_attempted', 'undelivered', 'delivered', 'rto', 'return', 'address_issue',
  'status_update', 'status_updated', 'event', 'note_added', 'comment_added',
  'shipment_updated', 'ndr_action', 'customer_action', 'customer_response',
  'delivery_reattempt', 'delivery_scheduled', 'delivery_rescheduled', 'appointment_scheduled',
  'reattempt', 'reattempt_requested', 'reattempt_scheduled',
  'webhook_sent', 'notification_sent', 'message_sent', 'call_attempted', 'escalation', 'escalated', 'exception',
] as const
const failureTokens = [
  'failed', 'failure', 'rejected', 'error', 'not_applied', 'invalid', 'denied', 'cancelled',
  'expired', 'unsupported', 'failed_delivery', 'delivery_failed',
  ...paymentNegativeFamilyTokens, ...returnFailureTokens, ...optOutFailureTokens, ...addressFailureTokens,
] as const

const statusOutcomeTokenSet = new Set<string>([
  ...lifecycleTokens,
  ...failureTokens,
  ...returnInitiationTokens,
  ...returnCompletionTokens,
  ...paymentConversionTokens,
  ...paymentLinkInitiationTokens,
  ...optOutInitiationTokens,
  ...optOutSuppressionTokens,
  ...addressRequestTokens,
  ...addressAppliedTokens,
  ...sandboxEventNames,
])

const returnInitiationSet = new Set<string>(returnInitiationTokens)
const returnCompletionSet = new Set<string>(returnCompletionTokens)
const paymentConversionSet = new Set<string>(paymentConversionTokens)
const paymentLinkInitiationSet = new Set<string>(paymentLinkInitiationTokens)
const paymentNegativeSet = new Set<string>(paymentNegativeFamilyTokens)
const optOutInitiationSet = new Set<string>(optOutInitiationTokens)
const optOutSuppressionSet = new Set<string>(optOutSuppressionTokens)
const addressRequestSet = new Set<string>(addressRequestTokens)
const addressAppliedSet = new Set<string>(addressAppliedTokens)
const failureSet = new Set<string>(failureTokens)
const reattemptSet = new Set<string>([
  'reattempt', 'reattempt_requested', 'reattempt_scheduled', 'delivery_reattempt',
  'delivery_scheduled', 'delivery_rescheduled', 'appointment_scheduled', 'scheduled', 'rescheduled',
])
const codFamilySet = new Set<string>(codFamilyTokens)
const prepaidFamilySet = new Set<string>(prepaidFamilyTokens)
const onlinePaidFamilySet = new Set<string>(onlinePaidFamilyTokens)
const paymentLinkFamilySet = new Set<string>(paymentLinkFamilyTokens)
const paymentPartialFamilySet = new Set<string>(paymentPartialFamilyTokens)

type FieldType = 'missing' | 'null' | 'array' | 'string' | 'number' | 'bigint' | 'boolean' | 'symbol' | 'undefined' | 'object' | 'function'
type PaymentModeType = FieldType | 'mixed'
type PaymentModeFamily = 'missing' | 'invalid_type' | 'empty' | 'unrecognized' | 'conflicting' |
  'cod' | 'prepaid' | 'online_paid' | 'payment_link_pending' | 'partial' | 'negative'
export type EventCategory =
  | 'return_initiation' | 'return_completion'
  | 'payment_conversion' | 'payment_link_initiation'
  | 'opt_out_initiation' | 'opt_out_suppression'
  | 'address_update_request' | 'address_update_applied'
  | 'reattempt_schedule' | 'failure_or_rejection' | 'lifecycle_status' | 'other_known' | 'unrecognized'

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function fieldType(present: boolean, value: unknown): FieldType {
  if (!present) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

export function own(row: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined
}

function normalizeDiagnosticToken(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > maxTokenLength) return undefined
  const trimmed = value.trim()
  if (!trimmed) return ''
  const collapsed = trimmed.toLowerCase().replace(/[\s_-]+/g, '_')
  return tokenAliases.get(collapsed) ?? collapsed
}

function classifyEnumToken(value: unknown, vocabulary: Set<string>, present: boolean) {
  if (!present) return 'missing'
  if (typeof value !== 'string') return 'invalid_type'
  const normalized = normalizeDiagnosticToken(value)
  if (normalized === '') return 'empty'
  if (normalized !== undefined && vocabulary.has(normalized)) return normalized
  return 'unrecognized'
}

function paymentModeFamily(category: string): PaymentModeFamily {
  if (category === 'missing' || category === 'invalid_type' || category === 'empty' ||
    category === 'unrecognized' || category === 'conflicting') return category
  if (codFamilySet.has(category)) return 'cod'
  if (prepaidFamilySet.has(category)) return 'prepaid'
  if (onlinePaidFamilySet.has(category)) return 'online_paid'
  if (paymentLinkFamilySet.has(category)) return 'payment_link_pending'
  if (paymentPartialFamilySet.has(category)) return 'partial'
  if (paymentNegativeSet.has(category)) return 'negative'
  return 'unrecognized'
}

export function classifyEventCategory(token: string): EventCategory {
  if (token === 'unrecognized' || token === 'missing' || token === 'invalid_type' || token === 'empty') return 'unrecognized'
  if (failureSet.has(token)) return 'failure_or_rejection'
  if (returnCompletionSet.has(token)) return 'return_completion'
  if (returnInitiationSet.has(token)) return 'return_initiation'
  if (paymentConversionSet.has(token)) return 'payment_conversion'
  if (paymentLinkInitiationSet.has(token)) return 'payment_link_initiation'
  if (optOutSuppressionSet.has(token)) return 'opt_out_suppression'
  if (optOutInitiationSet.has(token)) return 'opt_out_initiation'
  if (addressAppliedSet.has(token)) return 'address_update_applied'
  if (addressRequestSet.has(token)) return 'address_update_request'
  if (reattemptSet.has(token)) return 'reattempt_schedule'
  if (statusOutcomeTokenSet.has(token)) return 'lifecycle_status'
  return 'other_known'
}

export function collectRows(body: unknown): { path: string; body: Record<string, unknown> }[] {
  const top = record(body)
  if (!top) return []
  const rows: { path: string; body: Record<string, unknown> }[] = [{ path: 'root', body: top }]
  for (const name of envelopeNames) {
    const child = record(own(top, name))
    if (!child) continue
    rows.push({ path: name, body: child })
    for (const nestedName of envelopeNames) {
      const grandChild = record(own(child, nestedName))
      if (grandChild) rows.push({ path: `${name}.${nestedName}`, body: grandChild })
    }
  }
  return rows
}

// Discovery vocabulary only. None of these candidates authorizes a runtime write or receipt.
export function projectProbeEvidence(body: unknown, kind: ProbeAction, key: string) {
  const rows = collectRows(body)
  const top = rows[0]?.body
  const statuses = rows.map(row => sandboxEnum(row.body.status))
  const knownTerminal = statuses.some(status => terminal.some(value => status === value))
  const unknownStatus = rows.some(row => ['invalid_type', 'empty'].includes(addressStatusCategory(row.body.status)))
  const rto = statuses.some(status => status === 'rto_initiated' || status === 'returned_to_origin' || status === 'returned_to_sender')
  const optedOut = rows.flatMap(row => Object.hasOwn(row.body, 'opted_out') ? [row.body.opted_out] : [])
  const expectedState = kind === 'rto' ? rto ? true : null :
    kind === 'opt_out' && optedOut.length ? optedOut.every(value => value === true) ? true :
      optedOut.every(value => value === false) ? false : null : null
  const timelineSource = findTimelineSource(rows)
  const entries = timelineSource.entries
  const timeline = entries ? {
    entries: entries.length, truncated: entries.length > timelineLimit,
    requested: 0, applied: 0, matching_key_requested: 0, matching_key_applied: 0, other_known: 0, unknown: 0,
  } : null
  if (timeline && entries) {
    for (const entry of entries.slice(0, timelineLimit)) {
      const row = record(entry)
      const tokens: string[] = []
      if (row) {
        for (const field of eventDiscriminatorFields) {
          if (!Object.hasOwn(row, field)) continue
          const normalized = normalizeDiagnosticToken(own(row, field))
          if (normalized) tokens.push(normalized)
        }
      }
      const matchesKey = row?.idempotency_key === key
      if (tokens.includes(signals[kind].applied)) {
        timeline.applied++
        if (matchesKey) timeline.matching_key_applied++
      } else if (tokens.includes(signals[kind].requested)) {
        timeline.requested++
        if (matchesKey) timeline.matching_key_requested++
      } else if (tokens.some(token => sandboxEventNames.some(value => value === token))) {
        timeline.other_known++
      } else {
        timeline.unknown++
      }
    }
  }
  return {
    shipment_status: knownTerminal ? 'terminal' : rto ? 'rto_initiated_candidate' :
      statuses.includes('open') ? 'open' : addressStatusCategory(top?.status),
    unsafe_baseline: knownTerminal || unknownStatus || statuses.includes('rto_initiated') ||
      (kind === 'rto' && statuses.includes('rto_requested')),
    expected_state_candidate: expectedState,
    timeline_source: timelineSource.source_status,
    timeline,
  }
}

export function compareProbeTimelines(before: ReturnType<typeof projectProbeEvidence>,
  after: ReturnType<typeof projectProbeEvidence>) {
  const a = before.timeline
  const b = after.timeline
  if (!a || !b || a.truncated || b.truncated) return null
  return { requested_delta: b.requested - a.requested, applied_delta: b.applied - a.applied,
    matching_key_requested_delta: b.matching_key_requested - a.matching_key_requested,
    matching_key_applied_delta: b.matching_key_applied - a.matching_key_applied }
}

// Canonical in-memory fingerprint solely for identifying newly appended/prepended timeline entries.
// Hashes never leave this module.
export function hashEntry(value: unknown): string {
  function canonicalize(node: unknown, depth: number): unknown {
    if (depth >= 8) return '[depth]'
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.slice(0, 64).map(item => canonicalize(item, depth + 1))
    const keys = Object.keys(node).sort().slice(0, 64)
    return keys.map(key => [key, canonicalize((node as Record<string, unknown>)[key], depth + 1)])
  }
  return createHash('sha256').update(JSON.stringify(canonicalize(value, 0)) ?? 'undefined').digest('hex')
}

export function findTimelineSource(rows: { path: string; body: Record<string, unknown> }[]) {
  const found: { path: string; field: (typeof timelineContainerNames)[number]; value: unknown }[] = []
  for (const row of rows) {
    for (const field of timelineContainerNames) {
      if (Object.hasOwn(row.body, field)) found.push({ path: row.path, field, value: own(row.body, field) })
    }
  }
  if (found.length === 0) return { source_status: 'missing' as const, source_field: null, entries: null }
  if (found.length > 1) return { source_status: 'ambiguous' as const, source_field: null, entries: null }
  const first = found[0]!
  if (!Array.isArray(first.value)) return { source_status: 'invalid' as const, source_field: first.field, entries: null }
  return { source_status: 'array' as const, source_field: first.field, entries: first.value }
}

function collectEnumFields(rows: { path: string; body: Record<string, unknown> }[], fieldNames: readonly string[],
  vocabulary: Set<string>) {
  const present: Record<string, string> = {}
  for (const row of rows) {
    for (const name of fieldNames) {
      if (!Object.hasOwn(row.body, name)) continue
      const key = row.path === 'root' ? name : `${row.path}.${name}`
      present[key] = classifyEnumToken(own(row.body, name), vocabulary, true)
    }
  }
  return present
}

function collectBooleanFields(rows: { path: string; body: Record<string, unknown> }[], fieldNames: readonly string[]) {
  const present: Record<string, { type: FieldType; value: boolean | null }> = {}
  for (const row of rows) {
    for (const name of fieldNames) {
      if (!Object.hasOwn(row.body, name)) continue
      const raw = own(row.body, name)
      const key = row.path === 'root' ? name : `${row.path}.${name}`
      present[key] = { type: fieldType(true, raw), value: typeof raw === 'boolean' ? raw : null }
    }
  }
  return present
}

function collectPaymentModeSummary(rows: { path: string; body: Record<string, unknown> }[]) {
  const values: { type: FieldType; category: string }[] = []
  for (const row of rows) {
    if (!Object.hasOwn(row.body, 'payment_mode')) continue
    const raw = own(row.body, 'payment_mode')
    values.push({
      type: fieldType(true, raw),
      category: classifyEnumToken(raw, paymentModeTokenSet, true),
    })
  }
  if (!values.length) return { present: false, type: 'missing' as PaymentModeType, category: 'missing', family: 'missing' as PaymentModeFamily }
  const categories = new Set(values.map(item => item.category))
  const types = new Set(values.map(item => item.type))
  const category = categories.size > 1 ? 'conflicting' : values[0]!.category
  return {
    present: true,
    type: (types.size === 1 ? values[0]!.type : 'mixed') as PaymentModeType,
    category,
    family: paymentModeFamily(category),
  }
}

function isActivePaymentLinkValue(field: (typeof paymentLinkPresenceFields)[number], raw: unknown): boolean {
  if (typeof raw === 'string') return raw.trim().length > 0
  return field === 'payment_link' && raw === true
}

function collectPaymentLinkPresence(rows: { path: string; body: Record<string, unknown> }[]) {
  const present: Record<string, FieldType> = {}
  const active = new Set<(typeof paymentLinkPresenceFields)[number]>()
  for (const row of rows) {
    for (const name of paymentLinkPresenceFields) {
      if (!Object.hasOwn(row.body, name)) continue
      const raw = own(row.body, name)
      const key = row.path === 'root' ? name : `${row.path}.${name}`
      present[key] = fieldType(true, raw)
      if (isActivePaymentLinkValue(name, raw)) active.add(name)
    }
  }
  return { present, active }
}

function hasPaymentLinkSentTrue(group: Record<string, { type: FieldType; value: boolean | null }>) {
  return Object.entries(group).some(([key, entry]) =>
    (key === 'payment_link_sent' || key.endsWith('.payment_link_sent')) && entry.value === true,
  )
}

function collectCorrelationMatches(rows: { path: string; body: Record<string, unknown> }[], requestKey: string) {
  const validKey = requestKey.length > 0
  const present: Record<string, { type: FieldType; matches_request_key: boolean | null }> = {}
  for (const row of rows) {
    for (const name of correlationFields) {
      if (!Object.hasOwn(row.body, name)) continue
      const raw = own(row.body, name)
      const key = row.path === 'root' ? name : `${row.path}.${name}`
      present[key] = {
        type: fieldType(true, raw),
        matches_request_key: validKey && typeof raw === 'string' && raw.length > 0 ? raw === requestKey : null,
      }
    }
  }
  return present
}

function addRecordOpaqueIds(
  row: Record<string, unknown>,
  all: Set<string>,
  byField?: Map<CorrelationField, Set<string>>,
  exclude?: Set<string>,
  requestKey = '',
) {
  for (const name of correlationFields) {
    if (!Object.hasOwn(row, name)) continue
    const raw = own(row, name)
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) continue
    if (requestKey.length > 0 && raw === requestKey) continue
    if (exclude?.has(raw)) continue
    all.add(raw)
    if (byField) {
      let bucket = byField.get(name)
      if (!bucket) {
        bucket = new Set<string>()
        byField.set(name, bucket)
      }
      bucket.add(raw)
    }
  }
}

function collectBaselineOpaqueIds(rows: { path: string; body: Record<string, unknown> }[]) {
  const ids = new Set<string>()
  for (const row of rows) {
    addRecordOpaqueIds(row.body, ids)
    for (const container of timelineContainerNames) {
      if (!Object.hasOwn(row.body, container)) continue
      const value = own(row.body, container)
      if (!Array.isArray(value)) continue
      for (const entry of value.slice(0, timelineLimit)) {
        const entryRow = record(entry)
        if (entryRow) addRecordOpaqueIds(entryRow, ids)
      }
    }
  }
  return ids
}

function extractReceiptOpaqueIds(
  rows: { path: string; body: Record<string, unknown> }[],
  baselineIds: Set<string>,
  requestKey: string,
) {
  const all = new Set<string>()
  const byField = new Map<CorrelationField, Set<string>>()
  for (const row of rows) {
    addRecordOpaqueIds(row.body, all, byField, baselineIds, requestKey)
  }
  return { all, byField }
}

function canonicalEventSignature(inspected: ReturnType<typeof inspectTimelineEntry>): string | null {
  if (!inspected.recognized) return null
  const allTokens = [...new Set(Object.values(inspected.recognized_fields))]
  const nonLifecycle = allTokens.filter(token => classifyEventCategory(token) !== 'lifecycle_status')
  const signatureTokens = (nonLifecycle.length > 0 ? nonLifecycle : allTokens).sort()
  return JSON.stringify([inspected.event_category, signatureTokens])
}

function inspectTimelineEntry(
  entry: unknown,
  requestKey: string,
  receiptIdsByField: Map<CorrelationField, Set<string>>,
  isNew: boolean,
) {
  const row = record(entry)
  if (!row) {
    return {
      is_new: isNew,
      entry_type: fieldType(true, entry),
      recognized: false,
      event_category: 'unrecognized' as EventCategory,
      discriminators: {} as Partial<Record<DiscriminatorField, FieldType>>,
      recognized_fields: {} as Partial<Record<DiscriminatorField, string>>,
      has_matching_request_key: null as boolean | null,
      matching_request_id_fields: [] as CorrelationField[],
      known_boolean_fields: {} as Record<string, boolean>,
      unknown_field_count: 0,
    }
  }
  const discriminators: Partial<Record<DiscriminatorField, FieldType>> = {}
  const recognized_fields: Partial<Record<DiscriminatorField, string>> = {}
  let primaryCategory: EventCategory = 'unrecognized'
  for (const field of eventDiscriminatorFields) {
    if (!Object.hasOwn(row, field)) continue
    const raw = own(row, field)
    discriminators[field] = fieldType(true, raw)
    const token = classifyEnumToken(raw, statusOutcomeTokenSet, true)
    if (token !== 'missing' && token !== 'invalid_type' && token !== 'empty' && token !== 'unrecognized') {
      recognized_fields[field] = token
      const category = classifyEventCategory(token)
      if (primaryCategory === 'unrecognized' || (primaryCategory === 'lifecycle_status' && category !== 'lifecycle_status')) {
        primaryCategory = category
      }
    }
  }
  const matching_request_id_fields: CorrelationField[] = []
  let has_matching_request_key: boolean | null = null
  for (const field of correlationFields) {
    if (!Object.hasOwn(row, field)) continue
    const raw = own(row, field)
    if (typeof raw === 'string' && raw.length > 0) {
      if (requestKey.length > 0) {
        has_matching_request_key = has_matching_request_key === true || raw === requestKey
      }
      if ((requestKey.length === 0 || raw !== requestKey) && receiptIdsByField.get(field)?.has(raw)) {
        matching_request_id_fields.push(field)
      }
    }
  }
  const known_boolean_fields: Record<string, boolean> = {}
  for (const field of [...optOutBooleanFields, ...returnBooleanFields, ...paymentBooleanFields, ...addressBooleanFields]) {
    if (Object.hasOwn(row, field) && typeof own(row, field) === 'boolean') {
      known_boolean_fields[field] = own(row, field) as boolean
    }
  }
  const knownEventKeys = new Set<string>([
    ...eventDiscriminatorFields,
    ...correlationFields,
    ...optOutBooleanFields,
    ...returnBooleanFields,
    ...paymentBooleanFields,
    ...addressBooleanFields,
  ])
  const unknown_field_count = Object.keys(row).filter(name => !knownEventKeys.has(name)).length
  return {
    is_new: isNew,
    entry_type: 'object' as FieldType,
    recognized: Object.keys(recognized_fields).length > 0,
    event_category: primaryCategory,
    discriminators,
    recognized_fields,
    has_matching_request_key,
    matching_request_id_fields,
    known_boolean_fields,
    unknown_field_count,
  }
}

function projectContractDiscoveryInternal(body: unknown, requestKey: string) {
  const rows = collectRows(body)
  const statuses = collectEnumFields(rows, ['status', 'shipment_status', 'delivery_status', 'state'], statusOutcomeTokenSet)
  const outcomes = collectEnumFields(rows, ['outcome'], statusOutcomeTokenSet)
  const paymentStatuses = collectEnumFields(rows, ['payment_status', 'payment_state', 'payment_link_status'], statusOutcomeTokenSet)
  const returnStatuses = collectEnumFields(rows, ['rto_status', 'return_status'], statusOutcomeTokenSet)
  const payment_mode = collectPaymentModeSummary(rows)
  const paymentLink = collectPaymentLinkPresence(rows)
  const outcome_booleans = collectBooleanFields(rows, outcomeBooleanFields)
  const opt_out_booleans = collectBooleanFields(rows, optOutBooleanFields)
  const return_booleans = collectBooleanFields(rows, returnBooleanFields)
  const payment_booleans = collectBooleanFields(rows, paymentBooleanFields)
  const address_booleans = collectBooleanFields(rows, addressBooleanFields)
  const correlation = collectCorrelationMatches(rows, requestKey)
  const timelineSource = findTimelineSource(rows)
  const entries = timelineSource.entries
  const truncated = entries !== null && entries.length > timelineLimit
  const inspected = entries && !truncated ? entries.slice(0, timelineLimit) : null
  return {
    diagnostic_only: true as const,
    statuses,
    outcomes,
    payment_mode,
    payment_statuses: paymentStatuses,
    payment_link_fields: paymentLink.present,
    return_statuses: returnStatuses,
    outcome_booleans,
    opt_out_booleans,
    return_booleans,
    payment_booleans,
    address_booleans,
    correlation,
    timeline: {
      source_status: timelineSource.source_status,
      source_field: timelineSource.source_field,
      entry_count: entries?.length ?? null,
      truncated,
    },
    _rows: rows,
    _entries: inspected,
    _active_payment_link_fields: paymentLink.active,
  }
}

function summarizeBooleanGroup(group: Record<string, { type: FieldType; value: boolean | null }>) {
  const booleans = Object.values(group).filter(item => item.value !== null).map(item => item.value as boolean)
  return {
    fields: group,
    any_true: booleans.includes(true),
    any_false: booleans.includes(false),
    conflicting: booleans.includes(true) && booleans.includes(false),
  }
}

function hasCategoryIn(recordMap: Record<string, string>, matcher: (token: string) => boolean) {
  return Object.values(recordMap).some(matcher)
}

function hasNewCategoryIn(recordMap: Record<string, string>, beforeValues: Set<string>, matcher: (token: string) => boolean) {
  return Object.values(recordMap).some(token => matcher(token) && !beforeValues.has(token))
}

export function projectContractDiscovery(body: unknown, requestKey: string) {
  return stripInternal(projectContractDiscoveryInternal(body, requestKey))
}

function stripInternal(projected: ReturnType<typeof projectContractDiscoveryInternal>) {
  const { _rows: _r, _entries: _e, _active_payment_link_fields: _p, ...publicView } = projected
  return publicView
}

// Synthetic-fixture-only diagnostic comparison.
// Never authorizes business actions or declares successful completion.
export function compareContractDiscovery(
  beforeBody: unknown,
  receiptBody: unknown,
  afterBody: unknown,
  requestKey: string,
) {
  const before = projectContractDiscoveryInternal(beforeBody, requestKey)
  const receipt = projectContractDiscoveryInternal(receiptBody, requestKey)
  const after = projectContractDiscoveryInternal(afterBody, requestKey)

  const baselineIds = collectBaselineOpaqueIds(before._rows)
  const receiptIds = extractReceiptOpaqueIds(receipt._rows, baselineIds, requestKey)
  const afterMatchedRequestKeyFields = new Set<string>()
  const afterMatchedReceiptFields = new Set<string>()
  const afterCrossFieldReceiptFields = new Set<string>()
  for (const row of after._rows) {
    for (const field of correlationFields) {
      if (!Object.hasOwn(row.body, field)) continue
      const raw = own(row.body, field)
      if (typeof raw !== 'string' || raw.length === 0) continue
      const path = row.path === 'root' ? field : `${row.path}.${field}`
      if (requestKey.length > 0 && raw === requestKey) {
        afterMatchedRequestKeyFields.add(path)
      } else if (receiptIds.byField.get(field)?.has(raw)) {
        afterMatchedReceiptFields.add(path)
      } else if (receiptIds.all.has(raw)) {
        afterCrossFieldReceiptFields.add(path)
      }
    }
  }

  let new_entry_count: number | null = null
  let new_event_signature_count: number | null = null
  let metadata_modified_event_count: number | null = null
  let total_unknown_event_count: number | null = null
  let new_unknown_event_count: number | null = null
  const baseline_recognized_events: ReturnType<typeof inspectTimelineEntry>[] = []
  const new_recognized_events: ReturnType<typeof inspectTimelineEntry>[] = []
  const new_unknown_events: ReturnType<typeof inspectTimelineEntry>[] = []
  const newEventCategories = new Set<EventCategory>()

  if (after._entries && before._entries === null) {
    total_unknown_event_count = 0
    for (const entry of after._entries) {
      const inspected = inspectTimelineEntry(entry, requestKey, receiptIds.byField, false)
      if (!inspected.recognized) total_unknown_event_count++
    }
  } else if (after._entries && before._entries !== null) {
    const beforeHashCounts = new Map<string, number>()
    const beforeSigCounts = new Map<string, number>()
    for (const entry of before._entries) {
      const fp = hashEntry(entry)
      beforeHashCounts.set(fp, (beforeHashCounts.get(fp) ?? 0) + 1)
      const sig = canonicalEventSignature(inspectTimelineEntry(entry, requestKey, receiptIds.byField, false))
      if (sig !== null) beforeSigCounts.set(sig, (beforeSigCounts.get(sig) ?? 0) + 1)
    }

    const entryPrefix = after.timeline.source_field ? `${after.timeline.source_field}[]` : 'timeline[]'
    const exactMatch = new Array<boolean>(after._entries.length).fill(false)
    const baselineInspected = new Array<ReturnType<typeof inspectTimelineEntry> | null>(after._entries.length).fill(null)

    // Pass 1: consume exact unchanged entries before checking signatures so reordered
    // or prepended new duplicates never steal a baseline entry's signature slot.
    for (let i = 0; i < after._entries.length; i++) {
      const entry = after._entries[i]
      const fp = hashEntry(entry)
      const count = beforeHashCounts.get(fp) ?? 0
      if (count > 0) {
        exactMatch[i] = true
        beforeHashCounts.set(fp, count - 1)
        const inspected = inspectTimelineEntry(entry, requestKey, receiptIds.byField, false)
        baselineInspected[i] = inspected
        const sig = canonicalEventSignature(inspected)
        if (sig !== null) {
          const sigCount = beforeSigCounts.get(sig) ?? 0
          if (sigCount > 0) beforeSigCounts.set(sig, sigCount - 1)
        }
      }
    }

    new_entry_count = 0
    new_event_signature_count = 0
    metadata_modified_event_count = 0
    total_unknown_event_count = 0
    new_unknown_event_count = 0

    // Pass 2: classify unmatched entries using the remaining event signature multiset.
    for (let i = 0; i < after._entries.length; i++) {
      if (exactMatch[i]) {
        const inspected = baselineInspected[i]!
        if (inspected.recognized) {
          if (baseline_recognized_events.length < maxBaselineRecognizedEvents) {
            baseline_recognized_events.push(inspected)
          }
        } else {
          total_unknown_event_count++
        }
        continue
      }

      const entry = after._entries[i]
      new_entry_count++
      const inspected = inspectTimelineEntry(entry, requestKey, receiptIds.byField, true)
      let sigIsNew = false
      if (inspected.recognized) {
        const sig = canonicalEventSignature(inspected)!
        const sigCount = beforeSigCounts.get(sig) ?? 0
        if (sigCount > 0) {
          beforeSigCounts.set(sig, sigCount - 1)
          metadata_modified_event_count++
        } else {
          sigIsNew = true
          new_event_signature_count++
          newEventCategories.add(inspected.event_category)
        }
        if (new_recognized_events.length < maxNewRecognizedEvents) new_recognized_events.push(inspected)
      } else {
        total_unknown_event_count++
        new_unknown_event_count++
        if (new_unknown_events.length < maxNewUnknownEvents) new_unknown_events.push(inspected)
      }

      if (!inspected.recognized || sigIsNew) {
        const entryRow = record(entry)
        if (entryRow) {
          for (const field of correlationFields) {
            if (!Object.hasOwn(entryRow, field)) continue
            const raw = own(entryRow, field)
            if (typeof raw !== 'string' || raw.length === 0) continue
            const path = `${entryPrefix}.${field}`
            if (requestKey.length > 0 && raw === requestKey) {
              afterMatchedRequestKeyFields.add(path)
            } else if (receiptIds.byField.get(field)?.has(raw)) {
              afterMatchedReceiptFields.add(path)
            } else if (receiptIds.all.has(raw)) {
              afterCrossFieldReceiptFields.add(path)
            }
          }
        }
      }
    }
  }

  const beforeStatusSet = new Set(Object.values(before.statuses))
  const beforePaymentStatusSet = new Set(Object.values(before.payment_statuses))
  const beforeReturnStatusSet = new Set(Object.values(before.return_statuses))
  const matchedRequestKeyFields = [...afterMatchedRequestKeyFields].sort()
  const matchedReceiptFields = [...afterMatchedReceiptFields].sort()
  const crossFieldReceiptFields = [...afterCrossFieldReceiptFields].sort()
  const optOutBefore = summarizeBooleanGroup(before.opt_out_booleans)
  const optOutReceipt = summarizeBooleanGroup(receipt.opt_out_booleans)
  const optOutAfter = summarizeBooleanGroup(after.opt_out_booleans)
  const returnBefore = summarizeBooleanGroup(before.return_booleans)
  const returnReceipt = summarizeBooleanGroup(receipt.return_booleans)
  const returnAfter = summarizeBooleanGroup(after.return_booleans)

  const paymentLinkPresentInReceipt = receipt._active_payment_link_fields.size > 0
  const paymentLinkPresentInAfter = [...after._active_payment_link_fields].some(
    field => !before._active_payment_link_fields.has(field),
  )
  const beforePaymentLinkSent = hasPaymentLinkSentTrue(before.payment_booleans)
  const receiptPaymentLinkSentNew = !beforePaymentLinkSent && hasPaymentLinkSentTrue(receipt.payment_booleans)
  const afterPaymentLinkSentNew = !beforePaymentLinkSent && hasPaymentLinkSentTrue(after.payment_booleans)
  const afterModeTransitionObserved =
    before.payment_mode.family === 'cod' &&
    (after.payment_mode.family === 'prepaid' || after.payment_mode.family === 'online_paid')
  const receiptModeIndicatesConversion =
    receipt.payment_mode.family === 'prepaid' || receipt.payment_mode.family === 'online_paid'
  const receiptOutcomeOrStatusIndicatesConversion =
    hasCategoryIn(receipt.outcomes, token => paymentConversionSet.has(token)) ||
    hasCategoryIn(receipt.statuses, token => paymentConversionSet.has(token))
  const newAfterPaymentStatusConversion =
    hasNewCategoryIn(after.payment_statuses, beforePaymentStatusSet, token => paymentConversionSet.has(token))

  const payment_signals = {
    mode_before: before.payment_mode,
    mode_receipt: receipt.payment_mode,
    mode_after: after.payment_mode,
    receipt_mode_indicates_conversion: receiptModeIndicatesConversion,
    receipt_outcome_or_status_indicates_conversion: receiptOutcomeOrStatusIndicatesConversion,
    after_mode_transition_observed: afterModeTransitionObserved,
    conversion_observed:
      afterModeTransitionObserved ||
      newAfterPaymentStatusConversion ||
      newEventCategories.has('payment_conversion'),
    link_initiation_observed:
      (receipt.payment_mode.family === 'payment_link_pending' && before.payment_mode.family !== 'payment_link_pending') ||
      (after.payment_mode.family === 'payment_link_pending' && before.payment_mode.family !== 'payment_link_pending') ||
      hasCategoryIn(receipt.outcomes, token => paymentLinkInitiationSet.has(token)) ||
      hasCategoryIn(receipt.statuses, token => paymentLinkInitiationSet.has(token)) ||
      hasNewCategoryIn(receipt.payment_statuses, beforePaymentStatusSet, token => paymentLinkInitiationSet.has(token)) ||
      hasNewCategoryIn(after.payment_statuses, beforePaymentStatusSet, token => paymentLinkInitiationSet.has(token)) ||
      paymentLinkPresentInReceipt ||
      paymentLinkPresentInAfter ||
      receiptPaymentLinkSentNew ||
      afterPaymentLinkSentNew ||
      newEventCategories.has('payment_link_initiation'),
    payment_link_field_present_in_receipt: paymentLinkPresentInReceipt,
    payment_link_field_present_in_after: paymentLinkPresentInAfter,
  }

  const return_signals = {
    initiation_observed:
      hasCategoryIn(receipt.statuses, token => returnInitiationSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => returnInitiationSet.has(token)) ||
      hasNewCategoryIn(receipt.return_statuses, beforeReturnStatusSet, token => returnInitiationSet.has(token)) ||
      hasNewCategoryIn(after.statuses, beforeStatusSet, token => returnInitiationSet.has(token)) ||
      hasNewCategoryIn(after.return_statuses, beforeReturnStatusSet, token => returnInitiationSet.has(token)) ||
      newEventCategories.has('return_initiation') ||
      (returnReceipt.any_true || (returnAfter.any_true && !returnBefore.any_true)),
    completion_observed:
      hasCategoryIn(receipt.statuses, token => returnCompletionSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => returnCompletionSet.has(token)) ||
      hasNewCategoryIn(receipt.return_statuses, beforeReturnStatusSet, token => returnCompletionSet.has(token)) ||
      hasNewCategoryIn(after.statuses, beforeStatusSet, token => returnCompletionSet.has(token)) ||
      hasNewCategoryIn(after.return_statuses, beforeReturnStatusSet, token => returnCompletionSet.has(token)) ||
      newEventCategories.has('return_completion'),
    booleans_before: returnBefore,
    booleans_receipt: returnReceipt,
    booleans_after: returnAfter,
  }

  const opt_out_signals = {
    initiation_observed:
      hasCategoryIn(receipt.statuses, token => optOutInitiationSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => optOutInitiationSet.has(token)) ||
      newEventCategories.has('opt_out_initiation'),
    suppression_observed:
      hasCategoryIn(receipt.statuses, token => optOutSuppressionSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => optOutSuppressionSet.has(token)) ||
      hasNewCategoryIn(after.statuses, beforeStatusSet, token => optOutSuppressionSet.has(token)) ||
      newEventCategories.has('opt_out_suppression') ||
      optOutReceipt.any_true || (optOutAfter.any_true && !optOutBefore.any_true),
    booleans_before: optOutBefore,
    booleans_receipt: optOutReceipt,
    booleans_after: optOutAfter,
  }

  const address_signals = {
    update_request_observed:
      hasCategoryIn(receipt.statuses, token => addressRequestSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => addressRequestSet.has(token)) ||
      newEventCategories.has('address_update_request'),
    update_applied_observed:
      hasCategoryIn(receipt.statuses, token => addressAppliedSet.has(token)) ||
      hasCategoryIn(receipt.outcomes, token => addressAppliedSet.has(token)) ||
      hasNewCategoryIn(after.statuses, beforeStatusSet, token => addressAppliedSet.has(token)) ||
      newEventCategories.has('address_update_applied'),
    booleans_receipt: summarizeBooleanGroup(receipt.address_booleans),
    booleans_after: summarizeBooleanGroup(after.address_booleans),
  }

  const timelineDelta = before.timeline.entry_count !== null && after.timeline.entry_count !== null &&
    !before.timeline.truncated && !after.timeline.truncated
    ? after.timeline.entry_count - before.timeline.entry_count : null

  return {
    diagnostic_only: true as const,
    shipment_status_vs_outcome: {
      before_statuses: before.statuses,
      receipt_statuses: receipt.statuses,
      receipt_outcomes: receipt.outcomes,
      receipt_outcome_booleans: receipt.outcome_booleans,
      after_statuses: after.statuses,
      after_outcomes: after.outcomes,
    },
    payment_signals,
    return_signals,
    opt_out_signals,
    address_signals,
    request_identifiers: {
      receipt: receipt.correlation,
      after: after.correlation,
      exact_request_key_matched_in_after: {
        matched: matchedRequestKeyFields.length > 0,
        fields: matchedRequestKeyFields,
      },
      receipt_identifier_matched_in_after: {
        matched: matchedReceiptFields.length > 0,
        fields: matchedReceiptFields,
      },
      receipt_identifier_cross_field_matched_in_after: {
        matched: crossFieldReceiptFields.length > 0,
        fields: crossFieldReceiptFields,
      },
    },
    timeline: {
      before: stripInternal(before).timeline,
      after: stripInternal(after).timeline,
      entry_count_delta: timelineDelta,
      new_entry_count,
      new_event_signature_count,
      metadata_modified_event_count,
      total_unknown_event_count,
      new_unknown_event_count,
      baseline_recognized_events,
      new_recognized_events,
      new_unknown_events,
    },
  }
}
