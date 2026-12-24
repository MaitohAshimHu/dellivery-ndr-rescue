import { z } from 'zod'
import { proposal } from '../../shared/contracts.ts'
import { isValidShipmentAwb } from './request-values.ts'
import { sharedTmsReliability } from './reliability.ts'
import type { MutationResult, OperationOptions, ReliableReadResult, ReattemptReliability } from './reliability.ts'
import type { ReattemptWire } from './read-json.ts'

const note = 'Customer confirmed delivery re-attempt'
const wireBody = proposal.extend({ note: z.literal(note) })
const stored = proposal.extend({ kind: z.literal('reattempt'), awb: z.string().refine(isValidShipmentAwb), body: z.string().max(512) })
export type StoredReattempt = z.infer<typeof stored>

export function freezeReattempt(awb: string, date: string, slot: StoredReattempt['slot']) {
  const body = JSON.stringify(wireBody.parse({ date, slot, note }))
  return JSON.stringify(stored.parse({ kind: 'reattempt', awb, date, slot, body }))
}

export function decodeReattempt(payload: string): StoredReattempt {
  const action = stored.parse(JSON.parse(payload))
  const wire = wireBody.parse(JSON.parse(action.body))
  if (wire.date !== action.date || wire.slot !== action.slot) throw Error('Invalid immutable re-attempt')
  return action
}

// The inspected shipment had these three fields. Event values and additional fields are unverified.
const shipmentEnvelope = z.object({
  awb: z.string().refine(isValidShipmentAwb), status: z.string().min(1),
  timeline: z.array(z.looseObject({ event: z.string().min(1) })),
})
type Timeline = z.infer<typeof shipmentEnvelope>['timeline']
export function shipmentTimeline(body: unknown, awb: string): Timeline | null {
  const parsed = shipmentEnvelope.safeParse(body)
  return parsed.success && parsed.data.awb === awb ? parsed.data.timeline : null
}

export type EvidenceTarget = StoredReattempt & { idempotencyKey: string }
type EvidenceKind = 'confirmed' | 'rejected' | 'retry_not_applied' | 'unknown'
export interface ReattemptEvidence {
  // Trusted, provider-specific code must establish exact action correlation and applicable booking fields.
  shipment(timeline: Timeline, target: EvidenceTarget, acknowledgedBaseline?: number): EvidenceKind
  scheduleCount?(timeline: Timeline): number
  confirmsWrite?(body: unknown, target: EvidenceTarget): boolean
  receiptDiagnostics?(body: unknown, target: EvidenceTarget): object
  shipmentDiagnostics?(body: unknown, target: EvidenceTarget): object
  definitelyRejected?(status: number): boolean
  immediateReplay?: boolean
  replayRetentionMs?: number
}
export type Evidence = { kind: 'confirmed' | 'rejected' | 'unknown' } | { kind: 'retry_not_applied'; retentionMs: number }

const retryableWriteStatuses = [500, 502, 503, 504]

function canRetryAmbiguousWrite(result: MutationResult) {
  if (result.kind === 'http_failure') return !result.redirected && retryableWriteStatuses.includes(result.status)
  return (result.kind === 'timeout' || result.kind === 'unavailable') &&
    (result.status === undefined || (result.status >= 200 && result.status < 300) || retryableWriteStatuses.includes(result.status))
}

export function classifyShipment(body: unknown, target: EvidenceTarget, evidence?: ReattemptEvidence, acknowledgedBaseline?: number): Evidence {
  const timeline = shipmentTimeline(body, target.awb)
  if (!timeline || !evidence) return { kind: 'unknown' }
  const kind = evidence.shipment(timeline, target, acknowledgedBaseline)
  if (kind === 'confirmed' || kind === 'rejected') return { kind }
  const retentionMs = evidence.replayRetentionMs
  if (kind === 'retry_not_applied' && retentionMs !== undefined && Number.isSafeInteger(retentionMs) && retentionMs > 0)
    return { kind, retentionMs }
  return { kind: 'unknown' }
}

export function createReattemptClient(options: {
  fetch?: typeof fetch; reliability?: ReattemptReliability; evidence?: ReattemptEvidence
  report?: (stage: 'baseline' | 'dispatch' | 'receipt' | 'reconciliation', result: string, httpStatus?: number,
    details?: object) => void
} = {}) {
  const request = options.fetch ?? fetch
  const reliability = options.reliability ?? sharedTmsReliability
  const evidence = options.evidence
  const count = evidence?.scheduleCount
  function baselineFailure(result: ReliableReadResult): ReliableReadResult {
    if (result.kind === 'http_failure' && result.status === 429 && !result.redirected)
      return { kind: 'rate_limit', retryAfterSeconds: result.retryAfterSeconds }
    return result.kind === 'ok' ? { kind: 'malformed_response' as const } : result
  }
  return {
    dispatchEnabled: evidence !== undefined,
    canRetryImmediately(result: MutationResult) {
      return evidence?.immediateReplay === true && canRetryAmbiguousWrite(result)
    },
    readBaseline: count && (async (apiKey: string, target: EvidenceTarget, budget: OperationOptions) => {
      const result = await reliability.readShipment(request, apiKey, target.awb, {
        ...budget, maxAttempts: 2, deferRateLimit: true, stopOn429: true,
      })
      const timeline = result.kind === 'ok' ? shipmentTimeline(result.body, target.awb) : null
      const details = result.kind === 'ok' ? evidence?.shipmentDiagnostics?.(result.body, target) : undefined
      if (timeline) {
        options.report?.('baseline', 'verified_snapshot', result.status, details)
        return { count: count(timeline) }
      }
      const failure = baselineFailure(result)
      options.report?.('baseline', failure.kind, result.status, details)
      return failure
    }),
    async write(apiKey: string, authorize: () => Promise<ReattemptWire | null>, budget: OperationOptions) {
      if (!evidence) return { kind: 'not_dispatched' } as const
      const result = await reliability.writeReattempt(request, apiKey, authorize, { ...budget, readBody: !!evidence.confirmsWrite })
      options.report?.('dispatch', result.kind, result.status)
      return result
    },
    confirmsWrite(result: MutationResult, target: EvidenceTarget) {
      const confirmed = result.kind === 'ok' && result.status === 200 && evidence?.confirmsWrite?.(result.body, target) === true
      if (result.kind === 'ok') options.report?.('receipt', confirmed ? 'corroboration_candidate' : 'unverified', result.status,
        evidence?.receiptDiagnostics?.(result.body, target))
      return confirmed
    },
    isDefiniteRejection(status: number) {
      return status >= 400 && status < 500 && status !== 429 && evidence?.definitelyRejected?.(status) === true
    },
    async read(apiKey: string, target: EvidenceTarget, budget: OperationOptions, beforeRead?: () => Promise<boolean>,
      acknowledgedBaseline?: number): Promise<Evidence> {
      const result = await reliability.readShipment(request, apiKey, target.awb, {
        ...budget, maxAttempts: count ? 2 : 1, deferRateLimit: true, stopOn429: true, beforeRead,
      })
      if (result.kind !== 'ok') {
        options.report?.('reconciliation', result.kind, result.status)
        return { kind: 'unknown' }
      }
      const outcome = classifyShipment(result.body, target, evidence, acknowledgedBaseline)
      const details = evidence?.shipmentDiagnostics?.(result.body, target)
      options.report?.('reconciliation', outcome.kind === 'unknown'
        ? shipmentTimeline(result.body, target.awb) ? 'evidence_unverified' : 'shipment_unverified'
        : outcome.kind, result.status, details)
      return outcome
    },
  }
}
export type ReattemptClient = ReturnType<typeof createReattemptClient>
