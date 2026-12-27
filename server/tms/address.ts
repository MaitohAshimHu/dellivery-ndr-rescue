import { z } from 'zod'
import { fields, pin } from '../address.ts'
import { remainingMs, type DatabaseBudget } from '../db.ts'
import type { MutationResult, ReliableReadResult, SandboxReliability } from './reliability.ts'
import type { ReattemptWire } from './read-json.ts'
import type { DeliveryEvidenceSource } from './delivery-actions.ts'
import type { AddressEvidence } from './sandbox-delivery.ts'
import { isValidShipmentAwb } from './request-values.ts'
import { sandboxEnum } from './sandbox.ts'
import { collectEnvelopeRows, envelopeKeyStatus, hasAnyReturnBooleanTrue, hasErrorValue,
  hasInvalidReturnBoolean, matchEnvelopeAwb, returnStatusesInert, splitConflictTokenParts, splitContractTokenParts,
  validateEnvelopeAddresses, type EnvelopeRow } from './envelope.ts'

const shipment = z.string().refine(isValidShipmentAwb)
const bodySchema = z.strictObject({ line1: fields.shape.line, landmark: fields.shape.landmark,
  city: fields.shape.city, pincode: pin })
const frozen = z.strictObject({ format: z.literal('address-v1'), awb: shipment, body: z.string(), identity: z.string().min(1) })

export function freezeAddress(awb: string, input: unknown, identity: string) {
  const value = fields.parse(input)
  const body = JSON.stringify({ line1: value.line, landmark: value.landmark, city: value.city, pincode: value.pin })
  return JSON.stringify(frozen.parse({ format: 'address-v1', awb, identity, body }))
}

export function decodeAddress(payload: string) {
  const wire = frozen.parse(JSON.parse(payload))
  const body = bodySchema.parse(JSON.parse(wire.body))
  if (JSON.stringify(body) !== wire.body) throw Error('Invalid address wire')
  return wire
}

// Validate required provider PIN fields while stripping harmless unknown metadata.
const pinResponse = z.object({ pincode: pin, serviceable: z.boolean() })
const negativeStatuses = new Set([
  'failed', 'failure', 'rejected', 'error', 'not_applied', 'invalid', 'cancelled', 'canceled', 'denied',
])
const pendingStatuses = new Set(['pending', 'queued', 'in_progress', 'processing', 'requested', 'accepted'])
const positiveAddressStatuses = new Set([
  'ok', 'success', 'succeeded', 'applied', 'updated', 'confirmed', 'address_updated',
])
const unserviceableStatuses = new Set([
  'unserviceable', 'un_serviceable', 'not_serviceable', 'notserviceable',
  'non_serviceable', 'nonserviceable', 'pin_unserviceable', 'pin_not_serviceable',
])
const negativePinStatuses = new Set([
  ...negativeStatuses, ...pendingStatuses, 'not_ok', 'unavailable', 'service_unavailable',
])
const incompatibleAddressPostStatuses = new Set([
  'rto_confirmed', 'rto_cancelled', 'rto_canceled', 'rto_failed', 'rto_rejected', 'rto_completed', 'rto_initiated', 'rto_pending',
  'return_confirmed', 'return_cancelled', 'return_canceled', 'return_failed', 'return_rejected', 'return_completed',
  'return_initiated', 'return_pending', 'returned_to_origin',
  'prepaid_pending', 'payment_link_sent', 'opted_out', 'opt_out', 'suppressed',
])
const receiptFields = new Set(['awb', 'address', 'status', 'outcome', 'updated', 'idempotency_key'])
const shipmentFields = new Set(['awb', 'address', 'status', 'outcome', 'updated', 'idempotency_key', 'address_update'])
const receiptBase = z.object({ awb: shipment, address: bodySchema })
const keyedReceipt = receiptBase.extend({ updated: z.literal(true), idempotency_key: z.uuid() })
const shipmentEnvelope = z.object({ awb: shipment, address: bodySchema })
export type PinResult = 'serviceable' | 'unserviceable' | 'unavailable'
type PinResponseFailure = 'invalid_response' | 'invalid_pincode' | 'invalid_serviceability' |
  'pincode_mismatch' | 'conflicting_response'
type PinFailure = PinResponseFailure | Exclude<ReliableReadResult['kind'], 'ok'> |
  'deadline_reserve' | 'local_rate_limit' | 'upstream_cooldown'
type PinReporter = (stage: 'address_pin_proposal' | 'address_pin_confirmation', reason: PinFailure,
  status: number | undefined, details: { request_started: boolean; retry_after_present?: boolean; cooldown_failed?: boolean }) => void
export type AddressStatusCategory = 'missing' | 'invalid_type' | 'empty' | 'positive' | 'negative' | 'pending' | 'unrecognized'
export type AddressReceiptKind = 'keyed_confirmed' | 'observed_positive' | 'unconfirmed'
type Outcome = 'confirmed' | 'rejected' | 'unconfirmed' | 'deferred'

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(body: object, field: string): unknown {
  return Object.hasOwn(body, field) ? Reflect.get(body, field) : undefined
}

function parseExpectedBody(raw: string) {
  try {
    const parsed = bodySchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function matchesBody(actual: z.infer<typeof bodySchema>, expected: z.infer<typeof bodySchema>) {
  return actual.line1 === expected.line1 && actual.landmark === expected.landmark &&
    actual.city === expected.city && actual.pincode === expected.pincode
}

export function addressStatusCategory(value: unknown): AddressStatusCategory {
  if (value === undefined) return 'missing'
  if (typeof value !== 'string') return 'invalid_type'
  const normalized = sandboxEnum(value)
  if (!normalized) return 'empty'
  if (negativeStatuses.has(normalized)) return 'negative'
  if (pendingStatuses.has(normalized)) return 'pending'
  if (positiveAddressStatuses.has(normalized)) return 'positive'
  return 'unrecognized'
}

function hasPinConflict(body: object, candidate: string, serviceable: boolean) {
  for (const { path, row } of collectEnvelopeRows(body)) {
    if (path !== 'root') {
      if (Object.hasOwn(row, 'pincode') && own(row, 'pincode') !== candidate) return true
      if (Object.hasOwn(row, 'serviceable') && own(row, 'serviceable') !== serviceable) return true
    }
    const pending = own(row, 'pending')
    if (pending !== undefined && pending !== false) return true
    if (['ok', 'success', 'accepted', 'updated'].some(field =>
      Object.hasOwn(row, field) && own(row, field) !== true)) return true
    if (['error', 'errors'].some(field => hasErrorValue(own(row, field)))) return true
    if (['status', 'outcome'].some(field => {
      if (!Object.hasOwn(row, field)) return false
      const raw = own(row, field)
      if (typeof raw !== 'string') return true
      const parts = splitConflictTokenParts(raw)
      const status = parts ? parts.join('_') : sandboxEnum(raw)?.replace(/[\s_]+/gu, '_')
      if (!status) return true
      if (negativePinStatuses.has(status)) return true
      // A successful lookup can still report an unserviceable destination.
      return serviceable ? unserviceableStatuses.has(status) : status === 'serviceable'
    })) return true
  }
  return false
}

function hasIncompatibleAddressPostStatus(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => ['status', 'outcome'].some(field => {
    if (!Object.hasOwn(row, field)) return false
    const parts = splitContractTokenParts(own(row, field))
    return parts !== null && incompatibleAddressPostStatuses.has(parts.join('_'))
  }))
}

function collectAddressRows(body: unknown): EnvelopeRow[] {
  const rows = collectEnvelopeRows(body)
  const extra: EnvelopeRow[] = []
  for (const { path, row } of rows) {
    const nested = own(row, 'address_update')
    if (!isObject(nested)) continue
    for (const entry of collectEnvelopeRows(nested)) {
      extra.push({ path: `${path}.address_update.${entry.path}`, row: entry.row })
    }
  }
  return [...rows, ...extra]
}

function hasSignalConflict(rows: EnvelopeRow[], rejectUnrecognizedStatus: boolean): boolean {
  if (hasInvalidReturnBoolean(rows) || hasAnyReturnBooleanTrue(rows) || !returnStatusesInert(rows)) return true
  for (const { row } of rows) {
    const pending = own(row, 'pending')
    if (pending !== undefined && pending !== false) return true
    if (['ok', 'success', 'accepted', 'updated'].some(field => {
      const value = own(row, field)
      return value !== undefined && value !== true
    })) return true
    if (['error', 'errors'].some(field => hasErrorValue(own(row, field)))) return true
    if (['status', 'outcome'].some(field => {
      const category = addressStatusCategory(own(row, field))
      if (category === 'missing' || category === 'positive') return false
      return rejectUnrecognizedStatus || category !== 'unrecognized'
    })) return true
  }
  return false
}

function matchKeyRows(rows: EnvelopeRow[], expectedKey: string): boolean | null {
  const status = envelopeKeyStatus(rows, expectedKey, true)
  return status === 'absent' ? null : status === 'match'
}

function matchAddressRows(rows: EnvelopeRow[], expected: z.infer<typeof bodySchema> | null): boolean | null {
  return validateEnvelopeAddresses(rows, raw => {
    const parsed = bodySchema.safeParse(raw)
    return parsed.success && expected !== null && matchesBody(parsed.data, expected) ? parsed.data : null
  }, matchesBody)
}

function matchUpdatedTrue(body: object): boolean | null {
  if (!Object.hasOwn(body, 'updated')) return null
  return own(body, 'updated') === true
}

function extraCount(body: object | null, allowed: Set<string>) {
  return body ? Object.keys(body).filter(key => !allowed.has(key)).length : 0
}

export function describeAddressReceipt(body: unknown, sent: ReattemptWire, httpStatus?: number) {
  const record = isObject(body) ? body : null
  const rows = record ? collectAddressRows(record) : []
  const expected = parseExpectedBody(sent.body)
  const rawAddress = record ? own(record, 'address') : undefined
  const addressObj = isObject(rawAddress) ? rawAddress : null
  const awbMatches = record ? matchEnvelopeAwb(rows, sent.awb) : null
  const addressMatches = record ? matchAddressRows(rows, expected) : null
  const statusCategory = addressStatusCategory(record ? own(record, 'status') : undefined)
  const outcomeCategory = addressStatusCategory(record ? own(record, 'outcome') : undefined)
  const hasUpdatedTrue = record ? matchUpdatedTrue(record) : null
  const idempotencyKeyMatches = record ? matchKeyRows(rows, sent.idempotencyKey) : null
  const hasConflict = record ? hasSignalConflict(rows, true) : false
  let receiptKind: AddressReceiptKind = 'unconfirmed'
  if (record && expected && !hasConflict && awbMatches === true && addressMatches === true &&
    idempotencyKeyMatches !== false) {
    const keyedOk = keyedReceipt.safeParse(record)
    if (keyedOk.success && keyedOk.data.idempotency_key === sent.idempotencyKey &&
      (httpStatus === undefined || httpStatus === 200 || httpStatus === 201)) {
      receiptKind = 'keyed_confirmed'
    } else if ((httpStatus === 200 || httpStatus === 201) &&
      (statusCategory === 'positive' || hasUpdatedTrue === true) &&
      hasUpdatedTrue !== false) {
      // Unkeyed positive responses never authorize confirmation without independent GET read-back.
      receiptKind = 'observed_positive'
    }
  }
  return {
    awb_matches: awbMatches,
    address_matches: addressMatches,
    address_field_count: addressObj ? Object.keys(addressObj).length : null,
    extra_field_count: extraCount(record, receiptFields),
    status_category: statusCategory,
    outcome_category: outcomeCategory,
    has_updated_true: hasUpdatedTrue,
    idempotency_key_matches: idempotencyKeyMatches,
    has_conflict: hasConflict,
    receipt_kind: receiptKind,
  }
}

export function describeAddressShipment(body: unknown, sent: ReattemptWire) {
  const record = isObject(body) ? body : null
  const rows = record ? collectAddressRows(record) : []
  const expected = parseExpectedBody(sent.body)
  const rawAddress = record ? own(record, 'address') : undefined
  const addressObj = isObject(rawAddress) ? rawAddress : null
  const parsedAddress = bodySchema.safeParse(rawAddress)
  const awbMatches = record ? matchEnvelopeAwb(rows, sent.awb) : null
  const addressMatches = record ? matchAddressRows(rows, expected) : null
  const statusCategory = addressStatusCategory(record ? own(record, 'status') : undefined)
  const outcomeCategory = addressStatusCategory(record ? own(record, 'outcome') : undefined)
  const hasUpdatedTrue = record ? matchUpdatedTrue(record) : null
  const idempotencyKeyMatches = record ? matchKeyRows(rows, sent.idempotencyKey) : null
  const hasConflict = record ? hasSignalConflict(rows, false) : false
  const nestedUpdate = record ? own(record, 'address_update') : undefined
  const keyedUpdateMatches = awbMatches === true && !hasConflict && addressMatches !== false && idempotencyKeyMatches !== false &&
    nestedUpdate !== undefined && describeAddressReceipt(nestedUpdate, sent).receipt_kind === 'keyed_confirmed'
  return {
    awb_matches: awbMatches,
    address_schema_matches: parsedAddress.success,
    address_matches: addressMatches,
    address_field_count: addressObj ? Object.keys(addressObj).length : null,
    extra_field_count: extraCount(record, shipmentFields),
    status_category: statusCategory,
    outcome_category: outcomeCategory,
    has_updated_true: hasUpdatedTrue,
    idempotency_key_matches: idempotencyKeyMatches,
    has_conflict: hasConflict,
    keyed_update_matches: keyedUpdateMatches,
  }
}

const baselineAddressFieldNames = ['line1', 'landmark', 'city', 'pincode'] as const
type BaselineAddressField = (typeof baselineAddressFieldNames)[number]
type ValueType = 'missing' | 'null' | 'array' | 'string' | 'number' | 'bigint' | 'boolean' | 'symbol' | 'undefined' | 'object' | 'function'
type BaselineCompleteness = 'missing' | 'invalid' | 'too_incomplete' | 'partial_3_of_4' | 'complete_4_of_4'

function valueTypeOf(present: boolean, value: unknown): ValueType {
  if (!present) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function isValidBaselineFieldValue(name: BaselineAddressField, value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (name === 'pincode') return pin.safeParse(value).success
  return value.trim().length > 0 && value.length <= 512 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

// Separate diagnostic validator for existing provider baseline addresses only.
// Outgoing writes and post-mutation verification strictly require 4-field bodySchema.
export function describeBaselineAddress(body: unknown, sent: ReattemptWire) {
  const record = isObject(body) ? body : null
  const expected = parseExpectedBody(sent.body)
  const addressPresent = record !== null && Object.hasOwn(record, 'address')
  const rawAddress = record ? own(record, 'address') : undefined
  const addressType = valueTypeOf(addressPresent, rawAddress)
  const addressObj = isObject(rawAddress) ? rawAddress : null
  const fieldStates = Object.fromEntries(baselineAddressFieldNames.map(name => {
    const present = addressObj !== null && Object.hasOwn(addressObj, name)
    const value = addressObj && present ? own(addressObj, name) : undefined
    return [name, {
      present,
      type: valueTypeOf(present, value),
      valid: present && isValidBaselineFieldValue(name, value),
    }]
  })) as Record<BaselineAddressField, { present: boolean; type: ValueType; valid: boolean }>
  const presentFieldCount = baselineAddressFieldNames.filter(name => fieldStates[name].present).length
  const missingFieldCount = baselineAddressFieldNames.length - presentFieldCount
  const invalidFieldCount = baselineAddressFieldNames.filter(name => fieldStates[name].present && !fieldStates[name].valid).length
  const extraFieldCount = addressObj
    ? Object.keys(addressObj).filter(key => !baselineAddressFieldNames.some(name => name === key)).length
    : 0
  const knownFieldsValid = invalidFieldCount === 0
  const completeness: BaselineCompleteness = !addressPresent
    ? 'missing'
    : !addressObj || !knownFieldsValid || extraFieldCount > 0
      ? 'invalid'
      : presentFieldCount === 4
        ? 'complete_4_of_4'
        : presentFieldCount === 3
          ? 'partial_3_of_4'
          : 'too_incomplete'
  const differsFromExpected = addressObj && expected && knownFieldsValid && extraFieldCount === 0 &&
    (completeness === 'partial_3_of_4' || completeness === 'complete_4_of_4')
    ? missingFieldCount > 0 || baselineAddressFieldNames.some(name => own(addressObj, name) !== expected[name])
    : null
  const eligible = record !== null && addressObj !== null && knownFieldsValid && extraFieldCount === 0 &&
    (completeness === 'partial_3_of_4' || completeness === 'complete_4_of_4') && differsFromExpected === true
  return {
    address_present: addressPresent,
    address_type: addressType,
    fields: fieldStates,
    present_field_count: presentFieldCount,
    missing_field_count: missingFieldCount,
    invalid_field_count: invalidFieldCount,
    extra_field_count: extraFieldCount,
    completeness,
    known_fields_valid: knownFieldsValid,
    differs_from_expected: differsFromExpected,
    eligible,
  }
}

export function snapshotMatches(body: unknown, sent: ReattemptWire): boolean {
  if (!isObject(body)) return false
  const expected = parseExpectedBody(sent.body)
  if (!expected) return false
  const parsed = shipmentEnvelope.safeParse(body)
  if (!parsed.success || parsed.data.awb !== sent.awb || !matchesBody(parsed.data.address, expected)) return false
  const rows = collectAddressRows(body)
  if (matchEnvelopeAwb(rows, sent.awb) !== true) return false
  if (matchAddressRows(rows, expected) !== true) return false
  if (hasSignalConflict(rows, false)) return false
  if (matchKeyRows(rows, sent.idempotencyKey) === false || matchUpdatedTrue(body) === false) return false
  return true
}

function inspectPinResponse(body: unknown, candidate: string):
  { result: 'unavailable'; reason: PinResponseFailure } | { result: 'serviceable' | 'unserviceable' } {
  if (!pin.safeParse(candidate).success || !isObject(body)) return { result: 'unavailable', reason: 'invalid_response' }
  const parsed = pinResponse.safeParse(body)
  if (!parsed.success) {
    const invalidPin = parsed.error.issues.some(issue => issue.path[0] === 'pincode')
    return { result: 'unavailable', reason: invalidPin ? 'invalid_pincode' : 'invalid_serviceability' }
  }
  if (parsed.data.pincode !== candidate) return { result: 'unavailable', reason: 'pincode_mismatch' }
  if (hasPinConflict(body, candidate, parsed.data.serviceable)) return { result: 'unavailable', reason: 'conflicting_response' }
  return { result: parsed.data.serviceable ? 'serviceable' : 'unserviceable' }
}

export function decodePinResponse(body: unknown, candidate: string): PinResult {
  return inspectPinResponse(body, candidate).result
}

export const addressFinalizationMs = 250

function options(budget: DatabaseBudget) {
  return { signal: budget.signal, deadlineMs: Math.min(budget.deadlineMs, Date.now() + remainingMs(budget)) - addressFinalizationMs }
}

export function createAddressPinClient(request: typeof fetch, transport: Pick<SandboxReliability, 'readPin'>,
  report?: PinReporter) {
  return {
    async check(key: string, candidate: string, budget: DatabaseBudget, confirming = false): Promise<PinResult> {
      let requestStarted = false
      function unavailable(reason: PinFailure, read?: ReliableReadResult): PinResult {
        const status = read?.status
        const http = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
        report?.(confirming ? 'address_pin_confirmation' : 'address_pin_proposal', reason, http, {
          request_started: requestStarted,
          ...(read?.kind === 'http_failure' && http === 429 ? {
            retry_after_present: read.retryAfterSeconds !== undefined, cooldown_failed: !!read.cooldownError,
          } : {}),
        })
        return 'unavailable'
      }
      if (!pin.safeParse(candidate).success) return unavailable('invalid_input')
      if (remainingMs(budget) <= addressFinalizationMs) return unavailable('deadline_reserve')
      // A timeout can occur during quota admission or after fetch starts.
      const read = await transport.readPin((url, init) => {
        requestStarted = true
        return request(url, init)
      }, key, candidate, { ...options(budget), maxAttempts: 3 })
      if (read.kind === 'rate_limit') {
        if (read.rateLimitSource === 'local') return unavailable('local_rate_limit')
        if (read.rateLimitSource === 'upstream') return unavailable('upstream_cooldown')
      }
      if (read.kind !== 'ok') return unavailable(read.kind, read)
      const verdict = inspectPinResponse(read.body, candidate)
      return verdict.result === 'unavailable' ? unavailable(verdict.reason, read) : verdict.result
    },
  }
}

export function createAddressClient(request: typeof fetch, transport: SandboxReliability,
  config?: { evidence?: AddressEvidence; reportPin?: PinReporter }) {
  const evidence = config?.evidence
  async function resolve(sent: ReattemptWire | null, result: MutationResult,
    key: string, budget: DatabaseBudget, beforeRead?: () => Promise<boolean>, baseline?: unknown,
    onEvidence?: (source: DeliveryEvidenceSource) => void): Promise<Outcome> {
    const initial = classify(sent, result)
    if (initial === 'confirmed') {
      if (evidence) {
        if (result.kind !== 'ok' || !sent || !evidence.acceptsReceipt(result.body, sent)) return 'unconfirmed'
        if (baseline !== undefined && evidence.baseline(baseline, sent) !== 'eligible') return 'unconfirmed'
      }
      onEvidence?.('keyed_receipt')
      return initial
    }
    if (initial === 'rejected' || initial === 'deferred') return initial
    // Authorization can commit immediately before a cutoff. Keep that marker fenced,
    // but the transport knows it did not start a request, so there is nothing to read.
    if (!sent || result.kind === 'not_dispatched') return 'unconfirmed'
    if (result.kind === 'ok' && result.status === 202) return 'unconfirmed'
    if (result.kind === 'ok') {
      const receiptRows = collectAddressRows(result.body)
      const receiptInfo = describeAddressReceipt(result.body, sent, result.status)
      if (receiptInfo.awb_matches === false || receiptInfo.address_matches === false ||
        receiptInfo.idempotency_key_matches === false || receiptInfo.has_updated_true === false ||
        hasSignalConflict(receiptRows, false) || hasIncompatibleAddressPostStatus(receiptRows)) {
        return 'unconfirmed'
      }
    }
    if (!beforeRead || remainingMs(budget) <= addressFinalizationMs) return 'unconfirmed'
    const read = await transport.readShipment(request, key, sent.awb, { ...options(budget), beforeRead, maxAttempts: 1 })
    if (read.kind !== 'ok') return 'unconfirmed'
    const readInfo = describeAddressShipment(read.body, sent)
    if (readInfo.awb_matches !== true || readInfo.has_conflict || readInfo.address_matches === false ||
      readInfo.idempotency_key_matches === false) return 'unconfirmed'
    if (readInfo.keyed_update_matches) {
      onEvidence?.('keyed_readback')
      return 'confirmed'
    }
    if (initial === 'needs_readback') {
      if (isObject(read.body) && Object.hasOwn(read.body, 'address_update')) return 'unconfirmed'
      if (evidence && baseline !== undefined) {
        if (result.kind !== 'ok' || result.status !== 200 || !evidence.acceptsReceipt(result.body, sent)) return 'unconfirmed'
        const source = evidence.verify(result.body, read.body, sent, baseline)
        if (!source) return 'unconfirmed'
        onEvidence?.(source)
        return 'confirmed'
      }
      if (snapshotMatches(read.body, sent)) {
        onEvidence?.(isObject(read.body) && matchKeyRows(collectEnvelopeRows(read.body), sent.idempotencyKey) === true
          ? 'keyed_readback' : 'sync_corroborated')
        return 'confirmed'
      }
      return 'unconfirmed'
    }
    if (evidence && baseline !== undefined && result.kind === 'ok' && result.status === 200 &&
      evidence.acceptsReceipt(result.body, sent)) {
      const source = evidence.verify(result.body, read.body, sent, baseline)
      if (source) {
        onEvidence?.(source)
        return 'confirmed'
      }
      return 'unconfirmed'
    }
    return 'unconfirmed'
  }

  return {
    ...createAddressPinClient(request, transport, config?.reportPin),
    async readCity(key: string, awb: string, budget: DatabaseBudget): Promise<string | undefined> {
      if (!isValidShipmentAwb(awb) || remainingMs(budget) <= addressFinalizationMs) return undefined
      const read = await transport.readShipment(request, key, awb, { ...options(budget), maxAttempts: 1 })
      if (read.kind !== 'ok' || !isObject(read.body) || own(read.body, 'awb') !== awb) return undefined
      const rawAddress = own(read.body, 'address')
      if (!isObject(rawAddress)) return undefined
      const rawCity = own(rawAddress, 'city')
      if (typeof rawCity !== 'string') return undefined
      const trimmed = rawCity.trim()
      return fields.shape.city.safeParse(trimmed).success ? trimmed : undefined
    },
    ...(evidence ? {
      async readBaseline(key: string, target: { awb: string; body: string }, budget: DatabaseBudget):
        Promise<{ status: 'eligible'; body: unknown } | { status: 'already_applied' } | { status: 'ineligible'; result: ReliableReadResult }> {
        if (remainingMs(budget) <= addressFinalizationMs) return { status: 'ineligible', result: { kind: 'timeout' } }
        const read = await transport.readShipment(request, key, target.awb,
          { ...options(budget), maxAttempts: 1, deferRateLimit: true, stopOn429: true })
        if (read.kind !== 'ok') return { status: 'ineligible', result: read }
        const eligibility = evidence.baseline(read.body, target)
        if (eligibility === 'eligible') return { status: 'eligible', body: read.body }
        if (eligibility === 'already_applied') return { status: 'already_applied' }
        return { status: 'ineligible', result: read }
      },
    } : {}),
    async write(key: string, authorize: () => Promise<ReattemptWire | null>, budget: DatabaseBudget,
      beforeRead?: () => Promise<boolean>, onDeferred?: (result: MutationResult) => Promise<void>,
      baseline?: unknown, onEvidence?: (source: DeliveryEvidenceSource) => void): Promise<Outcome> {
      let sent: ReattemptWire | null = null
      const result = await transport.writeAddress(request, key, async () => {
        sent = await authorize()
        return sent
      }, options(budget))
      if (!sent) await onDeferred?.(result)
      return resolve(sent, result, key, budget, beforeRead, baseline, onEvidence)
    },
  }
}

function classify(sent: ReattemptWire | null, result: MutationResult): Outcome | 'needs_readback' {
  if (!sent) return 'deferred'
  if (result.kind === 'http_failure' && !result.redirected && [400, 422].includes(result.status)) return 'rejected'
  if (result.kind !== 'ok') return 'unconfirmed'
  const kind = describeAddressReceipt(result.body, sent, result.status).receipt_kind
  if (kind === 'keyed_confirmed') return 'confirmed'
  if (kind === 'observed_positive') return 'needs_readback'
  return 'unconfirmed'
}

export type AddressClient = ReturnType<typeof createAddressPinClient> &
  Partial<Pick<ReturnType<typeof createAddressClient>, 'write' | 'readBaseline' | 'readCity'>>
