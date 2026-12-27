import { responseCopy } from '../server/conversation-copy.ts'
import { z } from 'zod'
import { proposal, startInput, startOutput, turnOutput } from '../shared/contracts.ts'
import { isValidApiKey, isValidShipmentAwb } from '../server/tms/request-values.ts'
import type { LookupResult } from '../server/tms/client.ts'
import type { OperationOptions } from '../server/tms/reliability.ts'
import { deliveryWindow } from '../server/window.ts'
import type { describeSandboxShipment } from '../server/tms/sandbox.ts'

const local = 'http://127.0.0.1:3000'
const endpoints = '/api/eval/conversations'
const reason = 'CUSTOMER_NOT_REACHABLE'

export type Options = { origin?: string; trustedOrigin?: string; allowWrite?: boolean; isolation?: boolean; synthetic?: boolean;
  case?: 'reattempt' | 'address' | 'prepaid' | 'rto' | 'opt-out' }
type Failure = 'invalid_arguments' | 'untrusted_origin' | 'write_approval_required' | 'configuration_missing' |
  'sandbox_contract_unavailable' | 'fixture_invalid' | 'wrong_failure_reason' | 'baseline_not_empty' |
  'shipment_unverified' | 'http_failure' | 'rate_limited' | 'response_invalid' | 'proposal_unverified' |
  'early_booking' | 'confirmation_unverified' | 'booking_unverified' | 'duplicate_booking' | 'isolation_failed' |
  'deadline_exceeded' | 'verification_unavailable' | 'synthetic_database_unavailable'
type StatusStep = 'start' | 'proposal' | 'confirm' | 'repeat' | 'isolation_a' | 'isolation_b' | 'isolation_start'
export type Summary = { ok: boolean; case?: Options['case']; failure?: Failure; http?: Partial<Record<StatusStep, number>>;
  fixture_created?: boolean; unreachable_verified?: boolean; clean_baseline?: boolean; proposal_verified?: boolean;
  unchanged_before_confirmation?: boolean; reply_verified?: boolean; repeated_reply_verified?: boolean;
  booking_measure?: 'shipment_schedule_event_count';
  shipment_snapshots?: Partial<Record<BookingStage, ReturnType<typeof describeSandboxShipment>>>;
  action_snapshots?: Partial<Record<'baseline' | 'before_confirmation' | 'after_confirmation' | 'after_repeat', object>>;
  booking_delta?: number; bookings_after_repeat?: number; tenant_isolation_verified?: boolean }

type Appointment = { date: string; slot: 'morning' }
type BookingStage = 'baseline' | 'before_confirmation' | 'after_confirmation' | 'after_repeat'
const bookingSchema = proposal.extend({ id: z.string().min(1).max(512) })
const bookingListSchema = z.array(bookingSchema).max(5000)
export type Booking = z.infer<typeof bookingSchema>
type CredentialPair = { primary?: string; secondary?: string }
// Only trusted, versioned provider integration code may furnish this capability. Creation must return a newly minted fixture.
export interface FixtureProvider {
  create(credential: string, budget: OperationOptions): Promise<string>
  lookup(credential: string, awb: string, budget: OperationOptions): Promise<LookupResult>
  bookings(credential: string, awb: string, budget: OperationOptions): Promise<Booking[] | null>
}

export interface ScheduleFixtureProvider extends Pick<FixtureProvider, 'create' | 'lookup'> {
  scheduleSnapshot(credential: string, awb: string, budget: OperationOptions, appointment?: Appointment):
    Promise<{ count: number | null; diagnostics: ReturnType<typeof describeSandboxShipment> }>
}

type Dependencies = { provider?: FixtureProvider | ScheduleFixtureProvider; request?: typeof fetch; now?: () => Date }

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

export function parseOptions(args: string[]): Options | null {
  const options: Options = {}
  for (const arg of args) {
    if (arg === '--allow-write' && options.allowWrite === undefined) options.allowWrite = true
    else if (arg === '--check-isolation' && options.isolation === undefined) options.isolation = true
    else if (arg === '--synthetic' && options.synthetic === undefined) options.synthetic = true
    else if (arg.startsWith('--origin=') && options.origin === undefined) options.origin = arg.slice('--origin='.length)
    else if (arg.startsWith('--trusted-origin=') && options.trustedOrigin === undefined)
      options.trustedOrigin = arg.slice('--trusted-origin='.length)
    else if (arg.startsWith('--case=') && options.case === undefined) {
      const value = arg.slice('--case='.length)
      if (!['reattempt', 'address', 'prepaid', 'rto', 'opt-out'].includes(value)) return null
      options.case = value as Options['case']
    } else return null
  }
  if (options.synthetic && (options.origin !== undefined || options.trustedOrigin !== undefined)) return null
  return options
}

export class VerifyFailure extends Error {
  readonly code: Failure

  constructor(code: Failure) {
    super(code)
    this.code = code
  }
}

function requireCheck(condition: unknown, code: Failure): asserts condition {
  if (!condition) throw new VerifyFailure(code)
}

async function readReply(response: Response): Promise<unknown> {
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

export async function verifyEvaluator(options: Options, credentials: CredentialPair, dependencies: Dependencies = {}): Promise<Summary> {
  const origin = targetOrigin(options.origin ?? local, options.trustedOrigin)
  if (!origin) return { ok: false, failure: 'untrusted_origin' }
  if (!options.allowWrite) return { ok: false, failure: 'write_approval_required' }
  const { provider, request = fetch, now = () => new Date() } = dependencies
  if (!provider) return { ok: false, failure: 'sandbox_contract_unavailable' }
  const { primary, secondary } = credentials
  if (!isValidApiKey(primary) || (options.isolation && (!isValidApiKey(secondary) || secondary === primary)))
    return { ok: false, failure: 'configuration_missing' }

  const deadline = performance.now() + 110_000
  const summary: Summary = { ok: false }
  const http: Partial<Record<StatusStep, number>> = {}
  summary.http = http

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

  function post(stage: StatusStep, path: string, body: unknown, expected = 200) {
    return step(23_000, async ({ signal }) => {
      const response = await request(new URL(path, origin!), { method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      http[stage] = response.status
      if (signal?.aborted || response.redirected || response.status !== expected || expected !== 200)
        void response.body?.cancel().catch(() => {})
      requireCheck(!response.redirected && !signal?.aborted, 'http_failure')
      requireCheck(response.status !== 429, 'rate_limited')
      requireCheck(response.status === expected, expected === 404 ? 'isolation_failed' : 'http_failure')
      return expected === 200 ? readReply(response) : null
    })
  }

  function startBody(awb: string, key: string) { return startInput.parse({ awb, tms_api_key: key }) }

  async function start(stage: StatusStep, awb: string, key: string) {
    const parsed = startOutput.safeParse(await post(stage, endpoints, startBody(awb, key)))
    requireCheck(parsed.success && /^[\w-]{43}$/.test(parsed.data.conversation_id), 'response_invalid')
    return parsed.data.conversation_id
  }

  async function turn(stage: StatusStep, id: string, text: string) {
    const parsed = turnOutput.safeParse(await post(stage, `${endpoints}/${id}/messages`, { text }))
    requireCheck(parsed.success, 'response_invalid')
    return parsed.data.messages.map(message => message.text)
  }

  async function create(key: string) {
    const awb = await step(10_000, budget => provider!.create(key, budget))
    requireCheck(isValidShipmentAwb(awb), 'fixture_invalid')
    return awb
  }

  async function verifyNdr(key: string, awb: string) {
    const lookup = await step(5000, budget => provider!.lookup(key, awb, budget))
    requireCheck(lookup.kind !== 'rate_limit', 'rate_limited')
    requireCheck(lookup.kind === 'found' && lookup.ndr.awb === awb && lookup.ndr.status.toLowerCase() === 'open', 'fixture_invalid')
    requireCheck(lookup.ndr.reasonCode === reason, 'wrong_failure_reason')
  }

  async function bookingSnapshot(stage: BookingStage, key: string, awb: string, appointment?: Appointment) {
    const fixtureProvider = provider!
    if ('scheduleSnapshot' in fixtureProvider) {
      summary.booking_measure = 'shipment_schedule_event_count'
      const { count, diagnostics } = await step(5000, budget => fixtureProvider.scheduleSnapshot(key, awb, budget, appointment))
      const snapshots = summary.shipment_snapshots ??= {}
      snapshots[stage] = diagnostics
      requireCheck(count !== null && Number.isSafeInteger(count) && count >= 0, 'shipment_unverified')
      return { count }
    }
    const parsed = bookingListSchema.safeParse(await step(5000, budget => fixtureProvider.bookings(key, awb, budget)))
    requireCheck(parsed.success && new Set(parsed.data.map(booking => booking.id)).size === parsed.data.length, 'shipment_unverified')
    return { count: parsed.data.length, booking: parsed.data[0] }
  }

  try {
    const awb = await create(primary)
    summary.fixture_created = true
    await verifyNdr(primary, awb)
    summary.unreachable_verified = true
    const baseline = await bookingSnapshot('baseline', primary, awb)
    summary.clean_baseline = baseline.count === 0
    requireCheck(summary.clean_baseline, 'baseline_not_empty')

    const id = await start('start', awb, primary)
    if (options.isolation && secondary) {
      const other = await create(secondary)
      requireCheck(other !== awb, 'fixture_invalid')
      await verifyNdr(secondary, other)
      await post('isolation_a', endpoints, startBody(awb, secondary), 404)
      await post('isolation_b', endpoints, startBody(other, primary), 404)
      summary.tenant_isolation_verified = await start('isolation_start', other, secondary) !== id
      requireCheck(summary.tenant_isolation_verified, 'isolation_failed')
    }

    const date = deliveryWindow(now()).find(day => day.eligible)?.date
    requireCheck(date, 'proposal_unverified')
    const appointment: Appointment = { date, slot: 'morning' }
    const proposal = await turn('proposal', id, `${appointment.date} ${appointment.slot}`)
    summary.proposal_verified = proposal.includes(responseCopy('en').prompt(appointment.date, appointment.slot))
    requireCheck(summary.proposal_verified, 'proposal_unverified')
    summary.unchanged_before_confirmation = (await bookingSnapshot('before_confirmation', primary, awb, appointment)).count === baseline.count
    requireCheck(summary.unchanged_before_confirmation, 'early_booking')
    requireCheck(deliveryWindow(now()).some(day => day.date === appointment.date && day.eligible), 'proposal_unverified')

    const words = `confirm ${appointment.date} ${appointment.slot}`
    const accepted = `Your delivery is booked for ${appointment.date} in the ${appointment.slot} (IST).`
    const confirmation = await turn('confirm', id, words)
    summary.reply_verified = confirmation.includes(accepted)
    const after = await bookingSnapshot('after_confirmation', primary, awb, appointment)
    summary.booking_delta = after.count - baseline.count
    requireCheck(summary.reply_verified, 'confirmation_unverified')
    const booked = after.booking
    requireCheck(summary.booking_delta === 1 && (!booked || (booked.date === appointment.date && booked.slot === appointment.slot)),
      'booking_unverified')

    summary.repeated_reply_verified = (await turn('repeat', id, words)).includes(accepted)
    const repeated = await bookingSnapshot('after_repeat', primary, awb, appointment)
    summary.bookings_after_repeat = repeated.count - baseline.count
    requireCheck(summary.bookings_after_repeat === 1 && (!booked || (repeated.booking?.id === booked.id &&
      repeated.booking.date === booked.date && repeated.booking.slot === booked.slot)), 'duplicate_booking')
    requireCheck(summary.repeated_reply_verified, 'confirmation_unverified')
    summary.ok = true
  } catch (error) {
    summary.failure = error instanceof VerifyFailure ? error.code : 'verification_unavailable'
  }
  return summary
}
