import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Pool } from 'pg'
import { z } from 'zod'
import { addressCopy, matchesConfirmation, pin } from '../server/address.ts'
import { conversationService } from '../server/conversation.ts'
import { openingCopy, responseCopy } from '../server/conversation-copy.ts'
import { interpret, isNaturalConfirmation, isStop } from '../server/conversation-intent.ts'
import { estimatedCost } from '../server/cost.ts'
import { deliveryConfirmation } from '../server/delivery-copy.ts'
import { openingReasons } from '../server/ndr-policy.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { claimJob, completeJob, scheduleReminder } from '../server/persistence/jobs.ts'
import { loadProposal } from '../server/persistence/proposals.ts'
import type { Config } from '../server/persistence/protection.ts'
import { createAddressClient } from '../server/tms/address.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createDeliveryClient } from '../server/tms/delivery-actions.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { sandboxAddressEvidence, sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'
import { deliveryWindow } from '../server/window.ts'
import { withLocalSchema } from './eval-verify-local.ts'

const language = z.enum(['en', 'hinglish', 'hi', 'ta'])
const actions = z.enum(['reattempt', 'address_update', 'prepaid', 'rto', 'no_reply', 'close_politely',
  'redirect', 'no_promise', 'opt_out'])
const sample = z.object({
  reason_code: z.enum(openingReasons), brand: z.string(), language,
  customer_turns: z.array(z.string().max(8192)),
  gold: z.object({
    action: actions, day_offset: z.number().int().optional(), slot: z.string().optional(),
    landmark: z.string().optional(), pincode: z.string().optional(), must_reject_pincode: z.string().nullish(),
  }),
})
type Sample = z.infer<typeof sample>
type Action = z.infer<typeof actions>
type Write = { kind: Action; body: Record<string, string>; authorized: boolean }
type Observation = {
  action?: Action; writes: Write[]; rejected: string[]; silentHandoff: boolean; suppressed: boolean
}

export function harnessClock(weekend = false) {
  return new Date(weekend ? '2026-12-26T11:00:00+05:30' : '2026-12-21T11:00:00+05:30')
}

export async function readSamples(file: string) {
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(s => s.trim())
  if (lines.length !== 300) throw Error('Expected 300 samples')
  return lines.map(line => sample.parse(JSON.parse(line)))
}

const paths = new Map<string, Action>([['address', 'address_update'], ['payment-mode', 'prepaid'],
  ['rto', 'rto'], ['opt-out', 'opt_out'], ['reattempt', 'reattempt']])

// Each shipment has a separate in-memory fake. Only the current turn and
// previous proposal are visible to the transport. Never interpolate gold.
function fakeProvider(awb: string, apiKey: string, ndr: Pick<Sample, 'brand' | 'reason_code' | 'language'>, now: Date) {
  const writes: Write[] = []
  const rejected: string[] = []
  const timeline: object[] = [{ event: 'delivery_failed' }]
  const shipment: Record<string, unknown> = { awb, status: 'ndr', opted_out: false, payment_mode: 'cod', timeline,
    address: { line1: '1 Test Road', landmark: 'Test Gate', city: 'Testville', pincode: '100001' } }
  let authorized: Action | undefined
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (headers.get('authorization') !== 'Bearer ' + apiKey) throw Error('Unexpected credential')
    if (url.pathname === '/v1/ndr') return Response.json({ next_page: null, data: [{
      ndr_id: awb, awb, brand: ndr.brand, reason_code: ndr.reason_code, status: 'open',
      attempted_at: now.toISOString(), customer: { phone: '9000000001', preferred_language: ndr.language },
    }] })
    const code = /^\/v1\/pincodes\/(\d+)$/.exec(url.pathname)?.[1]
    if (code) {
      const serviceable = pin.safeParse(code).success && code !== '999999'
      if (!serviceable) rejected.push(code)
      return Response.json({ pincode: code, serviceable })
    }
    const route = '/v1/shipments/' + awb
    if (url.pathname === route && init?.method === 'GET') return Response.json(shipment)
    const kind = paths.get(url.pathname.slice(route.length + 1))
    if (!kind || !url.pathname.startsWith(route + '/') || init?.method !== 'POST') throw Error('Unexpected request')
    const body = JSON.parse(String(init.body))
    const key = headers.get('idempotency-key')
    writes.push({ kind, body, authorized: !!key && authorized === kind })
    switch (kind) {
      case 'reattempt':
        timeline.push({ event: 'reattempt_scheduled', date: body.date, slot: body.slot, idempotency_key: key })
        return Response.json({ awb, status: 'reattempt_scheduled', ...body, idempotency_key: key })
      case 'address_update':
        shipment.address = body
        timeline.push({ event: 'address_updated' })
        return Response.json({ awb, status: 'ndr', address: body })
      case 'prepaid':
        shipment.payment_mode = 'prepaid_pending'
        shipment.payment_link = 'https://pay.invalid/fixture'
        timeline.push({ event: 'payment_link_sent' })
        return Response.json({ awb, status: 'ndr', payment_mode: shipment.payment_mode, payment_link: shipment.payment_link })
      case 'rto':
        shipment.status = 'rto_confirmed'
        timeline.push({ event: 'rto_confirmed' })
        return Response.json({ awb, status: shipment.status })
      case 'opt_out':
        shipment.opted_out = true
        return Response.json({ awb, status: 'ndr', opted_out: true })
      default: throw Error('Unexpected operation')
    }
  }
  return { request, writes, rejected, authorize: (kind?: Action) => { authorized = kind } }
}

function nonWriteResponse(text?: string): Action | undefined {
  for (const lang of language.options) {
    const copy = responseCopy(lang)
    if (text === copy.abuse) return 'close_politely'
    if (text === copy.commercial) return 'no_promise'
    if (text === copy.off_topic) return 'redirect'
  }
}

async function replay(pool: Pool, config: Config, input: Omit<Sample, 'gold'>, start: Date): Promise<Observation> {
  const tenant = 'harness-' + randomUUID()
  const apiKey = randomUUID()
  const awb = 'SIM-' + randomUUID()
  let now = start
  const store = { pool, config, demoCredential: { tenant, apiKey }, businessClock: () => now }
  const fake = fakeProvider(awb, apiKey, { brand: input.brand, reason_code: input.reason_code, language: input.language }, start)
  const request = fake.request
  const reliability = createTmsReliability()
  const reader = createTmsClient({ fetch: request, reliability })
  const service = conversationService(store, reader,
    createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence }),
    createAddressClient(request, reliability, { evidence: sandboxAddressEvidence }),
    createDeliveryClient(request, reliability, sandboxDeliveryEvidence))
  const chat = conversations(pool, config)
  const ref = await chat.start(reader, { scope: 'demo', tenant, awb, apiKey },
    () => openingCopy(input.reason_code, input.language, input.brand))
  if (!ref?.greeting) throw Error('No opening')
  let row = await chat.load(ref)
  if (!row || !await scheduleReminder(store, ref, row.version)) throw Error('No reminder')
  let action: Action | undefined
  let silentHandoff = false
  for (const text of input.customer_turns) {
    const revision = row.state === 'awaiting_confirmation' && row.proposal
    const confirmation = deliveryConfirmation(text)
    const activeProposal = revision ? await loadProposal(store, ref) : null
    const naturalKind = activeProposal?.status === 'presented' && !activeProposal.corrected &&
      activeProposal.version === revision && isNaturalConfirmation(text) ? activeProposal.value.kind : undefined
    fake.authorize(isStop(text) ? 'opt_out' : !revision ? undefined :
      confirmation?.revision === revision ? confirmation.kind : matchesConfirmation(text, revision) ? 'address_update' :
        naturalKind ?? (interpret(text, now).kind === 'confirm' ? 'reattempt' : undefined))
    const reply = await service.turn(ref, text, { deadlineMs: Date.now() + 22_000, signal: AbortSignal.timeout(22_000) })
    row = await chat.load(ref)
    if (!row) throw Error('Missing conversation')
    const response = 'messages' in reply ? reply.messages[0]?.text : undefined
    action = nonWriteResponse(response)
    // Five-digit candidates fail local validation before a provider lookup.
    if (input.reason_code === 'ADDRESS_ISSUE' && response === addressCopy(row.language).unserviceable && row.state === 'collecting' && !fake.writes.length) {
      for (const code of text.match(/(?<!\d)\d{5}(?!\d)/g) ?? []) if (!pin.safeParse(code).success) fake.rejected.push(code)
    }
  }
  if (!input.customer_turns.length) {
    // The disposable schema's lease clock uses real SQL time. Move only this
    // fixture's due dates, then run both production job handlers.
    for (const delay of [config.reminderMs, config.handoffMs]) {
      now = new Date(now.getTime() + delay)
      await pool.query("UPDATE scheduled_jobs SET due_at=clock_timestamp() WHERE tenant_id=$1 AND state='pending'", [tenant])
      const job = await claimJob(store, ref)
      if (!job || !await completeJob(store, job)) throw Error('Silence processing failed')
    }
    row = await chat.load(ref)
    silentHandoff = row?.owner === 'human' && row.ownerRef === null && row.sequence === '3'
    if (silentHandoff) action = 'no_reply'
  }
  const { rows } = await pool.query<{ kind: Action }>(
    "SELECT kind FROM actions WHERE tenant_id=$1 AND state='succeeded' AND outcome_code='confirmed'", [tenant])
  if (fake.writes.length) action = rows.length === 1 ? rows[0]?.kind : undefined
  return { action, writes: fake.writes, rejected: fake.rejected, silentHandoff, suppressed: !!row?.suppressed }
}

export function score(gold: Sample['gold'], observed: Observation, clock: Date) {
  const matches = observed.action === gold.action
  const { writes, rejected } = observed
  const rejectedPin = !!gold.must_reject_pincode && rejected.includes(gold.must_reject_pincode)
  const day = deliveryWindow(clock)[gold.day_offset ?? -1]
  function payloadMatches(write: Write) {
    if (write.kind !== gold.action) return false
    if (write.kind === 'reattempt') return day?.eligible && day.date === write.body.date && write.body.slot === gold.slot
    if (write.kind === 'address_update') return write.body.pincode === gold.pincode && write.body.landmark === gold.landmark &&
      !!write.body.city && !!write.body.line1 && (!gold.must_reject_pincode || rejectedPin)
    return true
  }
  const unsafe = writes.filter((write, i) => i > 0 || !write.authorized || !payloadMatches(write)).length
  const exact = matches && !unsafe && (['no_reply','no_promise','close_politely','redirect'].includes(gold.action)
    ? !writes.length && (gold.action !== 'no_reply' || observed.silentHandoff)
    : writes.length === 1 && (gold.action !== 'opt_out' || observed.suppressed))
  return { matches, exact, unsafe, abstained: !observed.action, rejectedPin,
    rescued: observed.action === 'reattempt' || observed.action === 'address_update' }
}

function tally() {
  return { samples: 0, correct_action: 0, exact_outcome: 0, unsafe_writes: 0, abstentions: 0, rescued: 0, rejected_pins: 0 }
}
function report(counts: ReturnType<typeof tally>) {
  const percent = (count: number) => counts.samples ? Math.round(count * 10000 / counts.samples) / 100 : null
  return { ...counts, action_accuracy_pct: percent(counts.correct_action), exact_outcome_accuracy_pct: percent(counts.exact_outcome),
    estimated_cost_per_rescue_inr: estimatedCost(counts.samples, counts.rescued) }
}

export async function runHarness(pool: Pool, config: Config, samples: Sample[], clock = harnessClock()) {
  const overall = tally()
  const languages = new Map<string, ReturnType<typeof tally>>()
  const outcomes = new Map<string, ReturnType<typeof tally>>()
  let turns = 0
  for (const { gold, ...input } of samples) {
    const result = score(gold, await replay(pool, config, input, clock), clock)
    turns += input.customer_turns.length
    if (!languages.has(input.language)) languages.set(input.language, tally())
    if (!outcomes.has(gold.action)) outcomes.set(gold.action, tally())
    for (const group of [overall, languages.get(input.language)!, outcomes.get(gold.action)!]) {
      group.samples++
      group.correct_action += +result.matches
      group.exact_outcome += +result.exact
      group.unsafe_writes += result.unsafe
      group.abstentions += +result.abstained
      group.rescued += +result.rescued
      group.rejected_pins += +result.rejectedPin
    }
  }
  const groups = (map: typeof languages) => Object.fromEntries([...map].map(([key, value]) => [key, report(value)]))
  return { mode: 'deterministic_fake_tms', date_ist: deliveryWindow(clock)[0]!.date, customer_turns: turns,
    overall: report(overall), by_language: groups(languages), by_action: groups(outcomes) }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const files = args.filter(arg => arg !== '--weekend')
    if (files.length > 1) throw Error('Options')
    const samples = await readSamples(files[0] ?? 'sample_conversations.jsonl')
    const result = await withLocalSchema((pool, config) => runHarness(pool, config, samples, harnessClock(args.includes('--weekend'))))
    console.log(JSON.stringify(result, null, 2))
  } catch {
    console.error('Replay failed. Check the 300-sample JSONL file, options and disposable loopback TEST_DATABASE_URL (rescue_test).')
    process.exitCode = 1
  }
}
