import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fields, pin } from '../address.ts'
import type { ReattemptWire } from './read-json.ts'
import type { BaselineEligibility, DeliveryAction, DeliveryEvidence, DeliveryEvidenceSource } from './delivery-actions.ts'
import {
  asEnvelopeRecord,
  collectEnvelopeRows,
  envelopeKeyStatus,
  hasAnyReturnBooleanTrue,
  hasAnyReturnCompletionBooleanTrue,
  hasAnyReturnInitiationBooleanFalse,
  hasErrorValue,
  hasInvalidReturnBoolean,
  matchEnvelopeAwb,
  normalizeContractToken,
  ownField,
  returnBooleanFields,
  returnStatusFields,
  returnStatusesInert,
  splitConflictTokenParts,
  splitContractTokenParts,
  validateEnvelopeAddresses,
  type EnvelopeRow,
} from './envelope.ts'

// Provider-specific runtime evidence adapters backed strictly by verified
// operator-run synthetic sandbox observations. Never imports diagnostic scripts.

const timelineLimit = 256
const timelineFields = [
  'timeline', 'events', 'history', 'shipment_timeline', 'shipment_events',
  'tracking_events', 'status_history', 'event_history',
] as const
const discriminatorFields = [
  'event', 'event_type', 'type', 'action', 'action_type', 'event_name',
  'status', 'outcome', 'state', 'kind', 'code', 'name',
] as const
const statusFields = ['status', 'shipment_status', 'delivery_status', 'state'] as const
const paymentModeFields = ['payment_mode'] as const
const paymentLinkUrlFields = ['payment_url', 'checkout_url', 'pay_url'] as const
const optOutAliasFields = [
  'opted_out', 'opt_out', 'is_opted_out', 'suppressed', 'is_suppressed',
  'do_not_contact', 'dnc', 'dnd', 'unsubscribed', 'contact_suppressed',
  'communication_suppressed', 'outreach_suppressed', 'messaging_disabled', 'notifications_disabled',
] as const
const outcomeBooleanFields = ['ok', 'success', 'accepted', 'updated'] as const
const addressFieldNames = ['line1', 'landmark', 'city', 'pincode'] as const
const addressBodySchema = z.strictObject({
  line1: fields.shape.line,
  landmark: fields.shape.landmark,
  city: fields.shape.city,
  pincode: pin,
})

const addressBaselineStatuses = new Set(['ndr', 'open', 'ndr_open', 'address_issue', 'undelivered'])
const addressAfterStatuses = new Set([
  ...addressBaselineStatuses, 'ok', 'success', 'succeeded', 'applied', 'updated', 'confirmed', 'address_updated',
])
const prepaidBaselineStatuses = new Set(['ndr', 'open', 'ndr_open', 'undelivered'])
const prepaidAlreadyAppliedStatuses = new Set([...prepaidBaselineStatuses, 'prepaid_pending', 'payment_link_sent'])
const prepaidAfterStatuses = new Set([
  ...prepaidBaselineStatuses, 'ok', 'success', 'succeeded', 'payment_link_sent', 'prepaid_pending',
])
const rtoBaselineStatuses = new Set(['ndr', 'open', 'ndr_open', 'undelivered', 'customer_refused'])
const optOutBaselineStatuses = new Set([
  'ndr', 'open', 'ndr_open', 'undelivered', 'address_issue',
  'customer_refused', 'cod_not_ready', 'customer_not_reachable', 'future_delivery_requested',
])
const optOutAlreadyAppliedStatuses = new Set([...optOutBaselineStatuses, 'opted_out', 'opt_out', 'suppressed'])
const optOutAfterStatuses = new Set([
  ...optOutBaselineStatuses, 'ok', 'success', 'succeeded', 'accepted', 'updated', 'confirmed',
  'opted_out', 'opt_out', 'suppressed',
])
const codModeTokens = new Set(['cod', 'cash_on_delivery'])
const alreadyPrepaidModeTokens = new Set(['prepaid', 'prepaid_pending'])

function hasOutcomeConflict(rows: EnvelopeRow[]): boolean {
  for (const { row } of rows) {
    if (ownField(row, 'pending') !== undefined && ownField(row, 'pending') !== false) return true
    for (const field of outcomeBooleanFields) {
      if (Object.hasOwn(row, field) && ownField(row, field) !== true) return true
    }
    if (hasErrorValue(ownField(row, 'error')) || hasErrorValue(ownField(row, 'errors'))) return true
  }
  return false
}

// Conservative exact full-value normalizer for the observed ["rto", "confirmed"] token pair.
// Preserves word ordering and rejects extra words, negation, substrings and unsafe patterns.
export function isRtoConfirmedToken(value: unknown): boolean {
  const parts = splitContractTokenParts(value)
  return parts !== null && parts.length === 2 && parts[0] === 'rto' && parts[1] === 'confirmed'
}

function statusesAllowed(rows: EnvelopeRow[], allowed: Set<string>, includeOutcome = true): boolean {
  const fieldsToCheck = includeOutcome ? [...statusFields, 'outcome'] : [...statusFields]
  for (const { row } of rows) {
    for (const field of fieldsToCheck) {
      if (!Object.hasOwn(row, field)) continue
      const token = normalizeContractToken(ownField(row, field))
      if (!token || !allowed.has(token)) return false
    }
  }
  return returnStatusesInert(rows)
}

function rtoConfirmedStatusCheck(rows: EnvelopeRow[], requirePresent: boolean): boolean {
  let seen = false
  for (const { row } of rows) {
    for (const field of [...statusFields, 'outcome', ...returnStatusFields] as const) {
      if (!Object.hasOwn(row, field)) continue
      if (!isRtoConfirmedToken(ownField(row, field))) return false
      seen = true
    }
  }
  return !requirePresent || seen
}

function paymentModeState(rows: EnvelopeRow[]): 'missing' | 'invalid' | 'cod' | 'prepaid' | 'prepaid_pending' | 'other' {
  const values: string[] = []
  for (const { row } of rows) {
    for (const field of paymentModeFields) {
      if (!Object.hasOwn(row, field)) continue
      const token = normalizeContractToken(ownField(row, field))
      if (!token) return 'invalid'
      values.push(token)
    }
  }
  if (!values.length) return 'missing'
  const unique = new Set(values)
  if (unique.size > 1) {
    if ([...unique].every(value => codModeTokens.has(value))) return 'cod'
    return 'invalid'
  }
  const single = values[0]!
  if (codModeTokens.has(single)) return 'cod'
  if (single === 'prepaid_pending') return 'prepaid_pending'
  if (single === 'prepaid') return 'prepaid'
  return 'other'
}

type PaymentLinkFieldState = 'active' | 'inactive' | 'absent' | 'invalid'

// Distinguish absent optional link fields from explicitly inactive, invalid or contradictory evidence.
function inspectPaymentLinkFields(rows: EnvelopeRow[]): PaymentLinkFieldState {
  let hasActive = false
  let hasInactive = false
  for (const { row } of rows) {
    if (Object.hasOwn(row, 'payment_link')) {
      const raw = ownField(row, 'payment_link')
      if (raw === true || (typeof raw === 'string' && raw.trim().length > 0)) hasActive = true
      else if (raw === false || raw === null || typeof raw === 'string') hasInactive = true
      else return 'invalid'
    }
    for (const field of paymentLinkUrlFields) {
      if (!Object.hasOwn(row, field)) continue
      const raw = ownField(row, field)
      if (typeof raw === 'string' && raw.trim().length > 0) hasActive = true
      else if (raw === null || typeof raw === 'string') hasInactive = true
      else return 'invalid'
    }
  }
  if (hasActive && hasInactive) return 'invalid'
  if (hasActive) return 'active'
  return hasInactive ? 'inactive' : 'absent'
}

function paymentLinkSentState(rows: EnvelopeRow[]): 'absent' | boolean | 'invalid' {
  let seen = false
  let value: boolean | null = null
  for (const { row } of rows) {
    if (!Object.hasOwn(row, 'payment_link_sent')) continue
    seen = true
    const raw = ownField(row, 'payment_link_sent')
    if (typeof raw !== 'boolean') return 'invalid'
    if (value === null) value = raw
    else if (value !== raw) return 'invalid'
  }
  return seen ? value! : 'absent'
}

function strictOptedOutValue(rows: EnvelopeRow[]): boolean | null | 'missing' {
  let seen = false
  let value: boolean | null = null
  for (const { row } of rows) {
    if (!Object.hasOwn(row, 'opted_out')) continue
    seen = true
    const raw = ownField(row, 'opted_out')
    if (typeof raw !== 'boolean') return null
    if (value === null) value = raw
    else if (value !== raw) return null
  }
  return seen ? value : 'missing'
}

function hasSuppressionAliasValue(rows: EnvelopeRow[], target: boolean): boolean {
  return rows.some(({ row }) => optOutAliasFields.some(field => ownField(row, field) === target))
}

function hasInvalidSuppressionAlias(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => optOutAliasFields.some(field =>
    Object.hasOwn(row, field) && typeof ownField(row, field) !== 'boolean'))
}

function singleTimeline(rows: EnvelopeRow[]): unknown[] | null {
  let found: unknown = undefined
  let count = 0
  for (const { row } of rows) {
    for (const field of timelineFields) {
      if (!Object.hasOwn(row, field)) continue
      count++
      found = ownField(row, field)
    }
  }
  if (count !== 1 || !Array.isArray(found) || found.length > timelineLimit) return null
  if (found.some(entry => asEnvelopeRecord(entry) === null)) return null
  return found
}

function comparableTimelines(beforeRows: EnvelopeRow[], afterRows: EnvelopeRow[]): {
  beforeTimeline: unknown[]
  afterTimeline: unknown[]
} | null {
  const beforeTimeline = singleTimeline(beforeRows)
  const afterTimeline = singleTimeline(afterRows)
  if (!beforeTimeline || !afterTimeline || afterTimeline.length < beforeTimeline.length) return null
  return { beforeTimeline, afterTimeline }
}

function hashEntry(value: unknown): string {
  function canonicalize(node: unknown, depth: number): unknown {
    if (depth >= 8) return '[depth]'
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.slice(0, 64).map(item => canonicalize(item, depth + 1))
    const keys = Object.keys(node).sort().slice(0, 64)
    return keys.map(key => [key, canonicalize((node as Record<string, unknown>)[key], depth + 1)])
  }
  return createHash('sha256').update(JSON.stringify(canonicalize(value, 0)) ?? 'undefined').digest('hex')
}

function entryDiscriminatorValues(entry: unknown): { field: string; normalized: string | null; raw: unknown }[] {
  const row = asEnvelopeRecord(entry)
  if (!row) return []
  const result: { field: string; normalized: string | null; raw: unknown }[] = []
  for (const field of discriminatorFields) {
    if (!Object.hasOwn(row, field)) continue
    const raw = ownField(row, field)
    result.push({ field, normalized: normalizeContractToken(raw), raw })
  }
  return result
}

function entrySignature(entry: unknown): string | null {
  const eventFields = ['awb', 'awb_number', 'idempotency_key', 'pending', ...outcomeBooleanFields,
    ...optOutAliasFields, ...returnBooleanFields, ...returnStatusFields]
  const signature = []
  let seenDiscriminator = false
  for (const { path, row } of collectEnvelopeRows(entry)) {
    const values = entryDiscriminatorValues(row)
    if (values.some(item => item.normalized === null)) return null
    if (values.length) seenDiscriminator = true
    const evidence = [
      ...values.map(item => [item.field, item.normalized]),
      ...eventFields.filter(field => Object.hasOwn(row, field)).map(field => [field, ownField(row, field)]),
      ...['error', 'errors'].filter(field => Object.hasOwn(row, field)).map(field => [field, hasErrorValue(ownField(row, field))]),
    ]
    if (evidence.length) signature.push([path, evidence])
  }
  return seenDiscriminator ? JSON.stringify(signature) : null
}

// Two-pass exact-then-signature multiset diff so metadata-only edits on existing
// events are allowed, but removed history or changed evidence cannot corroborate a write.
function newTimelineEntries(beforeEntries: unknown[], afterEntries: unknown[]): unknown[] | null {
  const beforeHashes = new Map<string, number>()
  const beforeSigs = new Map<string, number>()
  const exactKey = (entry: unknown, sig: string | null) => JSON.stringify([hashEntry(entry), sig])
  for (const entry of beforeEntries) {
    const sig = entrySignature(entry)
    const fp = exactKey(entry, sig)
    beforeHashes.set(fp, (beforeHashes.get(fp) ?? 0) + 1)
    if (sig !== null) beforeSigs.set(sig, (beforeSigs.get(sig) ?? 0) + 1)
  }

  const exactMatched = new Array<boolean>(afterEntries.length).fill(false)
  for (let i = 0; i < afterEntries.length; i++) {
    const sig = entrySignature(afterEntries[i])
    const fp = exactKey(afterEntries[i], sig)
    const count = beforeHashes.get(fp) ?? 0
    if (count > 0) {
      exactMatched[i] = true
      beforeHashes.set(fp, count - 1)
      if (sig !== null) {
        const sigCount = beforeSigs.get(sig) ?? 0
        if (sigCount > 0) beforeSigs.set(sig, sigCount - 1)
      }
    }
  }

  const trulyNew: unknown[] = []
  for (let i = 0; i < afterEntries.length; i++) {
    if (exactMatched[i]) continue
    const sig = entrySignature(afterEntries[i])
    if (sig !== null) {
      const sigCount = beforeSigs.get(sig) ?? 0
      if (sigCount > 0) {
        beforeSigs.set(sig, sigCount - 1)
        continue
      }
    }
    trulyNew.push(afterEntries[i])
  }
  return afterEntries.length - trulyNew.length === beforeEntries.length ? trulyNew : null
}

function entryMatchesExact(
  entry: unknown,
  matcher: (raw: unknown) => boolean,
  expectedAwb: string,
  mode: 'non_rto' | 'rto',
): boolean {
  const entryRows = collectEnvelopeRows(entry)
  if (!entryRows.length || hasOutcomeConflict(entryRows) || hasInvalidReturnBoolean(entryRows)) return false
  if (matchEnvelopeAwb(entryRows, expectedAwb) === false) return false
  if (mode === 'non_rto') {
    if (hasAnyReturnBooleanTrue(entryRows) || !returnStatusesInert(entryRows)) return false
  } else {
    if (hasAnyReturnInitiationBooleanFalse(entryRows) || hasAnyReturnCompletionBooleanTrue(entryRows)) return false
    for (const { row } of entryRows) {
      for (const field of returnStatusFields) {
        if (Object.hasOwn(row, field) && !isRtoConfirmedToken(ownField(row, field))) return false
      }
    }
  }
  // Every present discriminator must either match the target or be a harmless lifecycle marker ('ndr').
  return entryDiscriminatorValues(entry).some(item => matcher(item.raw)) &&
    entryRows.every(({ row }) => entryDiscriminatorValues(row)
      .every(item => matcher(item.raw) || item.normalized === 'ndr'))
}

const optOutConflictParts = new Set([
  'fail', 'failed', 'failing', 'failure', 'reject', 'rejected', 'rejection',
  'cancel', 'cancelled', 'canceled', 'cancellation', 'deny', 'denied',
  'decline', 'declined', 'error', 'errors', 'err', 'invalid',
  'block', 'blocked', 'unauthorized', 'forbidden', 'refused',
  'unavailable', 'timeout', 'timedout', 'abort', 'aborted',
  'ignored', 'skipped', 'unprocessed', 'unapplied', 'unconfirmed',
  'incomplete', 'unsuppressed', 'pending', 'queued', 'processing',
  'requested', 'deferred', 'retry', 'retrying', 'scheduled',
  'revert', 'reverted', 'reverse', 'reversed', 'reversal',
  'revoke', 'revoked', 'rollback', 'rolledback', 'undo', 'undone',
  'withdraw', 'withdrawn', 'reset', 'restore', 'restored',
  'reenable', 'reenabled', 'reactivate', 'reactivated',
  'resubscribe', 'resubscribed', 'resubscription', 'resub', 'optin',
  'rto', 'return', 'returned', 'returning', 'refund', 'refunded',
  'payment', 'prepaid', 'paid', 'cod', 'checkout', 'invoice',
  'address', 'pincode', 'reattempt', 'reschedule', 'rescheduled',
  'delivered', 'dispatched', 'shipped', 'picked', 'pickup',
])
const optOutConflictCompact = new Set([
  'optoutfailed', 'optoutfailure', 'notoptedout', 'notsuppressed',
  'unsuppressed', 'desuppressed', 'resubscribed', 'resubscribe',
  'optedin', 'optin', 'rtoinitiated', 'rtoconfirmed',
  'rtocancelled', 'rtocanceled', 'rtocompleted', 'rtonotconfirmed',
  'outreachresumed', 'messagingresumed', 'contactresumed',
])
const optOutSubscribeParts = new Set(['subscribe', 'subscribed', 'subscription', 'sub'])
const optOutReactivateParts = new Set([
  'enable', 'enabled', 'activate', 'activated', 'start', 'started',
  'open', 'opened', 'resume', 'resumed', 'instate', 'instated',
])
const optOutChannelTargetParts = new Set([
  'outreach', 'contact', 'contacts', 'messaging', 'message', 'messages',
  'communication', 'communications', 'notification', 'notifications',
])
const optOutResumptionParts = new Set(['resume', 'resumed', 'resuming', 'resumption'])
const optOutChannelResumptionParts = new Set([
  ...optOutResumptionParts,
  'restart', 'restarted', 'restarting', 'enable', 'enabled', 'unblock', 'unblocked',
])
const optOutSuppressionTargetParts = new Set([
  'suppression', 'suppress', 'suppressed', 'optout', 'dnc', 'dnd', 'unsubscribe', 'unsubscribed',
])
const optOutSuppressionRemovalParts = new Set([
  'remove', 'removed', 'removal', 'clear', 'cleared', 'delete', 'deleted', 'deletion',
  'lift', 'lifted', 'disable', 'disabled', 'unset', 'expire', 'expired', 'inactive', 'off',
])
const optOutUndoTargetParts = new Set([
  'suppressed', 'suppress', 'suppression', 'dnc', 'dnd', 'opted', 'opt', 'optout', 'applied', 'confirmed',
])
const optOutNegatedTargetParts = new Set([
  'opted', 'opt', 'optout', 'suppressed', 'suppress', 'suppression', 'applied', 'confirmed',
  'completed', 'saved', 'updated', 'recorded', 'processed', 'active', 'enabled', 'valid',
  'dnc', 'dnd', 'unsubscribed', 'unsubscribe',
])

function hasOptOutEventConflict(raw: unknown): boolean {
  const parts = splitConflictTokenParts(raw)
  if (!parts) return true
  if (optOutConflictCompact.has(parts.join(''))) return true
  for (let i = 0; i < parts.length; i++) {
    const prev = parts[i - 1]
    const curr = parts[i]!
    if (optOutConflictParts.has(curr)) return true
    if ((prev === 'opt' || prev === 'opted') && curr === 'in') return true
    if (prev === 'in' && curr === 'progress') return true
    if (prev === 'rolled' && curr === 'back') return true
    if (optOutSubscribeParts.has(curr) && prev !== 'un' && prev !== 'non') return true
    if (prev === 're' && optOutReactivateParts.has(curr)) return true
    if (prev !== undefined && (
      (optOutChannelTargetParts.has(prev) && optOutChannelResumptionParts.has(curr)) ||
      (optOutChannelResumptionParts.has(prev) && optOutChannelTargetParts.has(curr))
    )) return true
    if (prev !== undefined && (
      (optOutSuppressionTargetParts.has(prev) && optOutSuppressionRemovalParts.has(curr)) ||
      (optOutSuppressionRemovalParts.has(prev) && optOutSuppressionTargetParts.has(curr))
    )) return true
    const prev2 = parts[i - 2]
    const prev3 = parts[i - 3]
    const isOptOutPair = (first?: string, second?: string) => (first === 'opt' || first === 'opted') && second === 'out'
    if (prev2 !== undefined && prev !== undefined && (
      (isOptOutPair(prev2, prev) && optOutSuppressionRemovalParts.has(curr)) ||
      (optOutSuppressionRemovalParts.has(prev2) && isOptOutPair(prev, curr))
    )) return true
    const isDoNotTargetTriple = (first?: string, second?: string, third?: string) =>
      first === 'do' && second === 'not' && (third === 'contact' || third === 'disturb')
    if (prev3 !== undefined && prev2 !== undefined && prev !== undefined && (
      (isDoNotTargetTriple(prev3, prev2, prev) && optOutSuppressionRemovalParts.has(curr)) ||
      (optOutSuppressionRemovalParts.has(prev3) && isDoNotTargetTriple(prev2, prev, curr))
    )) return true
    if ((prev === 'un' || prev === 'de') && optOutUndoTargetParts.has(curr)) return true
    if ((prev === 'not' || prev === 'non' || prev === 'no') && optOutNegatedTargetParts.has(curr)) return true
  }
  return false
}

function validateOptOutNewEntries(entries: unknown[], wire: ReattemptWire): 'match' | 'mismatch' | 'absent' | null {
  let eventKey: 'match' | 'mismatch' | 'absent' = 'absent'
  for (const entry of entries) {
    const entryRows = collectEnvelopeRows(entry)
    if (!entryRows.length || hasOutcomeConflict(entryRows)) return null
    if (hasInvalidReturnBoolean(entryRows) || hasAnyReturnBooleanTrue(entryRows) || !returnStatusesInert(entryRows)) return null
    if (matchEnvelopeAwb(entryRows, wire.awb) === false) return null
    const entryOptedOut = strictOptedOutValue(entryRows)
    if (entryOptedOut === false || entryOptedOut === null || hasInvalidSuppressionAlias(entryRows) ||
      hasSuppressionAliasValue(entryRows, false)) return null
    let seenDiscriminator = false
    for (const { row } of entryRows) {
      const values = entryDiscriminatorValues(row)
      if (values.length) seenDiscriminator = true
      if (values.some(item => item.normalized === null || hasOptOutEventConflict(item.raw))) return null
    }
    if (!seenDiscriminator) return null
    const keyState = envelopeKeyStatus(entryRows, wire.idempotencyKey, true)
    if (keyState === 'mismatch') return null
    if (keyState === 'match') eventKey = 'match'
  }
  return eventKey
}

function resolveEvidenceSource(
  receiptKey: 'match' | 'mismatch' | 'absent',
  afterKey: 'match' | 'mismatch' | 'absent',
  eventKey: 'match' | 'mismatch' | 'absent',
): DeliveryEvidenceSource | null {
  if (receiptKey === 'mismatch' || afterKey === 'mismatch' || eventKey === 'mismatch') return null
  if (receiptKey === 'match') return 'keyed_receipt'
  if (eventKey === 'match' || afterKey === 'match') return 'keyed_readback'
  return 'sync_corroborated'
}

function parseAddressWireBody(raw: string) {
  try {
    const parsed = addressBodySchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function sameAddress(actual: z.infer<typeof addressBodySchema>, expected: z.infer<typeof addressBodySchema>): boolean {
  return actual.line1 === expected.line1 && actual.landmark === expected.landmark &&
    actual.city === expected.city && actual.pincode === expected.pincode
}

function validBaselineAddressValue(name: (typeof addressFieldNames)[number], value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (name === 'pincode') return pin.safeParse(value).success
  return value.trim().length > 0 && value.length <= 512 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

type ParsedBaselineAddress = { values: Partial<Record<(typeof addressFieldNames)[number], string>>; count: number }

function parseBaselineAddressObject(raw: unknown): ParsedBaselineAddress | null {
  const obj = asEnvelopeRecord(raw)
  if (!obj) return null
  const keys = Object.keys(obj)
  if (keys.some(key => !addressFieldNames.some(name => name === key))) return null
  const values: Partial<Record<(typeof addressFieldNames)[number], string>> = {}
  let count = 0
  for (const name of addressFieldNames) {
    if (!Object.hasOwn(obj, name)) continue
    const val = ownField(obj, name)
    if (!validBaselineAddressValue(name, val)) return null
    values[name] = val
    count++
  }
  return count >= 3 ? { values, count } : null
}

function sameBaselineAddress(left: ParsedBaselineAddress, right: ParsedBaselineAddress): boolean {
  if (left.count !== right.count) return false
  return addressFieldNames.every(name =>
    Object.hasOwn(left.values, name) === Object.hasOwn(right.values, name) &&
    left.values[name] === right.values[name])
}

function checkBaselineAddress(rows: EnvelopeRow[], expectedBody: string): BaselineEligibility {
  const expected = parseAddressWireBody(expectedBody)
  const top = rows[0]?.row
  if (!expected || !top || !Object.hasOwn(top, 'address')) return 'ineligible'
  if (validateEnvelopeAddresses(rows, parseBaselineAddressObject, sameBaselineAddress) !== true) return 'ineligible'
  const canonical = parseBaselineAddressObject(ownField(top, 'address'))
  if (!canonical) return 'ineligible'
  const differs = addressFieldNames.some(name => !Object.hasOwn(canonical.values, name) || canonical.values[name] !== expected[name])
  if (canonical.count === 4 && !differs) return 'already_applied'
  return differs ? 'eligible' : 'ineligible'
}

function exactFourFieldAddressMatch(rows: EnvelopeRow[], expected: z.infer<typeof addressBodySchema>): boolean {
  const top = rows[0]?.row
  if (!top || !Object.hasOwn(top, 'address')) return false
  return validateEnvelopeAddresses(rows, raw => {
    const parsed = addressBodySchema.safeParse(raw)
    return parsed.success && sameAddress(parsed.data, expected) ? parsed.data : null
  }, sameAddress) === true
}

export interface AddressEvidence {
  baseline(body: unknown, target: { awb: string; body: string }): BaselineEligibility
  acceptsReceipt(receiptBody: unknown, sent: ReattemptWire): boolean
  verify(receiptBody: unknown, afterBody: unknown, sent: ReattemptWire, baselineBody: unknown): DeliveryEvidenceSource | null
}

// Verified sandbox address contract: 3-of-4 or 4-of-4 differing baseline with ndr/open status,
// HTTP 200 four-field receipt, HTTP 200 four-field GET, and one new address_updated event.
export const sandboxAddressEvidence: AddressEvidence = {
  baseline(body, target) {
    const rows = collectEnvelopeRows(body)
    if (matchEnvelopeAwb(rows, target.awb) !== true || hasOutcomeConflict(rows) ||
      hasInvalidReturnBoolean(rows) || hasAnyReturnBooleanTrue(rows)) return 'ineligible'
    if (!statusesAllowed(rows, addressBaselineStatuses)) return 'ineligible'
    if (singleTimeline(rows) === null) return 'ineligible'
    return checkBaselineAddress(rows, target.body)
  },
  acceptsReceipt(receiptBody, sent) {
    const expected = parseAddressWireBody(sent.body)
    const rows = collectEnvelopeRows(receiptBody)
    if (!expected || matchEnvelopeAwb(rows, sent.awb) !== true || hasOutcomeConflict(rows) ||
      hasInvalidReturnBoolean(rows) || hasAnyReturnBooleanTrue(rows)) return false
    if (!statusesAllowed(rows, addressAfterStatuses)) return false
    if (envelopeKeyStatus(rows, sent.idempotencyKey, true) === 'mismatch') return false
    return exactFourFieldAddressMatch(rows, expected)
  },
  verify(receiptBody, afterBody, sent, baselineBody) {
    if (this.baseline(baselineBody, sent) !== 'eligible') return null
    if (!this.acceptsReceipt(receiptBody, sent)) return null
    const expected = parseAddressWireBody(sent.body)
    const beforeRows = collectEnvelopeRows(baselineBody)
    const receiptRows = collectEnvelopeRows(receiptBody)
    const afterRows = collectEnvelopeRows(afterBody)
    if (!expected || matchEnvelopeAwb(afterRows, sent.awb) !== true || hasOutcomeConflict(afterRows) ||
      hasInvalidReturnBoolean(afterRows) || hasAnyReturnBooleanTrue(afterRows)) return null
    if (!statusesAllowed(afterRows, addressAfterStatuses)) return null
    if (!exactFourFieldAddressMatch(afterRows, expected)) return null
    const timelines = comparableTimelines(beforeRows, afterRows)
    if (!timelines) return null
    const trulyNew = newTimelineEntries(timelines.beforeTimeline, timelines.afterTimeline)
    if (trulyNew?.length !== 1) return null
    const event = trulyNew[0]
    if (!entryMatchesExact(event, raw => normalizeContractToken(raw) === 'address_updated', sent.awb, 'non_rto')) return null
    return resolveEvidenceSource(
      envelopeKeyStatus(receiptRows, sent.idempotencyKey, true),
      envelopeKeyStatus(afterRows, sent.idempotencyKey, true),
      envelopeKeyStatus(collectEnvelopeRows(event), sent.idempotencyKey, true),
    )
  },
}

function checkDeliveryBaseline(kind: DeliveryAction, body: unknown, awb: string): BaselineEligibility {
  const rows = collectEnvelopeRows(body)
  if (matchEnvelopeAwb(rows, awb) !== true || hasOutcomeConflict(rows) || hasInvalidReturnBoolean(rows)) return 'ineligible'
  if (kind === 'prepaid') {
    if (hasAnyReturnBooleanTrue(rows)) return 'ineligible'
    const mode = paymentModeState(rows)
    const linkState = inspectPaymentLinkFields(rows)
    const linkSent = paymentLinkSentState(rows)
    if (linkSent === 'invalid') return 'ineligible'
    if (alreadyPrepaidModeTokens.has(mode)) {
      if (!statusesAllowed(rows, prepaidAlreadyAppliedStatuses) || linkSent === false ||
        linkState === 'invalid' || linkState === 'inactive') return 'ineligible'
      return 'already_applied'
    }
    if (!statusesAllowed(rows, prepaidBaselineStatuses) || mode !== 'cod') return 'ineligible'
    if (linkSent === true) return 'ineligible'
    if (linkState === 'active' || linkState === 'invalid') return 'ineligible'
    if (singleTimeline(rows) === null) return 'ineligible'
    return 'eligible'
  }
  if (kind === 'rto') {
    const anyReturnTrue = hasAnyReturnBooleanTrue(rows)
    const anyInitFalse = hasAnyReturnInitiationBooleanFalse(rows)
    const anyCompletionTrue = hasAnyReturnCompletionBooleanTrue(rows)
    const hasConfirmedStatus = rtoConfirmedStatusCheck(rows, true)
    const hasAnyStatusConfirmed = rows.some(({ row }) =>
      [...statusFields, 'outcome', ...returnStatusFields].some(field =>
        Object.hasOwn(row, field) && isRtoConfirmedToken(ownField(row, field))))
    const hasAnyReturnStatusField = rows.some(({ row }) =>
      returnStatusFields.some(field => Object.hasOwn(row, field)))
    const allowedBaselineStatuses = statusesAllowed(rows, rtoBaselineStatuses)

    if (anyInitFalse && (anyCompletionTrue || hasAnyStatusConfirmed || anyReturnTrue)) return 'ineligible'
    if (hasAnyStatusConfirmed && !hasConfirmedStatus) return 'ineligible'
    if (hasConfirmedStatus) return 'already_applied'
    if (anyReturnTrue) {
      if (hasAnyReturnStatusField || !allowedBaselineStatuses) return 'ineligible'
      return 'already_applied'
    }
    if (!allowedBaselineStatuses) return 'ineligible'
    if (singleTimeline(rows) === null) return 'ineligible'
    return 'eligible'
  }
  if (hasAnyReturnBooleanTrue(rows) || hasInvalidSuppressionAlias(rows)) return 'ineligible'
  const optedOut = strictOptedOutValue(rows)
  if (optedOut === true) {
    if (!statusesAllowed(rows, optOutAlreadyAppliedStatuses) || hasSuppressionAliasValue(rows, false)) return 'ineligible'
    return 'already_applied'
  }
  if (optedOut === false) {
    if (!statusesAllowed(rows, optOutBaselineStatuses) || hasSuppressionAliasValue(rows, true) ||
      singleTimeline(rows) === null) return 'ineligible'
    return 'eligible'
  }
  return 'ineligible'
}

// Verified sandbox delivery contracts for prepaid initiation, RTO confirmation and remote opt-out.
export const sandboxDeliveryEvidence: DeliveryEvidence = {
  baseline: checkDeliveryBaseline,
  state(kind, body) {
    // Only used by delivery-dispatch to decide whether opt-out should read a baseline.
    // Exact transition verification runs exclusively in verify().
    if (kind !== 'opt_out') return undefined
    const rows = collectEnvelopeRows(body)
    const optedOut = strictOptedOutValue(rows)
    return optedOut === true ? true : optedOut === false ? false : undefined
  },
  verify(kind, wire, result, before, after) {
    if (result.kind !== 'ok' || result.status !== 200 || before.kind !== 'ok' || after.kind !== 'ok') return null
    if (before.status !== undefined && before.status !== 200) return null
    if (after.status !== undefined && after.status !== 200) return null
    if (checkDeliveryBaseline(kind, before.body, wire.awb) !== 'eligible') return null

    const beforeRows = collectEnvelopeRows(before.body)
    const receiptRows = collectEnvelopeRows(result.body)
    const afterRows = collectEnvelopeRows(after.body)
    if (matchEnvelopeAwb(receiptRows, wire.awb) !== true || matchEnvelopeAwb(afterRows, wire.awb) !== true) return null
    if (hasOutcomeConflict(receiptRows) || hasOutcomeConflict(afterRows)) return null
    if (hasInvalidReturnBoolean(receiptRows) || hasInvalidReturnBoolean(afterRows)) return null

    if (kind === 'prepaid') {
      if (!statusesAllowed(receiptRows, prepaidAfterStatuses) || !statusesAllowed(afterRows, prepaidAfterStatuses)) return null
      if (hasAnyReturnBooleanTrue(receiptRows) || hasAnyReturnBooleanTrue(afterRows)) return null
      if (paymentModeState(receiptRows) !== 'prepaid_pending' || paymentModeState(afterRows) !== 'prepaid_pending') return null
      const receiptLinkSent = paymentLinkSentState(receiptRows)
      const afterLinkSent = paymentLinkSentState(afterRows)
      if (receiptLinkSent === false || receiptLinkSent === 'invalid' ||
        afterLinkSent === false || afterLinkSent === 'invalid') return null
      if (inspectPaymentLinkFields(receiptRows) !== 'active' || inspectPaymentLinkFields(afterRows) !== 'active') return null
      const timelines = comparableTimelines(beforeRows, afterRows)
      if (!timelines) return null
      const trulyNew = newTimelineEntries(timelines.beforeTimeline, timelines.afterTimeline)
      if (trulyNew?.length !== 1) return null
      const event = trulyNew[0]
      if (!entryMatchesExact(event, raw => normalizeContractToken(raw) === 'payment_link_sent', wire.awb, 'non_rto')) return null
      const eventLinkSent = paymentLinkSentState(collectEnvelopeRows(event))
      if (eventLinkSent === false || eventLinkSent === 'invalid') return null
      return resolveEvidenceSource(
        envelopeKeyStatus(receiptRows, wire.idempotencyKey, true),
        envelopeKeyStatus(afterRows, wire.idempotencyKey, true),
        envelopeKeyStatus(collectEnvelopeRows(event), wire.idempotencyKey, true),
      )
    }

    if (kind === 'rto') {
      if (!rtoConfirmedStatusCheck(receiptRows, true) || !rtoConfirmedStatusCheck(afterRows, true)) return null
      if (hasAnyReturnInitiationBooleanFalse(receiptRows) || hasAnyReturnInitiationBooleanFalse(afterRows)) return null
      // Never represent an RTO confirmation instruction as physical return completion.
      if (hasAnyReturnCompletionBooleanTrue(receiptRows) || hasAnyReturnCompletionBooleanTrue(afterRows)) return null
      const timelines = comparableTimelines(beforeRows, afterRows)
      if (!timelines) return null
      const trulyNew = newTimelineEntries(timelines.beforeTimeline, timelines.afterTimeline)
      if (trulyNew?.length !== 1) return null
      const event = trulyNew[0]
      if (!entryMatchesExact(event, raw => isRtoConfirmedToken(raw), wire.awb, 'rto')) return null
      return resolveEvidenceSource(
        envelopeKeyStatus(receiptRows, wire.idempotencyKey, true),
        envelopeKeyStatus(afterRows, wire.idempotencyKey, true),
        envelopeKeyStatus(collectEnvelopeRows(event), wire.idempotencyKey, true),
      )
    }

    // Remote opt-out: strict boolean false -> true in matching receipt and independent GET.
    if (hasAnyReturnBooleanTrue(receiptRows) || hasAnyReturnBooleanTrue(afterRows)) return null
    if (!statusesAllowed(receiptRows, optOutAfterStatuses) || !statusesAllowed(afterRows, optOutAfterStatuses)) return null
    if (strictOptedOutValue(receiptRows) !== true || strictOptedOutValue(afterRows) !== true) return null
    if (hasInvalidSuppressionAlias(receiptRows) || hasInvalidSuppressionAlias(afterRows)) return null
    if (hasSuppressionAliasValue(receiptRows, false) || hasSuppressionAliasValue(afterRows, false)) return null
    const timelines = comparableTimelines(beforeRows, afterRows)
    if (!timelines) return null
    const trulyNew = newTimelineEntries(timelines.beforeTimeline, timelines.afterTimeline)
    if (!trulyNew) return null
    const eventKey = validateOptOutNewEntries(trulyNew, wire)
    if (eventKey === null) return null
    return resolveEvidenceSource(
      envelopeKeyStatus(receiptRows, wire.idempotencyKey, true),
      envelopeKeyStatus(afterRows, wire.idempotencyKey, true),
      eventKey,
    )
  },
}

export type OptOutInspectionState = 'suppressed_observed' | 'not_suppressed_observed' | 'contradictory' | 'unknown'
export type OptOutInspectionResult = {
  awb_matches: boolean | null
  remote_state: OptOutInspectionState
  timeline_state: 'absent' | 'valid' | 'invalid_or_ambiguous'
  idempotency_key_match: 'match' | 'mismatch' | 'absent'
  causation_proven: false
}

// Point-in-time read-only classifier for uncertain opt-out inspection.
// Never proves that a historical uncertain action caused remote suppression.
export function inspectOptOutState(body: unknown, awb: string, idempotencyKey?: string): OptOutInspectionResult {
  const rows = collectEnvelopeRows(body)
  if (!rows.length) {
    return {
      awb_matches: null,
      remote_state: 'unknown',
      timeline_state: 'absent',
      idempotency_key_match: 'absent',
      causation_proven: false,
    }
  }
  const awbMatches = matchEnvelopeAwb(rows, awb)
  const idempotencyKeyMatch = idempotencyKey ? envelopeKeyStatus(rows, idempotencyKey, true) : 'absent'
  const timeline = singleTimeline(rows)
  const hasAnyTimelineField = rows.some(({ row }) => timelineFields.some(field => Object.hasOwn(row, field)))
  const timelineState = timeline !== null ? 'valid' : hasAnyTimelineField ? 'invalid_or_ambiguous' : 'absent'
  const optedOut = strictOptedOutValue(rows)

  // Check structural, identity, outcome, return, key and opted-out alias conflicts on timeline entries
  // without treating historical NDR events (such as delivery_failed) as contradictions on a snapshot without a baseline.
  const timelineConflict = timeline !== null && timeline.some(entry => {
    const entryRows = collectEnvelopeRows(entry)
    if (!entryRows.length || hasOutcomeConflict(entryRows)) return true
    if (hasInvalidReturnBoolean(entryRows) || hasAnyReturnBooleanTrue(entryRows) || !returnStatusesInert(entryRows)) return true
    if (matchEnvelopeAwb(entryRows, awb) === false) return true
    if (idempotencyKey && envelopeKeyStatus(entryRows, idempotencyKey, true) === 'mismatch') return true
    const entryOptedOut = strictOptedOutValue(entryRows)
    const entryHasTrue = entryOptedOut === true || hasSuppressionAliasValue(entryRows, true)
    const entryHasFalse = entryOptedOut === false || hasSuppressionAliasValue(entryRows, false)
    if (entryOptedOut === null || hasInvalidSuppressionAlias(entryRows)) return true
    if (entryHasTrue && entryHasFalse) return true
    if (optedOut === true && entryHasFalse) return true
    if (optedOut === false && entryHasTrue) return true
    return false
  })

  const contradictory = awbMatches === false ||
    idempotencyKeyMatch === 'mismatch' ||
    timelineState === 'invalid_or_ambiguous' ||
    timelineConflict ||
    optedOut === null ||
    hasInvalidSuppressionAlias(rows) ||
    hasOutcomeConflict(rows) ||
    hasInvalidReturnBoolean(rows) ||
    hasAnyReturnBooleanTrue(rows) ||
    !returnStatusesInert(rows) ||
    (optedOut === true && (hasSuppressionAliasValue(rows, false) || !statusesAllowed(rows, optOutAlreadyAppliedStatuses))) ||
    (optedOut === false && (hasSuppressionAliasValue(rows, true) || !statusesAllowed(rows, optOutBaselineStatuses)))

  const remoteState: OptOutInspectionState = contradictory
    ? 'contradictory'
    : awbMatches !== true || optedOut === 'missing'
      ? 'unknown'
      : optedOut
        ? 'suppressed_observed'
        : 'not_suppressed_observed'

  return {
    awb_matches: awbMatches,
    remote_state: remoteState,
    timeline_state: timelineState,
    idempotency_key_match: idempotencyKeyMatch,
    causation_proven: false,
  }
}
