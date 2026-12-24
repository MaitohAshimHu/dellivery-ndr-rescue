import { z } from 'zod'
import { proposal, slots } from '../../shared/contracts.ts'
import { deliveryWindow } from '../window.ts'
import type { EvidenceTarget, ReattemptEvidence } from './reattempt.ts'
import { isValidShipmentAwb } from './request-values.ts'

export const sandboxReason = 'CUSTOMER_NOT_REACHABLE'
export const scheduledEvent = 'reattempt_scheduled'
export const sandboxEventNames = [
  'reattempt', 're_attempt', scheduledEvent, 're_attempt_scheduled', 'reattempt_requested',
  'delivery_reattempt', 'delivery_attempt', 'delivery_attempted', 'delivery_scheduled', 'appointment_scheduled',
  'status_update', 'ndr', 'scheduled', 'rescheduled', 'out_for_delivery', 'delivered',
] as const

export function sandboxEnum(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[ -]/g, '_') : undefined
}

export function isScheduleEvent(value: unknown) {
  return sandboxEnum(value) === scheduledEvent
}

export function sandboxFixtureBody(reason = sandboxReason, language = 'en') {
  return JSON.stringify({ reason_code: reason, language, customer_name: 'Synthetic Evaluator Fixture' })
}

export const sandboxFixtureResponse = z.object({
  awb: z.string().refine(isValidShipmentAwb),
  ndr_id: z.string().trim().min(1),
  attempted_at: z.iso.datetime({ offset: true }),
  reason_code: z.string().refine(value => value.toUpperCase() === sandboxReason).optional(),
})

const bookingFields = z.object({ ...proposal.shape, idempotency_key: z.uuid().optional() })
const scheduledReceipt = z.object({
  awb: z.string().refine(isValidShipmentAwb),
  date: proposal.shape.date.optional(),
  slot: proposal.shape.slot.optional(),
  idempotency_key: z.uuid().optional(),
})

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function fieldType(row: Record<string, unknown> | undefined, field: string) {
  if (!row || !Object.hasOwn(row, field)) return 'missing'
  const value = row[field]
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

function statusClass(value: unknown) {
  const status = sandboxEnum(value)
  if (status === undefined) return value === undefined ? 'missing' : 'invalid_type'
  if (['failed', 'failure', 'rejected', 'error', 'not_applied', 'invalid', 'cancelled', 'canceled', 'denied'].includes(status))
    return 'negative'
  if (['pending', 'queued', 'in_progress', 'processing', 'requested', 'reattempt_requested'].includes(status)) return 'pending'
  if (['ok', 'success', 'succeeded', 'accepted', 'applied', 'scheduled', 'confirmed', 'booked', scheduledEvent].includes(status))
    return 'positive'
  return 'unrecognized'
}

function receiptSignal(row: Record<string, unknown> | undefined) {
  const status = statusClass(row?.status)
  const outcome = statusClass(row?.outcome)
  const negative = ['ok', 'success', 'accepted', 'updated'].some(field => row?.[field] === false) ||
    Boolean(row?.error) || (Array.isArray(row?.errors) && row.errors.length > 0) ||
    status === 'negative' || outcome === 'negative'
  return { status, outcome, negative, pending: status === 'pending' || outcome === 'pending' }
}

export function describeSandboxRequest(target: Pick<EvidenceTarget, 'date' | 'slot'>, now = new Date()) {
  const day = deliveryWindow(now).findIndex(entry => entry.eligible && entry.date === target.date)
  return { ist_day_offset: day < 0 ? null : day, date_valid: day >= 0, slot_valid: slots.includes(target.slot) }
}

function matchFields(row: Record<string, unknown> | undefined, target: Partial<EvidenceTarget>) {
  return {
    date_match: row?.date === undefined || target.date === undefined ? null : row.date === target.date,
    slot_match: row?.slot === undefined || target.slot === undefined ? null : row.slot === target.slot,
    key_match: row?.idempotency_key === undefined || target.idempotencyKey === undefined
      ? null : row.idempotency_key === target.idempotencyKey,
  }
}

export function describeSandboxReceipt(body: unknown, target: EvidenceTarget) {
  const row = record(body)
  const signal = receiptSignal(row)
  const nested = [receiptSignal(record(row?.data)), receiptSignal(record(row?.result))]
  const negative = signal.negative || nested.some(item => item.negative)
  const pending = signal.pending || nested.some(item => item.pending)
  return {
    identity_match: row?.awb === target.awb,
    status: signal.status, outcome: signal.outcome,
    semantic_rejection: negative, pending,
    fields: Object.fromEntries(['awb', 'status', 'outcome', 'ok', 'success', 'accepted', 'updated', 'error', 'errors',
      'data', 'result', 'date', 'slot', 'idempotency_key'].map(field => [field, fieldType(row, field)])),
    ...matchFields(row, target),
    request: describeSandboxRequest(target),
  }
}

export function describeSandboxShipment(body: unknown, target: Pick<EvidenceTarget, 'awb'> & Partial<EvidenceTarget>) {
  const row = record(body)
  const timeline = Array.isArray(row?.timeline) ? row.timeline : null
  const events = timeline?.map(record)
  const scheduled = events?.filter(entry => isScheduleEvent(entry?.event))
  return {
    identity_match: row?.awb === target.awb,
    fields: Object.fromEntries(['awb', 'status', 'timeline', 'data', 'shipment', 'events'].map(field => [field, fieldType(row, field)])),
    timeline_count: timeline?.length ?? null,
    schedule_event_count: scheduled?.length ?? null,
    literal_schedule_event_count: scheduled?.filter(entry => entry?.event === scheduledEvent).length ?? null,
    unrecognized_event_count: events?.filter(entry => !sandboxEventNames.some(name => name === sandboxEnum(entry?.event))).length ?? null,
    schedule_fields: scheduled?.slice(0, 5).map(entry => ({
      date_type: fieldType(entry, 'date'), slot_type: fieldType(entry, 'slot'), key_type: fieldType(entry, 'idempotency_key'),
      ...matchFields(entry, target),
    })) ?? [],
  }
}

export const sandboxEvidence: ReattemptEvidence = {
  immediateReplay: true,
  scheduleCount,
  receiptDiagnostics: describeSandboxReceipt,
  shipmentDiagnostics: describeSandboxShipment,
  confirmsWrite(body, target) {
    const receipt = scheduledReceipt.safeParse(body)
    const diagnostic = describeSandboxReceipt(body, target)
    return !diagnostic.semantic_rejection && !diagnostic.pending && receipt.success &&
      receipt.data.awb === target.awb && (receipt.data.date ?? target.date) === target.date &&
      (receipt.data.slot ?? target.slot) === target.slot &&
      (receipt.data.idempotency_key ?? target.idempotencyKey) === target.idempotencyKey
  },
  shipment(timeline, target, acknowledgedBaseline) {
    const correlated = timeline.filter(entry => entry.idempotency_key === target.idempotencyKey)
    if (correlated.length) {
      const entry = correlated[0]
      const booked = bookingFields.safeParse(entry)
      if (correlated.length !== 1 || !isScheduleEvent(entry?.event)) return 'unknown'
      if (booked.success && booked.data.date === target.date && booked.data.slot === target.slot) return 'confirmed'
      if (!entry) return 'unknown'
      if ((entry.date !== undefined && entry.date !== target.date) || (entry.slot !== undefined && entry.slot !== target.slot))
        return 'unknown'
    }
    // A fresh schedule corroborates a synchronous acknowledgement. Restrict the
    // unkeyed case to a clean baseline to rule out unchanged historical bookings.
    const scheduled = timeline.filter(entry => isScheduleEvent(entry.event))
    const entry = scheduled[0]
    return acknowledgedBaseline === 0 && scheduled.length === 1 && entry &&
      (entry.date === undefined || entry.date === target.date) && (entry.slot === undefined || entry.slot === target.slot) &&
      (entry.idempotency_key === undefined || entry.idempotency_key === target.idempotencyKey) ? 'confirmed' : 'unknown'
  },
}

export function scheduleCount(timeline: readonly { event: string }[]) {
  return timeline.filter(entry => isScheduleEvent(entry.event)).length
}
