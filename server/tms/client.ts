import type { CoordinationFailure } from './postgres-rate-limiter.ts'
import type { Config } from '../persistence/protection.ts'
import { ndrEnvelope } from './contracts.ts'
import type { NdrRecord } from './contracts.ts'
import { isValidApiKey, isValidAwb } from './request-values.ts'
import { maxAttemptTimeoutMs, sharedTmsReliability } from './reliability.ts'
import type { OperationOptions, ReliableReadResult, TmsReliability } from './reliability.ts'

export type LookupResult =
  | { kind: CoordinationFailure }
  | { kind: 'found'; ndr: NdrRecord; customerRef?: Buffer | null }
  | { kind: 'not_found' }
  | { kind: 'ambiguous' }
  | { kind: 'awb_mismatch' }
  | { kind: 'invalid_input' }
  | { kind: 'authentication' }
  | { kind: 'rate_limit'; retryAfterSeconds?: number; cooldownError?: 'quota_coordination_unavailable' }
  | { kind: 'unavailable' }
  | { kind: 'malformed_response' }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'request_rejected'; httpStatus: number }

interface LookupOptions extends OperationOptions {
  apiKey: string
  awb: string
  identity?: { tenant: string; config: Config }
}

export interface TmsClient {
  lookupNdr(input: LookupOptions): Promise<LookupResult>
}

// Call only after validating the entire envelope. The public business projection omits the source field.
export function extractCustomer(body: unknown, index: number, tenant: string, config: Config) {
  const envelope = body as { data: Array<{ customer?: { phone?: unknown } | null }> }
  const phone = envelope.data[index]?.customer?.phone
  // The trusted Indian TMS supplies domestic mobiles here. Keep generic identity validation strict.
  return config.customer(tenant, typeof phone === 'string' && phone.length === 10 && /^[6-9][0-9]{9}$/.test(phone)
    ? '+91' + phone : phone)
}

export function classifyLookup(body: unknown, awb: string): LookupResult {
  const parsed = ndrEnvelope.safeParse(body)
  if (!parsed.success) return { kind: 'malformed_response' }
  const { data, next_page, page } = parsed.data
  if (data.some(record => record.awb !== awb)) return { kind: 'awb_mismatch' }
  if (next_page !== null || data.length > 1 || (page !== undefined && page > 1)) return { kind: 'ambiguous' }
  const record = data[0]
  return record === undefined ? { kind: 'not_found' } : { kind: 'found', ndr: record }
}

export function createTmsClient(options: {
  fetch?: typeof fetch
  reliability?: TmsReliability
  maxAttempts?: 1 | 2 | 3
  deferRateLimit?: boolean
  requireConsistentTotal?: boolean
  reportFailure?: (kind: ReliableReadResult['kind'], status?: number) => void
} = {}): TmsClient {
  const request = options.fetch ?? fetch
  const reliability = options.reliability ?? sharedTmsReliability

  // The supplied key scopes the read. No tenant identifier was observed in the
  // response, so actual cross-tenant isolation needs live verification.
  return {
    async lookupNdr({ apiKey, awb, identity, timeoutMs = maxAttemptTimeoutMs, deadlineMs, priority, signal }): Promise<LookupResult> {
      if (!isValidApiKey(apiKey)) return { kind: 'authentication' }
      if (!isValidAwb(awb)) return { kind: 'invalid_input' }
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxAttemptTimeoutMs) return { kind: 'invalid_input' }

      if (deadlineMs !== undefined && !Number.isFinite(deadlineMs)) return { kind: 'invalid_input' }
      if (priority !== undefined && priority !== 'interactive' && priority !== 'background') return { kind: 'invalid_input' }

      const response = await reliability.read(request, apiKey, { awb }, {
        timeoutMs, deadlineMs, priority, signal, maxAttempts: options.maxAttempts,
        deferRateLimit: options.deferRateLimit, stopOn429: options.deferRateLimit,
      })
      if (response.kind === 'ok') {
        const result = classifyLookup(response.body, awb)
        if (options.requireConsistentTotal && (result.kind === 'found' || result.kind === 'not_found')) {
          const { total } = response.body as { total?: number }
          if (total !== undefined && total !== (result.kind === 'found' ? 1 : 0)) return { kind: 'ambiguous' }
        }
        if (result.kind === 'found' && identity) {
          result.customerRef = extractCustomer(response.body, 0, identity.tenant, identity.config)
        }
        return result
      }
      options.reportFailure?.(response.kind, response.status)
      if (response.kind === 'rate_limit') {
        return response.retryAfterSeconds === undefined
          ? { kind: 'rate_limit' } : { kind: 'rate_limit', retryAfterSeconds: response.retryAfterSeconds }
      }
      if (response.kind !== 'http_failure') return { kind: response.kind }
      if (response.redirected || response.status === 0 || response.status >= 500
        || (response.status >= 300 && response.status < 400)) return { kind: 'unavailable' }
      if (response.status === 401 || response.status === 403) return { kind: 'authentication' }
      if (response.status === 429) {
        if (response.cooldownError) return { kind: 'rate_limit', retryAfterSeconds: response.retryAfterSeconds,
          cooldownError: response.cooldownError }
        const seconds = response.retryAfterSeconds
        return seconds === undefined ? { kind: 'rate_limit' } : { kind: 'rate_limit', retryAfterSeconds: seconds }
      }
      // 404 semantics are unverified. Only an explicitly complete empty 200 is not_found.
      if (response.status >= 400 && response.status < 500) return { kind: 'request_rejected', httpStatus: response.status }
      return { kind: 'malformed_response' }
    },
  }
}
