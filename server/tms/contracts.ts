import { z } from 'zod'
import { isValidAwb } from './request-values.ts'

export interface NdrRecord {
  ndrId: string
  awb: string
  brand: string
  status: string
  reasonCode: string
  attemptedAt: string
  preferredLanguage: string | null
}

const nonBlank = z.string().refine(value => value.trim().length > 0)
const timestamp = z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)))

// Require the identity and business fields used by the first re-attempt flow.
// Their presence across shipments, provider enums and timestamp representation
// still need live verification.
const lookupRecord = z.object({
  ndr_id: nonBlank,
  awb: z.string().refine(isValidAwb),
  brand: nonBlank,
  status: nonBlank,
  reason_code: nonBlank,
  attempted_at: timestamp,
  customer: z.object({ preferred_language: z.string().nullish() }).nullish(),
})

// Only the status=open list request establishes the status of an omitted field.
// Explicit null, blank or contradictory statuses still invalidate the page.
const openRecord = lookupRecord.extend({
  status: z.string().refine(value => value.toLowerCase() === 'open').default('open'),
})

export const ndrSampleEnvelope = z.object({
  data: z.array(z.object({ awb: z.string().refine(isValidAwb) })).max(1),
})

const projectRecord = (record: z.output<typeof lookupRecord>): NdrRecord => ({
  ndrId: record.ndr_id,
  awb: record.awb,
  brand: record.brand,
  status: record.status,
  reasonCode: record.reason_code,
  attemptedAt: record.attempted_at,
  preferredLanguage: record.customer?.preferred_language?.trim() || null,
})

// The default lookup is provisionally assumed to start at the first page,
// with null continuation at the end. Total semantics and indexing are unverified.
export const ndrEnvelope = z.object({
  data: z.array(lookupRecord.transform(projectRecord)),
  next_page: z.number().int().nonnegative().nullable(),
  page: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  per_page: z.number().int().positive().optional(),
})

export function openListEnvelope(page: number, pageLimit: number) {
  return ndrEnvelope.extend({
    data: z.array(openRecord.transform(projectRecord)).max(50),
    page: z.literal(page),
    per_page: z.literal(50).optional(),
    // Increasing continuations prevent cycles even across restarts.
    next_page: z.number().int().nullable().refine(next => next === null || (next > page && next <= pageLimit)),
  })
}
