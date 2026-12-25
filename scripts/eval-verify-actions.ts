import { addressCopy } from '../server/address.ts'
import { deliveryCopy, deliveryPrompt } from '../server/delivery-copy.ts'
import { startInput, startOutput, turnOutput } from '../shared/contracts.ts'
import { isValidApiKey, isValidShipmentAwb } from '../server/tms/request-values.ts'
import type { LookupResult } from '../server/tms/client.ts'
import type { OperationOptions } from '../server/tms/reliability.ts'
import { sandboxAddressEvidence, sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'
import { VerifyFailure } from './eval-verify.ts'
import type { Options, Summary } from './eval-verify.ts'

export type ActionVerifyCase = 'address' | 'prepaid' | 'rto' | 'opt-out'
export type ActionVerifyStage = 'baseline' | 'before_confirmation' | 'after_confirmation' | 'after_repeat'
export type ActionSnapshot = {
  awb_matches: boolean
  http_status: number | null
  state_category: string
  timeline_count: number | null
  matching_event_count: number | null
  four_field_match?: boolean | null
  payment_mode_category?: string | null
  payment_link_present?: boolean | null
  opted_out_value?: boolean | null
}

export interface ActionFixtureProvider {
  create(credential: string, reasonCode: string, budget: OperationOptions): Promise<string>
  lookup(credential: string, awb: string, budget: OperationOptions): Promise<LookupResult>
  snapshot(kind: ActionVerifyCase, credential: string, awb: string, budget: OperationOptions): Promise<ActionSnapshot>
}

const reasonByCase: Record<ActionVerifyCase, string> = {
  address: 'ADDRESS_ISSUE',
  prepaid: 'COD_NOT_READY',
  rto: 'CUSTOMER_REFUSED',
  'opt-out': 'CUSTOMER_NOT_REACHABLE',
}
const endpoints = '/api/eval/conversations'
const addressInput = 'line1: 12 Synthetic Lane; landmark: Test Gate; city: Chennai; pincode: 600010'
export const verifyAddressWire = {
  line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010',
} as const

function originUrl(input: string) {
  try {
    const url = new URL(input)
    return url.username || url.password || url.pathname !== '/' || url.href !== url.origin + '/' ? null : url
  } catch {
    return null
  }
}

function targetOrigin(input: string, trusted?: string) {
  const url = originUrl(input)
  if (!url) return null
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (loopback && (url.protocol === 'http:' || url.protocol === 'https:')) return url.origin
  return url.protocol === 'https:' && originUrl(trusted ?? '')?.origin === url.origin ? url.origin : null
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new VerifyFailure('response_invalid')
  const bytes = new Uint8Array(65536)
  let used = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if (used + part.value.length > bytes.length) {
        void reader.cancel().catch(() => {})
        throw new VerifyFailure('response_invalid')
      }
      bytes.set(part.value, used)
      used += part.value.length
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used))) as unknown
  } catch {
    throw new VerifyFailure('response_invalid')
  } finally {
    reader.releaseLock()
  }
}

function requireCheck(condition: unknown, code: NonNullable<Summary['failure']>): asserts condition {
  if (!condition) throw new VerifyFailure(code)
}

function extractCommand(text: string): string | null {
  const quoted = /“([^”]+)”/u.exec(text)
  if (quoted?.[1]) return quoted[1]
  const addr = /\b(Confirm #\d+)\b/iu.exec(text)
  return addr?.[1] ?? null
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function own(row: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined
}

function hasActiveLink(body: unknown): boolean {
  const top = asObject(body)
  if (!top) return false
  for (const field of ['payment_link', 'payment_url', 'checkout_url', 'pay_url'] as const) {
    const raw = own(top, field)
    if (field === 'payment_link' && raw === true) return true
    if (typeof raw === 'string' && raw.trim().length > 0) return true
  }
  return false
}

function countNormalizedEvent(body: unknown, target: string): number | null {
  const top = asObject(body)
  const timeline = top ? own(top, 'timeline') : undefined
  if (!Array.isArray(timeline)) return null
  let count = 0
  for (const entry of timeline) {
    const row = asObject(entry)
    if (!row) continue
    for (const field of ['event', 'event_type', 'type', 'action', 'event_name', 'status'] as const) {
      const value = own(row, field)
      if (typeof value !== 'string' || value.length > 64 || !/^[\x20-\x7e]+$/u.test(value)) continue
      const trimmed = value.trim()
      if (!trimmed || trimmed.includes('://') || trimmed.startsWith('/') || /[@?#&=\\]/.test(trimmed)) continue
      const normalized = trimmed
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
        .replace(/[\s_\-.:/|]+/g, '_')
      if (normalized === target) {
        count++
        break
      }
    }
  }
  return count
}

export function sanitizeActionSnapshot(kind: ActionVerifyCase, awb: string, httpStatus: number | null, body: unknown): ActionSnapshot {
  const row = asObject(body)
  const awbMatches = row !== null && own(row, 'awb') === awb
  const timeline = row ? own(row, 'timeline') : undefined
  const timelineCount = Array.isArray(timeline) ? timeline.length : null
  if (kind === 'address') {
    const addr = row ? asObject(own(row, 'address')) : null
    const fourMatch = addr !== null &&
      own(addr, 'line1') === verifyAddressWire.line1 &&
      own(addr, 'landmark') === verifyAddressWire.landmark &&
      own(addr, 'city') === verifyAddressWire.city &&
      own(addr, 'pincode') === verifyAddressWire.pincode
    const status = awbMatches && body
      ? sandboxAddressEvidence.baseline(body, { awb, body: JSON.stringify(verifyAddressWire) }) : 'ineligible'
    return {
      awb_matches: awbMatches,
      http_status: httpStatus,
      state_category: status,
      timeline_count: timelineCount,
      matching_event_count: countNormalizedEvent(body, 'address_updated'),
      four_field_match: addr === null ? null : fourMatch,
    }
  }
  const deliveryKind = kind === 'opt-out' ? 'opt_out' : kind
  const state_category = awbMatches && body
    ? sandboxDeliveryEvidence.baseline!(deliveryKind, body, awb) : 'ineligible'
  if (kind === 'prepaid') {
    const mode = row && typeof own(row, 'payment_mode') === 'string'
      ? String(own(row, 'payment_mode')).trim().toLowerCase().replace(/[\s_-]+/g, '_') : null
    return {
      awb_matches: awbMatches,
      http_status: httpStatus,
      state_category,
      timeline_count: timelineCount,
      matching_event_count: countNormalizedEvent(body, 'payment_link_sent'),
      payment_mode_category: mode === 'cod' || mode === 'prepaid_pending' || mode === 'prepaid' ? mode : mode ? 'other' : null,
      payment_link_present: hasActiveLink(body),
    }
  }
  if (kind === 'rto') {
    return {
      awb_matches: awbMatches,
      http_status: httpStatus,
      state_category,
      timeline_count: timelineCount,
      matching_event_count: countNormalizedEvent(body, 'rto_confirmed'),
    }
  }
  const optedOut = row && typeof own(row, 'opted_out') === 'boolean' ? own(row, 'opted_out') as boolean : null
  return {
    awb_matches: awbMatches,
    http_status: httpStatus,
    state_category,
    timeline_count: timelineCount,
    matching_event_count: null,
    opted_out_value: optedOut,
  }
}

export type ActionVerifyCredentials = { primary?: string; secondary?: string; optOut?: string }

export function selectActionCredentials(
  kind: ActionVerifyCase,
  credentials: ActionVerifyCredentials,
  options: Pick<Options, 'isolation'>,
): { primary: string; secondary?: string } | null {
  const { primary, secondary, optOut } = credentials
  if (kind === 'opt-out') {
    if (!isValidApiKey(optOut)) return null
    if (optOut === primary || optOut === secondary) return null
    if (options.isolation && !isValidApiKey(secondary)) return null
    return { primary: optOut, ...(options.isolation ? { secondary } : {}) }
  }
  if (!isValidApiKey(primary) || (options.isolation && (!isValidApiKey(secondary) || secondary === primary))) return null
  return { primary, ...(options.isolation ? { secondary } : {}) }
}

export async function verifyActionEvaluator(
  kind: ActionVerifyCase,
  options: Options,
  credentials: ActionVerifyCredentials,
  dependencies: { provider?: ActionFixtureProvider; request?: typeof fetch },
): Promise<Summary> {
  const origin = targetOrigin(options.origin ?? 'http://127.0.0.1:3000', options.trustedOrigin)
  if (!origin) return { ok: false, failure: 'untrusted_origin' }
  if (!options.allowWrite) return { ok: false, failure: 'write_approval_required' }
  const { provider, request = fetch } = dependencies
  if (!provider) return { ok: false, failure: 'sandbox_contract_unavailable' }
  const selected = selectActionCredentials(kind, credentials, options)
  if (!selected) return { ok: false, failure: 'configuration_missing' }
  const { primary, secondary } = selected

  const reason = reasonByCase[kind]
  const deadline = performance.now() + 90_000
  const http: Partial<Record<'start' | 'proposal' | 'confirm' | 'repeat' | 'isolation_a' | 'isolation_b' | 'isolation_start', number>> = {}
  const action_snapshots: Partial<Record<ActionVerifyStage, ActionSnapshot>> = {}
  const summary: Summary = { ok: false, case: kind, http, action_snapshots }

  async function step<T>(maxMs: number, run: (budget: OperationOptions) => Promise<T>) {
    const started = performance.now()
    const ms = Math.floor(Math.min(maxMs, deadline - started))
    requireCheck(ms > 0, 'deadline_exceeded')
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new VerifyFailure('deadline_exceeded')) }, ms)
    })
    try {
      const result = await Promise.race([run({ signal: controller.signal, deadlineMs: Date.now() + ms }), timeout])
      requireCheck(!controller.signal.aborted && performance.now() - started <= ms, 'deadline_exceeded')
      return result
    } catch (error) {
      if (controller.signal.aborted) throw new VerifyFailure('deadline_exceeded')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  function post(stage: keyof typeof http, path: string, body: unknown, expected = 200) {
    return step(23_000, async ({ signal }) => {
      const response = await request(new URL(path, origin!), { method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      http[stage] = response.status
      if (signal?.aborted || response.redirected || response.status !== expected || expected !== 200)
        void response.body?.cancel().catch(() => {})
      requireCheck(!response.redirected && !signal?.aborted, 'http_failure')
      requireCheck(response.status !== 429, 'rate_limited')
      requireCheck(response.status === expected, expected === 404 ? 'isolation_failed' : 'http_failure')
      return expected === 200 ? readJson(response) : null
    })
  }

  async function start(stage: keyof typeof http, awb: string, key: string) {
    const parsed = startOutput.safeParse(await post(stage, endpoints, startInput.parse({ awb, tms_api_key: key })))
    requireCheck(parsed.success && /^[\w-]{43}$/.test(parsed.data.conversation_id), 'response_invalid')
    return parsed.data.conversation_id
  }

  async function turn(stage: keyof typeof http, id: string, text: string, expected = 200) {
    const raw = await post(stage, `${endpoints}/${id}/messages`, { text }, expected)
    if (expected !== 200) return []
    const parsed = turnOutput.safeParse(raw)
    requireCheck(parsed.success, 'response_invalid')
    return parsed.data.messages.map(message => message.text)
  }

  async function takeSnapshot(stage: ActionVerifyStage, key: string, awb: string) {
    const snap = await step(5000, budget => provider!.snapshot(kind, key, awb, budget))
    action_snapshots[stage] = snap
    requireCheck(snap.awb_matches, 'shipment_unverified')
    return snap
  }

  try {
    const awb = await step(10_000, budget => provider.create(primary, reason, budget))
    requireCheck(isValidShipmentAwb(awb), 'fixture_invalid')
    summary.fixture_created = true
    const lookup = await step(5000, budget => provider.lookup(primary, awb, budget))
    requireCheck(lookup.kind !== 'rate_limit', 'rate_limited')
    requireCheck(lookup.kind === 'found' && lookup.ndr.awb === awb && lookup.ndr.status.toLowerCase() === 'open', 'fixture_invalid')
    requireCheck(lookup.ndr.reasonCode === reason, 'wrong_failure_reason')

    const baseline = await takeSnapshot('baseline', primary, awb)
    summary.clean_baseline = baseline.state_category === 'eligible'
    requireCheck(summary.clean_baseline, 'baseline_not_empty')

    const id = await start('start', awb, primary)
    if (options.isolation && secondary) {
      const other = await step(10_000, budget => provider.create(secondary, reason, budget))
      requireCheck(isValidShipmentAwb(other) && other !== awb, 'fixture_invalid')
      const otherLookup = await step(5000, budget => provider.lookup(secondary, other, budget))
      requireCheck(otherLookup.kind === 'found' && otherLookup.ndr.awb === other &&
        otherLookup.ndr.reasonCode === reason && otherLookup.ndr.status.toLowerCase() === 'open', 'fixture_invalid')
      await post('isolation_a', endpoints, startInput.parse({ awb, tms_api_key: secondary }), 404)
      await post('isolation_b', endpoints, startInput.parse({ awb: other, tms_api_key: primary }), 404)
      summary.tenant_isolation_verified = await start('isolation_start', other, secondary) !== id
      requireCheck(summary.tenant_isolation_verified, 'isolation_failed')
    }

    if (kind === 'opt-out') {
      const stopped = await turn('confirm', id, 'Stop messaging me')
      summary.reply_verified = stopped.length === 0
      const after = await takeSnapshot('after_confirmation', primary, awb)
      requireCheck(summary.reply_verified, 'confirmation_unverified')
      requireCheck(after.opted_out_value === true && after.state_category === 'already_applied', 'booking_unverified')
      await turn('repeat', id, 'STOP', 404)
      summary.repeated_reply_verified = true
      const repeated = await takeSnapshot('after_repeat', primary, awb)
      requireCheck(repeated.opted_out_value === true && repeated.timeline_count === after.timeline_count, 'duplicate_booking')
      summary.ok = true
      return summary
    }

    const requestText = kind === 'address' ? addressInput : kind === 'prepaid' ? 'switch to prepaid' : 'refuse delivery'
    const proposalMessages = await turn('proposal', id, requestText)
    const command = extractCommand(proposalMessages.join('\n'))
    summary.proposal_verified = command !== null && (kind === 'address'
      ? proposalMessages.join('\n').includes('600010')
      : proposalMessages.join('\n').includes(deliveryPrompt('en', kind, Number(command.split('#')[1])).split(' “')[0]!))
    requireCheck(summary.proposal_verified, 'proposal_unverified')

    const beforeConfirm = await takeSnapshot('before_confirmation', primary, awb)
    summary.unchanged_before_confirmation = beforeConfirm.state_category === 'eligible' &&
      beforeConfirm.matching_event_count === baseline.matching_event_count
    requireCheck(summary.unchanged_before_confirmation, 'early_booking')

    const expectedReply = kind === 'address' ? addressCopy('en').confirmed : deliveryCopy('en')[kind === 'prepaid' ? 'prepaidDone' : 'rtoDone']
    const confirmation = await turn('confirm', id, command!)
    const joined = confirmation.join('')
    summary.reply_verified = joined.includes(expectedReply) && !/https?:\/\//i.test(joined)
    const after = await takeSnapshot('after_confirmation', primary, awb)
    requireCheck(summary.reply_verified, 'confirmation_unverified')

    const eventDelta = baseline.matching_event_count !== null && after.matching_event_count !== null
      ? after.matching_event_count - baseline.matching_event_count : null
    summary.booking_delta = eventDelta ?? undefined
    const stateOk = kind === 'address'
      ? after.four_field_match === true && after.state_category === 'already_applied'
      : kind === 'prepaid'
        ? after.payment_mode_category === 'prepaid_pending' && after.payment_link_present === true
        : after.state_category === 'already_applied'
    requireCheck(eventDelta === 1 && stateOk, 'booking_unverified')

    const repeat = await turn('repeat', id, command!)
    summary.repeated_reply_verified = repeat.join('').includes(expectedReply)
    const repeated = await takeSnapshot('after_repeat', primary, awb)
    const repeatDelta = baseline.matching_event_count !== null && repeated.matching_event_count !== null
      ? repeated.matching_event_count - baseline.matching_event_count : null
    summary.bookings_after_repeat = repeatDelta ?? undefined
    requireCheck(repeatDelta === 1, 'duplicate_booking')
    requireCheck(summary.repeated_reply_verified, 'confirmation_unverified')
    summary.ok = true
  } catch (error) {
    summary.failure = error instanceof VerifyFailure ? error.code : 'verification_unavailable'
  }
  return summary
}
