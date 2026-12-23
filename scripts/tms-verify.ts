import { pathToFileURL } from 'node:url'
import { sharedTmsReliability } from '../server/tms/reliability.ts'
import type { CoordinationFailure } from '../server/tms/postgres-rate-limiter.ts'
import type { TmsReliability } from '../server/tms/reliability.ts'
import { z } from 'zod'
import { createTmsClient } from '../server/tms/client.ts'
import type { LookupResult } from '../server/tms/client.ts'
import { isValidApiKey, isValidAwb } from '../server/tms/request-values.ts'

const sampleEnvelope = z.object({
  data: z.array(z.object({ awb: z.string().refine(isValidAwb) })).max(1),
})

interface VerificationSummary {
  sample_http_status?: number
  sample_status: CoordinationFailure | 'invalid_credential' | 'invalid_input' | 'unavailable' | 'timeout' | 'cancelled' | 'rate_limit' | 'http_failure' | 'malformed_response' | 'not_found' | 'found'
  awb_found: boolean
  lookup_status: LookupResult['kind'] | 'not_attempted'
  matching_awb: boolean
  required_fields_valid: boolean
  retry_after_seconds?: number
  cooldown_error?: 'quota_coordination_unavailable'
}

// Manual only. The summary contains no response fields or raw exceptions.
export async function verifyTms(
  apiKey: string | undefined, request: typeof fetch = fetch, reliability: TmsReliability = sharedTmsReliability,
): Promise<VerificationSummary> {
  const summary: VerificationSummary = {
    sample_status: 'invalid_credential', awb_found: false,
    lookup_status: 'not_attempted', matching_awb: false, required_fields_valid: false,
  }
  if (!isValidApiKey(apiKey)) return summary

  summary.sample_status = 'unavailable'
  try {
    const response = await reliability.read(request, apiKey, { status: 'open', per_page: '1' }, {
      deadlineMs: Date.now() + 5000, maxAttempts: 1,
    })
    if (response.status !== undefined) summary.sample_http_status = response.status
    if (response.kind !== 'ok') {
      summary.sample_status = response.kind
      if (response.kind === 'http_failure' && response.cooldownError) summary.cooldown_error = response.cooldownError
      if ((response.kind === 'http_failure' || response.kind === 'rate_limit') && response.retryAfterSeconds !== undefined) {
        summary.retry_after_seconds = response.retryAfterSeconds
      }
      return summary
    }

    const sample = sampleEnvelope.safeParse(response.body)
    if (!sample.success) {
      summary.sample_status = 'malformed_response'
      return summary
    }
    const awb = sample.data.data[0]?.awb
    if (awb === undefined) {
      summary.sample_status = 'not_found'
      return summary
    }
    summary.sample_status = 'found'
    summary.awb_found = true

    summary.lookup_status = 'unavailable'
    const result = await createTmsClient({ fetch: request, reliability, maxAttempts: 1 }).lookupNdr({ apiKey, awb })
    summary.lookup_status = result.kind
    if (result.kind === 'rate_limit' && result.cooldownError) summary.cooldown_error = result.cooldownError
    if (result.kind === 'rate_limit' && result.retryAfterSeconds !== undefined) {
      summary.retry_after_seconds = result.retryAfterSeconds
    }
    // A found result is produced only after the real reader validates its contract.
    if (result.kind === 'found') {
      summary.required_fields_valid = true
      summary.matching_awb = result.ndr.awb === awb
    }
  } catch {
    // Preserve a safe status only; thrown errors can contain URLs and PII.
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = await verifyTms(process.env.TMS_API_KEY)
  console.log(JSON.stringify(summary))
  process.exitCode = summary.matching_awb && summary.required_fields_valid ? 0 : 1
}
