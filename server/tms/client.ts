import { ndrEnvelope } from './contracts.ts'
import type { NdrRecord } from './contracts.ts'
import { isValidApiKey, isValidAwb } from './request-values.ts'
import { readNdrJson } from './read-json.ts'

const maxTimeoutMs = 4000

export type LookupResult =
  | { kind: 'found'; ndr: NdrRecord }
  | { kind: 'not_found' }
  | { kind: 'ambiguous' }
  | { kind: 'awb_mismatch' }
  | { kind: 'invalid_input' }
  | { kind: 'authentication' }
  | { kind: 'rate_limit'; retryAfterSeconds?: number }
  | { kind: 'unavailable' }
  | { kind: 'malformed_response' }
  | { kind: 'timeout' }
  | { kind: 'request_rejected'; httpStatus: number }

export interface TmsClient {
  lookupNdr(input: {
    apiKey: string
    awb: string
    timeoutMs?: number
  }): Promise<LookupResult>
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

export function createTmsClient(options: { fetch?: typeof fetch } = {}): TmsClient {
  const request = options.fetch ?? fetch

  // The supplied key scopes the read. No tenant identifier was observed in the
  // response, so actual cross-tenant isolation needs live verification.
  return {
    async lookupNdr({ apiKey, awb, timeoutMs = maxTimeoutMs }): Promise<LookupResult> {
      if (!isValidApiKey(apiKey)) return { kind: 'authentication' }
      if (!isValidAwb(awb)) return { kind: 'invalid_input' }
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) return { kind: 'invalid_input' }

      const response = await readNdrJson(request, apiKey, { awb }, timeoutMs)
      if (response.kind === 'ok') return classifyLookup(response.body, awb)
      if (response.kind !== 'http_failure') return { kind: response.kind }
      if (response.redirected || response.status === 0 || response.status >= 500
        || (response.status >= 300 && response.status < 400)) return { kind: 'unavailable' }
      if (response.status === 401 || response.status === 403) return { kind: 'authentication' }
      if (response.status === 429) {
        const seconds = response.retryAfterSeconds
        return seconds === undefined ? { kind: 'rate_limit' } : { kind: 'rate_limit', retryAfterSeconds: seconds }
      }
      // 404 semantics are unverified. Only an explicitly complete empty 200 is not_found.
      if (response.status >= 400 && response.status < 500) return { kind: 'request_rejected', httpStatus: response.status }
      return { kind: 'malformed_response' }
    },
  }
}
