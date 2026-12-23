import { z } from 'zod'
import { proposal } from '../../shared/contracts.ts'
import { isValidShipmentAwb } from './request-values.ts'
import { sharedTmsReliability } from './reliability.ts'
import type { OperationOptions, ReattemptReliability } from './reliability.ts'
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
export type EvidenceTarget = StoredReattempt & { idempotencyKey: string }
type EvidenceKind = 'confirmed' | 'rejected' | 'retry_not_applied' | 'unknown'
export interface ReattemptEvidence {
  // Trusted, provider-specific code must establish exact action correlation and applicable booking fields.
  shipment(timeline: Timeline, target: EvidenceTarget): EvidenceKind
  definitelyRejected?(status: number): boolean
  replayRetentionMs?: number
}
export type Evidence = { kind: 'confirmed' | 'rejected' | 'unknown' } | { kind: 'retry_not_applied'; retentionMs: number }

export function classifyShipment(body: unknown, target: EvidenceTarget, evidence?: ReattemptEvidence): Evidence {
  const parsed = shipmentEnvelope.safeParse(body)
  if (!parsed.success || parsed.data.awb !== target.awb || !evidence) return { kind: 'unknown' }
  const kind = evidence.shipment(parsed.data.timeline, target)
  if (kind === 'confirmed' || kind === 'rejected') return { kind }
  const retentionMs = evidence.replayRetentionMs
  if (kind === 'retry_not_applied' && retentionMs !== undefined && Number.isSafeInteger(retentionMs) && retentionMs > 0)
    return { kind, retentionMs }
  return { kind: 'unknown' }
}

export function createReattemptClient(options: {
  fetch?: typeof fetch; reliability?: ReattemptReliability; evidence?: ReattemptEvidence
} = {}) {
  const request = options.fetch ?? fetch
  const reliability = options.reliability ?? sharedTmsReliability
  const evidence = options.evidence
  return {
    dispatchEnabled: evidence !== undefined,
    async write(apiKey: string, authorize: () => Promise<ReattemptWire | null>, budget: OperationOptions) {
      if (!evidence) return { kind: 'not_dispatched' } as const
      return reliability.writeReattempt(request, apiKey, authorize, budget)
    },
    isDefiniteRejection(status: number) {
      return status >= 400 && status < 500 && status !== 429 && evidence?.definitelyRejected?.(status) === true
    },
    async read(apiKey: string, target: EvidenceTarget, budget: OperationOptions, beforeRead?: () => Promise<boolean>): Promise<Evidence> {
      const result = await reliability.readShipment(request, apiKey, target.awb, {
        ...budget, maxAttempts: 1, deferRateLimit: true, beforeRead,
      })
      return result.kind === 'ok' ? classifyShipment(result.body, target, evidence) : { kind: 'unknown' }
    },
  }
}
export type ReattemptClient = ReturnType<typeof createReattemptClient>
