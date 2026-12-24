import { z } from 'zod'
import { fields, pin } from '../address.ts'
import { remainingMs, type DatabaseBudget } from '../db.ts'
import type { MutationResult, SandboxReliability } from './reliability.ts'
import type { ReattemptWire } from './read-json.ts'
import { isValidShipmentAwb } from './request-values.ts'
import { sandboxEnum } from './sandbox.ts'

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
const negativePinStatuses = new Set([...negativeStatuses, ...pendingStatuses])
const receiptFields = new Set(['awb', 'address', 'status', 'outcome', 'updated', 'idempotency_key'])
const shipmentFields = new Set(['awb', 'address', 'status', 'outcome', 'updated', 'idempotency_key', 'address_update'])
const receiptBase = z.object({ awb: shipment, address: bodySchema })
const keyedReceipt = receiptBase.extend({ updated: z.literal(true), idempotency_key: z.uuid() })
const shipmentEnvelope = z.object({ awb: shipment, address: bodySchema })
export type PinResult = 'serviceable' | 'unserviceable' | 'unavailable'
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

function hasErrorValue(value: unknown) {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false && value !== ''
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

function hasPinConflict(body: object) {
  if (own(body, 'pending') === true) return true
  if (['ok', 'success', 'accepted', 'updated'].some(field => own(body, field) === false)) return true
  if (['error', 'errors'].some(field => hasErrorValue(own(body, field)))) return true
  return ['status', 'outcome'].some(field => {
    const status = sandboxEnum(own(body, field))
    return status !== undefined && negativePinStatuses.has(status)
  })
}

function hasSignalConflict(body: object, rejectUnrecognizedStatus: boolean): boolean {
  const pending = own(body, 'pending')
  if (pending !== undefined && pending !== false) return true
  if (['ok', 'success', 'accepted', 'updated'].some(field => {
    const value = own(body, field)
    return value !== undefined && value !== true
  })) return true
  if (['error', 'errors'].some(field => hasErrorValue(own(body, field)))) return true
  if (['status', 'outcome'].some(field => {
    const category = addressStatusCategory(own(body, field))
    if (category === 'missing' || category === 'positive') return false
    return rejectUnrecognizedStatus || category !== 'unrecognized'
  })) return true
  return ['data', 'result', 'address_update'].some(field => {
    const nested = own(body, field)
    return isObject(nested) && hasSignalConflict(nested, rejectUnrecognizedStatus)
  })
}

function matchKey(body: object, expectedKey: string): boolean | null {
  if (!Object.hasOwn(body, 'idempotency_key')) return null
  const value = own(body, 'idempotency_key')
  return typeof value === 'string' && z.uuid().safeParse(value).success && value === expectedKey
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
  const expected = parseExpectedBody(sent.body)
  const rawAddress = record ? own(record, 'address') : undefined
  const addressObj = isObject(rawAddress) ? rawAddress : null
  const parsedAddress = bodySchema.safeParse(rawAddress)
  const awbMatches = record && Object.hasOwn(record, 'awb') ? own(record, 'awb') === sent.awb : null
  const addressMatches = rawAddress !== undefined
    ? parsedAddress.success && expected !== null && matchesBody(parsedAddress.data, expected)
    : null
  const statusCategory = addressStatusCategory(record ? own(record, 'status') : undefined)
  const outcomeCategory = addressStatusCategory(record ? own(record, 'outcome') : undefined)
  const hasUpdatedTrue = record ? matchUpdatedTrue(record) : null
  const idempotencyKeyMatches = record ? matchKey(record, sent.idempotencyKey) : null
  const hasConflict = record ? hasSignalConflict(record, true) : false
  let receiptKind: AddressReceiptKind = 'unconfirmed'
  if (record && expected && !hasConflict && awbMatches === true && addressMatches === true) {
    const keyedOk = keyedReceipt.safeParse(record)
    if (keyedOk.success && keyedOk.data.idempotency_key === sent.idempotencyKey &&
      (httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300))) {
      receiptKind = 'keyed_confirmed'
    } else if ((httpStatus === 200 || httpStatus === 201) &&
      (statusCategory === 'positive' || hasUpdatedTrue === true) &&
      hasUpdatedTrue !== false && idempotencyKeyMatches !== false) {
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
  const expected = parseExpectedBody(sent.body)
  const rawAddress = record ? own(record, 'address') : undefined
  const addressObj = isObject(rawAddress) ? rawAddress : null
  const parsedAddress = bodySchema.safeParse(rawAddress)
  const awbMatches = record && Object.hasOwn(record, 'awb') ? own(record, 'awb') === sent.awb : null
  const addressMatches = rawAddress !== undefined
    ? parsedAddress.success && expected !== null && matchesBody(parsedAddress.data, expected)
    : null
  const statusCategory = addressStatusCategory(record ? own(record, 'status') : undefined)
  const outcomeCategory = addressStatusCategory(record ? own(record, 'outcome') : undefined)
  const hasUpdatedTrue = record ? matchUpdatedTrue(record) : null
  const idempotencyKeyMatches = record ? matchKey(record, sent.idempotencyKey) : null
  const hasConflict = record ? hasSignalConflict(record, false) : false
  const nestedUpdate = record ? own(record, 'address_update') : undefined
  const keyedUpdateMatches = awbMatches === true && nestedUpdate !== undefined &&
    describeAddressReceipt(nestedUpdate, sent).receipt_kind === 'keyed_confirmed'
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
  if (hasSignalConflict(body, false)) return false
  if (matchKey(body, sent.idempotencyKey) === false || matchUpdatedTrue(body) === false) return false
  return true
}

export function decodePinResponse(body: unknown, candidate: string): PinResult {
  if (!pin.safeParse(candidate).success || !isObject(body)) return 'unavailable'
  const parsed = pinResponse.safeParse(body)
  if (!parsed.success || parsed.data.pincode !== candidate || hasPinConflict(body)) return 'unavailable'
  return parsed.data.serviceable ? 'serviceable' : 'unserviceable'
}

export const addressFinalizationMs = 250

function options(budget: DatabaseBudget) {
  return { signal: budget.signal, deadlineMs: Math.min(budget.deadlineMs, Date.now() + remainingMs(budget)) - addressFinalizationMs }
}

export function createAddressPinClient(request: typeof fetch, transport: Pick<SandboxReliability, 'readPin'>) {
  return {
    async check(key: string, candidate: string, budget: DatabaseBudget): Promise<PinResult> {
      if (!pin.safeParse(candidate).success || remainingMs(budget) <= addressFinalizationMs) return 'unavailable'
      const result = await transport.readPin(request, key, candidate, options(budget))
      if (result.kind !== 'ok') return 'unavailable'
      return decodePinResponse(result.body, candidate)
    },
  }
}

export function createAddressClient(request: typeof fetch, transport: SandboxReliability) {
  async function resolve(sent: ReattemptWire | null, result: MutationResult,
    key: string, budget: DatabaseBudget, beforeRead?: () => Promise<boolean>): Promise<Outcome> {
    const initial = classify(sent, result)
    if (initial === 'confirmed' || initial === 'rejected' || initial === 'deferred') return initial
    // Authorization can commit immediately before a cutoff. Keep that marker fenced,
    // but the transport knows it did not start a request, so there is nothing to read.
    if (!sent || result.kind === 'not_dispatched') return 'unconfirmed'
    if (!beforeRead || remainingMs(budget) <= addressFinalizationMs) return 'unconfirmed'
    const read = await transport.readShipment(request, key, sent.awb, { ...options(budget), beforeRead, maxAttempts: 1 })
    if (read.kind !== 'ok') return 'unconfirmed'
    if (initial === 'needs_readback') {
      if (isObject(read.body) && Object.hasOwn(read.body, 'address_update')) {
        const info = describeAddressShipment(read.body, sent)
        return info.keyed_update_matches && !info.has_conflict && info.idempotency_key_matches !== false &&
          info.has_updated_true !== false && (info.address_matches === null || info.address_matches)
          ? 'confirmed' : 'unconfirmed'
      }
      return snapshotMatches(read.body, sent) ? 'confirmed' : 'unconfirmed'
    }
    // Read-back alone never proves causation without a keyed address_update confirmation.
    const snapshot = z.object({ awb: shipment, address_update: keyedReceipt }).safeParse(read.body)
    if (!snapshot.success || snapshot.data.awb !== sent.awb) return 'unconfirmed'
    if (isObject(read.body) && (hasSignalConflict(read.body, false) ||
      matchKey(read.body, sent.idempotencyKey) === false || matchUpdatedTrue(read.body) === false ||
      (Object.hasOwn(read.body, 'address') && !snapshotMatches(read.body, sent)))) return 'unconfirmed'
    return classify(sent, { kind: 'ok', body: snapshot.data.address_update }) === 'confirmed' ? 'confirmed' : 'unconfirmed'
  }

  return {
    ...createAddressPinClient(request, transport),
    async write(key: string, authorize: () => Promise<ReattemptWire | null>, budget: DatabaseBudget,
      beforeRead?: () => Promise<boolean>, onDeferred?: (result: MutationResult) => Promise<void>): Promise<Outcome> {
      let sent: ReattemptWire | null = null
      const result = await transport.writeAddress(request, key, async () => {
        sent = await authorize()
        return sent
      }, options(budget))
      if (!sent) await onDeferred?.(result)
      return resolve(sent, result, key, budget, beforeRead)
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

export type AddressClient = ReturnType<typeof createAddressPinClient> & Partial<Pick<ReturnType<typeof createAddressClient>, 'write'>>
