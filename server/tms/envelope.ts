import { z } from 'zod'
import { isValidShipmentAwb } from './request-values.ts'

// Shared bounded envelope and field-consistency validators for TMS runtime responses.
export const supportedEnvelopes = ['data', 'result', 'shipment'] as const
export const returnStatusFields = ['rto_status', 'return_status'] as const
export const returnInitiationBooleanFields = ['rto', 'is_rto', 'rto_initiated', 'return_initiated'] as const
export const returnCompletionBooleanFields = ['rto_completed', 'return_completed', 'returned'] as const
export const returnBooleanFields = [...returnInitiationBooleanFields, ...returnCompletionBooleanFields] as const
export const inertReturnStatusTokens = new Set([
  'none', 'not_initiated', 'not_started', 'not_requested', 'not_applicable', 'na',
])
export const negativeReturnStatusTokens = new Set([
  'rto_cancelled', 'rto_canceled', 'rto_rejected', 'rto_failed',
  'return_cancelled', 'return_canceled', 'return_rejected', 'return_failed',
  'cancelled', 'canceled', 'rejected', 'failed', 'failure', 'denied', 'error',
])
export const pendingReturnStatusTokens = new Set([
  'rto_pending', 'return_pending', 'rto_requested', 'return_requested',
  'pending', 'requested', 'queued', 'processing', 'in_progress',
])

export type EnvelopeRow = { path: string; row: Record<string, unknown> }
export type ReturnStatusCategory = 'missing' | 'inert' | 'negative' | 'pending' | 'active_or_unknown'

export function asEnvelopeRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

export function ownField(row: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined
}

export function collectEnvelopeRows(body: unknown): EnvelopeRow[] {
  const top = asEnvelopeRecord(body)
  if (!top) return []
  const rows: EnvelopeRow[] = [{ path: 'root', row: top }]
  for (const name of supportedEnvelopes) {
    const child = asEnvelopeRecord(ownField(top, name))
    if (!child) continue
    rows.push({ path: name, row: child })
    for (const nestedName of supportedEnvelopes) {
      const grandChild = asEnvelopeRecord(ownField(child, nestedName))
      if (grandChild) rows.push({ path: `${name}.${nestedName}`, row: grandChild })
    }
  }
  return rows
}

export function normalizeContractToken(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null
  if (!/^[\x20-\x7e]+$/u.test(value)) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('://') || trimmed.startsWith('/') || /[@?#&=\\]/.test(trimmed)) return null
  return trimmed.toLowerCase().replace(/[\s_-]+/g, '_')
}

// Bounded camelCase/acronym and separator tokenizer for exact lifecycle and conflict checks.
// Keeps normalizeContractToken() strict so positive matchers never widen unexpectedly.
export function splitContractTokenParts(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.length > 64) return null
  if (!/^[\x20-\x7e]+$/u.test(value)) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('://') || trimmed.startsWith('/') || /[@?#&=\\]/.test(trimmed)) return null
  const spaced = trimmed
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  const parts = spaced.split(/[\s_\-.:/|]+/).filter(Boolean).map(part => part.toLowerCase())
  return parts.length ? parts : null
}

// Bounded punctuation/camelCase/acronym tokenizer strictly for negative and conflict checks.
// Never use this for positive success matchers.
export function splitConflictTokenParts(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.length > 64) return null
  if (!/^[\x20-\x7e]+$/u.test(value)) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('://') || trimmed.startsWith('/') || /[@?#&=\\]/.test(trimmed)) return null
  const spaced = trimmed
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  const parts = spaced.split(/[^A-Za-z0-9]+/).filter(Boolean).map(part => part.toLowerCase())
  return parts.length ? parts : null
}

export function matchEnvelopeAwb(rows: EnvelopeRow[], awb: string): boolean | null {
  if (!isValidShipmentAwb(awb)) return false
  let seen = false
  for (const { row } of rows) {
    for (const field of ['awb', 'awb_number'] as const) {
      if (!Object.hasOwn(row, field)) continue
      seen = true
      if (ownField(row, field) !== awb) return false
    }
  }
  return seen ? true : null
}

export function envelopeKeyStatus(
  rows: EnvelopeRow[],
  expectedKey: string,
  requireUuid = false,
): 'match' | 'mismatch' | 'absent' {
  let matched = false
  for (const { row } of rows) {
    if (!Object.hasOwn(row, 'idempotency_key')) continue
    const value = ownField(row, 'idempotency_key')
    if (typeof value !== 'string' || value !== expectedKey) return 'mismatch'
    if (requireUuid && !z.uuid().safeParse(value).success) return 'mismatch'
    matched = true
  }
  return matched ? 'match' : 'absent'
}

export function hasErrorValue(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false && value !== ''
}

export function hasInvalidReturnBoolean(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => returnBooleanFields.some(field =>
    Object.hasOwn(row, field) && typeof ownField(row, field) !== 'boolean'))
}

export function hasAnyReturnBooleanTrue(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => returnBooleanFields.some(field => ownField(row, field) === true))
}

export function hasAnyReturnInitiationBooleanFalse(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => returnInitiationBooleanFields.some(field => ownField(row, field) === false))
}

export function hasAnyReturnCompletionBooleanTrue(rows: EnvelopeRow[]): boolean {
  return rows.some(({ row }) => returnCompletionBooleanFields.some(field => ownField(row, field) === true))
}

export function returnStatusCategory(value: unknown): ReturnStatusCategory {
  if (value === undefined) return 'missing'
  const token = normalizeContractToken(value)
  if (!token) return 'active_or_unknown'
  if (inertReturnStatusTokens.has(token)) return 'inert'
  if (negativeReturnStatusTokens.has(token)) return 'negative'
  if (pendingReturnStatusTokens.has(token)) return 'pending'
  return 'active_or_unknown'
}

export function returnStatusesInert(rows: EnvelopeRow[]): boolean {
  for (const { row } of rows) {
    for (const field of returnStatusFields) {
      if (!Object.hasOwn(row, field)) continue
      if (returnStatusCategory(ownField(row, field)) !== 'inert') return false
    }
  }
  return true
}

export function validateEnvelopeAddresses<T>(
  rows: EnvelopeRow[],
  parse: (raw: unknown) => T | null,
  equals: (left: T, right: T) => boolean,
): boolean | null {
  let seen = false
  let first: T | null = null
  for (const { row } of rows) {
    if (!Object.hasOwn(row, 'address')) continue
    seen = true
    const parsed = parse(ownField(row, 'address'))
    if (parsed === null) return false
    if (first === null) first = parsed
    else if (!equals(first, parsed)) return false
  }
  return seen ? true : null
}
