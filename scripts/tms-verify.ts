import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createTmsClient } from '../server/tms/client.ts'
import type { LookupResult } from '../server/tms/client.ts'
import { isValidApiKey, isValidAwb, retryAfterSeconds } from '../server/tms/request-values.ts'

const sampleEnvelope = z.object({
  data: z.array(z.object({ awb: z.string().refine(isValidAwb) })).max(1),
})

interface VerificationSummary {
  sample_http_status?: number
  sample_status: 'invalid_credential' | 'unavailable' | 'timeout' | 'http_failure' | 'malformed_response' | 'not_found' | 'found'
  awb_found: boolean
  lookup_status: LookupResult['kind'] | 'not_attempted'
  matching_awb: boolean
  required_fields_valid: boolean
  retry_after_seconds?: number
}

// Manual only. The summary contains no response fields or raw exceptions.
export async function verifyTms(apiKey: string | undefined, request: typeof fetch = fetch): Promise<VerificationSummary> {
  const summary: VerificationSummary = {
    sample_status: 'invalid_credential', awb_found: false,
    lookup_status: 'not_attempted', matching_awb: false, required_fields_valid: false,
  }
  if (!isValidApiKey(apiKey)) return summary

  summary.sample_status = 'unavailable'
  const signal = AbortSignal.timeout(5000)
  try {
    const url = new URL('/v1/ndr', 'https://d2fx6o52qv8n2b.cloudfront.net')
    url.search = new URLSearchParams({ status: 'open', per_page: '1' }).toString()
    const response = await request(url, {
      method: 'GET', headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'error', signal,
    })
    summary.sample_http_status = response.status
    if (signal.aborted || response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {})
      summary.sample_status = signal.aborted ? 'timeout' : 'http_failure'
      if (!signal.aborted && !response.redirected && response.status === 429) {
        const seconds = retryAfterSeconds(response.headers.get('Retry-After'))
        if (seconds !== undefined) summary.retry_after_seconds = seconds
      }
      return summary
    }

    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      if (signal.aborted) summary.sample_status = 'timeout'
      else summary.sample_status = error instanceof SyntaxError ? 'malformed_response' : 'unavailable'
      return summary
    }
    if (signal.aborted) {
      summary.sample_status = 'timeout'
      return summary
    }

    const sample = sampleEnvelope.safeParse(body)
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
    const result = await createTmsClient({ fetch: request }).lookupNdr({ apiKey, awb })
    summary.lookup_status = result.kind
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
    if (summary.sample_status === 'unavailable' && signal.aborted) summary.sample_status = 'timeout'
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = await verifyTms(process.env.TMS_API_KEY)
  console.log(JSON.stringify(summary))
  process.exitCode = summary.matching_awb && summary.required_fields_valid ? 0 : 1
}
