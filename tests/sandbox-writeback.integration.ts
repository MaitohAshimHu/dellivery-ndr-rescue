import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { createEvaluatorRuntime } from '../server/eval.ts'
import { deliveryWorkerPass } from '../server/delivery-dispatch.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { inspectUncertainOptOuts } from '../scripts/tms-optout-inspect.ts'
import type { Config } from '../server/persistence/protection.ts'
import { locked } from '../server/persistence/records.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

type Mode = 'ok' | 'lost' | 'mismatch' | 'rate_limit' | 'server_500' | 'timeout' | 'bad_baseline' |
  'nested_bad_baseline' | 'baseline_401' | 'baseline_403' | 'baseline_500' | 'baseline_429' | 'baseline_429_short' |
  'baseline_missing_opted_out' | 'baseline_conflicting_optout' |
  'already_suppressed' | 'already_prepaid' | 'conflict_event' | 'missing_event'
type Fixture = {
  awb: string
  key: string
  reason: string
  language: string
  phone?: string | null
  mode: Mode
  address: Record<string, string>
  paymentMode: string
  paymentLink: string | null
  status: string
  optedOut: boolean
  timeline: Record<string, unknown>[]
}
type RecordedPost = { awb: string; endpoint: string; body: string; key: string; idempotencyKey: string | null }

const endpoint = '/api/eval/conversations'
const secretSentinel = 'SYNTHETIC-SECRET-PAYMENT-URL-98765'
const domesticPhone = '9000000001'
const targetAddress = { line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010' }
const addressRequest = 'line1: 12 Synthetic Lane; landmark: Test Gate; city: Chennai; pincode: 600010'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

// End-to-end integration tests exercising the ACTUAL default runtime adapters
// (sandboxAddressEvidence, sandboxDeliveryEvidence, sandboxEvidence) through both
// exact evaluator HTTP routes against isolated PostgreSQL.
export async function sandboxWritebackChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  const store = { pool, config, businessClock: () => new Date('2026-12-25T10:00:00+05:30') }
  const sessions = conversations(pool, config)
  const fixtures: Fixture[] = []
  const posts: RecordedPost[] = []
  let pinReads = 0
  const pinResponses: Response[] = []
  let onShipmentGet: (fixture: Fixture) => Promise<void> = async () => {}

  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    const apiKey = headers.get('authorization')?.slice(7) ?? ''
    const pinMatch = /^\/v1\/pincodes\/(\d{6})$/.exec(url.pathname)
    if (init?.method === 'GET' && pinMatch) {
      pinReads++
      const response = pinResponses.shift()
      if (response) return response
      return Response.json({ pincode: pinMatch[1], serviceable: pinMatch[1] === '600010', extra: secretSentinel })
    }
    const [, , , awb, sub] = url.pathname.split('/')
    const lookupAwb = url.pathname === '/v1/ndr' ? url.searchParams.get('awb') : awb
    const fixture = fixtures.find(item => item.key === apiKey && item.awb === lookupAwb)
    if (url.pathname === '/v1/ndr') {
      return Response.json({ data: fixture ? [{
        awb: fixture.awb, ndr_id: 'swb-' + fixture.awb, reason_code: fixture.reason,
        brand: 'synthetic', status: 'open', attempted_at: '2026-12-25T00:00:00Z',
        customer: { preferred_language: fixture.language,
          ...(fixture.phone === 'OMIT' ? {} : { phone: fixture.phone === undefined ? '+919111111111' : fixture.phone }),
          name: secretSentinel },
      }] : [], next_page: null })
    }
    if (!fixture || !url.pathname.startsWith('/v1/shipments/')) return new Response(null, { status: 404 })
    if (init?.method === 'GET') {
      await onShipmentGet(fixture)
      if (fixture.mode === 'bad_baseline') return Response.json({ awb: 'OTHER-AWB', status: 'ndr', opted_out: false, timeline: [] })
      if (fixture.mode === 'nested_bad_baseline') return Response.json({
        awb: fixture.awb, status: 'ndr', opted_out: false, data: { awb: 'OTHER-AWB' }, timeline: [],
      })
      if (fixture.mode === 'baseline_401') return new Response('', { status: 401 })
      if (fixture.mode === 'baseline_403') return new Response('', { status: 403 })
      if (fixture.mode === 'baseline_500') return new Response('', { status: 500 })
      if (fixture.mode === 'baseline_429') return new Response('', { status: 429, headers: { 'Retry-After': '10' } })
      if (fixture.mode === 'baseline_429_short') return new Response('', { status: 429, headers: { 'Retry-After': '1' } })
      if (fixture.mode === 'baseline_missing_opted_out') return Response.json({
        awb: fixture.awb, status: 'ndr', timeline: [],
      })
      if (fixture.mode === 'baseline_conflicting_optout') return Response.json({
        awb: fixture.awb, status: 'ndr', opted_out: true, suppressed: false, timeline: [],
      })
      if (fixture.mode === 'timeout') {
        await new Promise<void>(resolve => init.signal?.addEventListener('abort', () => resolve(), { once: true }))
        throw Error('Synthetic timeout')
      }
      return Response.json({
        awb: fixture.mode === 'mismatch' && posts.some(p => p.awb === fixture.awb) ? 'OTHER-AWB' : fixture.awb,
        status: fixture.status,
        address: fixture.address,
        payment_mode: fixture.paymentMode,
        ...(fixture.paymentLink ? { payment_link: fixture.paymentLink } : {}),
        opted_out: fixture.optedOut,
        timeline: fixture.timeline,
      })
    }
    assert(sub && init?.method === 'POST')
    posts.push({ awb: fixture.awb, endpoint: sub, body: String(init.body), key: apiKey,
      idempotencyKey: headers.get('idempotency-key') })
    if (fixture.mode === 'rate_limit') return new Response('', { status: 429, headers: { 'Retry-After': '10' } })
    if (fixture.mode === 'server_500') return new Response('', { status: 500 })
    if (sub === 'address') {
      fixture.address = JSON.parse(String(init.body)) as Record<string, string>
      if (fixture.mode !== 'missing_event') fixture.timeline.push({ event: 'address_updated' })
      if (fixture.mode === 'conflict_event') fixture.timeline.push({ event: 'rto_cancelled' })
      if (fixture.mode === 'lost') throw Error(secretSentinel)
      return Response.json({ awb: fixture.awb, status: 'ndr', address: fixture.address })
    }
    if (sub === 'payment-mode') {
      fixture.paymentMode = 'prepaid_pending'
      fixture.paymentLink = 'https://pay.invalid/' + secretSentinel
      if (fixture.mode !== 'missing_event') fixture.timeline.push({ event: 'payment_link_sent' })
      if (fixture.mode === 'conflict_event') fixture.timeline.push({ event: 'payment_failed' })
      if (fixture.mode === 'lost') throw Error(secretSentinel)
      return Response.json({ awb: fixture.awb, status: 'ndr', payment_mode: 'prepaid_pending', payment_link: fixture.paymentLink })
    }
    if (sub === 'rto') {
      fixture.status = 'rto_confirmed'
      if (fixture.mode !== 'missing_event') fixture.timeline.push({ event: 'rto_confirmed' })
      if (fixture.mode === 'conflict_event') fixture.timeline.push({ event: 'rto_cancelled' })
      if (fixture.mode === 'lost') throw Error(secretSentinel)
      return Response.json({ awb: fixture.awb, status: 'RTO Confirmed' })
    }
    if (sub === 'opt-out') {
      fixture.optedOut = true
      fixture.timeline.push({ event: 'provider_unknown_optout_event' })
      if (fixture.mode === 'conflict_event') fixture.timeline.push({ event: 'opt_out_failed' })
      if (fixture.mode === 'lost') throw Error(secretSentinel)
      return Response.json({ awb: fixture.awb, status: 'ndr', opted_out: true })
    }
    if (sub === 'reattempt') {
      fixture.timeline.push({ event: 'reattempt_scheduled' })
      return Response.json({ awb: fixture.awb, status: 'ok' })
    }
    throw Error('Unexpected endpoint: ' + sub)
  }

  const limiter = postgresLimiter(pool, config)
  const reliability = createTmsReliability({ limiter })
  const { service, delivery: deliveryClient } = createEvaluatorRuntime(store, request, reliability)
  const app = createApp(undefined, { enabled: true, service })
  const appFor = (db: Pool, transport = reliability) => createApp(undefined, {
    enabled: true, service: createEvaluatorRuntime({ ...store, pool: db }, request, transport).service,
  })

  function setup(label: string, reason: string, props: Partial<Fixture> = {}) {
    const fixture: Fixture = {
      awb: 'swb-' + label,
      key: 'swb-key-' + label,
      reason,
      language: 'en',
      mode: 'ok',
      address: { line1: 'Old Synthetic Road', city: 'Chennai', pincode: '600010' },
      paymentMode: 'cod',
      paymentLink: null,
      status: 'ndr',
      optedOut: false,
      timeline: reason === 'CUSTOMER_REFUSED' ? [{ event: 'delivery_failed' }] : [],
      ...props,
    }
    fixtures.push(fixture)
    return fixture
  }
  async function postJson(url: string, body: unknown, server = app) {
    const res = await server.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) })
    const raw = await res.text()
    assert.doesNotMatch(raw, /SYNTHETIC-SECRET|swb-key-|https:\/\/pay\.invalid/u)
    assert.equal(raw.includes(domesticPhone), false)
    return { status: res.status, body: JSON.parse(raw) as unknown }
  }
  async function start(fixture: Fixture, server = app) {
    const res = await postJson(endpoint, { awb: fixture.awb, tms_api_key: fixture.key }, server)
    assert.equal(res.status, 200)
    const parsed = startOutput.parse(res.body)
    const ref = await sessions.resume(parsed.conversation_id)
    assert(ref)
    return { token: parsed.conversation_id, ref }
  }
  async function turn(token: string, text: string, server = app, expected = 200) {
    const res = await postJson(`${endpoint}/${token}/messages`, { text }, server)
    assert.equal(res.status, expected)
    return res.status === 200 ? turnOutput.parse(res.body).messages.map(m => m.text).join('\n') : ''
  }
  const command = (prompt: string) => {
    const quoted = /“([^”]+)”/u.exec(prompt)
    if (quoted?.[1]) return quoted[1]
    const addr = /\b((?:Confirm|Pakka|पुष्टि|உறுதி) #\d+)\b/iu.exec(prompt)
    assert(addr?.[1], 'expected confirmation command')
    return addr[1]
  }
  const actionsFor = async (fixture: Fixture) => (await pool.query(
    `SELECT action_id,kind,state,outcome_code,evidence_source,attempt_count,idempotency_key,address_receipt,delivery_receipt
     FROM actions WHERE ndr_id=$1 ORDER BY created_at`, ['swb-' + fixture.awb])).rows
  const postsFor = (fixture: Fixture) => posts.filter(item => item.awb === fixture.awb)

  stage('address_confirmation_pin_retry')
  const retryFixture = setup('addr-pin-retry', 'ADDRESS_ISSUE', { phone: domesticPhone })
  const retryChat = await start(retryFixture)
  const retryCommand = command(await turn(retryChat.token, addressRequest))
  assert.equal(postsFor(retryFixture).length, 0)
  assert.equal((await actionsFor(retryFixture)).length, 0)
  const reservations = async () => (await pool.query(
    "SELECT cardinality(attempt_times) AS count FROM tms_rate_limits WHERE quota_ref=decode($1,'hex')",
    [limiter.fingerprint(retryFixture.key)])).rows[0].count
  const initialReservations = await reservations()
  const initialReads = pinReads
  pinResponses.push(new Response(null, { status: 503 }))
  assert.equal(await turn(retryChat.token, retryCommand), 'Address updated.')
  assert.equal(await turn(retryChat.token, retryCommand, appFor(second)), 'Address updated.')
  assert.equal(pinReads - initialReads, 2)
  // Two PIN GETs, shipment baseline, a single POST and an independent read-back.
  assert.equal(await reservations() - initialReservations, 5)
  assert.equal(postsFor(retryFixture).length, 1)
  const retried = await actionsFor(retryFixture)
  assert.equal(retried.length, 1)
  assert.equal(retried[0].attempt_count, 1)
  assert.equal(retried[0].state, 'succeeded')

  stage('address_confirmation_pin_conflict')
  for (const [label, patch] of [
    ['status-not-underscore', { status: 'not_serviceable' }],
    ['outcome-not-underscore', { outcome: 'not_serviceable' }],
    ['status-camel', { status: 'notServiceable' }],
    ['outcome-dot', { outcome: 'not.serviceable' }],
    ['combined', { status: 'serviceable', outcome: 'notServiceable' }],
  ] as const) {
    const fixture = setup('addr-conflict-' + label, 'ADDRESS_ISSUE')
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, addressRequest))
    const before = pinReads
    pinResponses.push(Response.json({ pincode: targetAddress.pincode, serviceable: true, ...patch }))
    assert.equal(await turn(chat.token, confirm), 'PIN check unavailable. Retry with the same message.')
    assert.equal(pinReads - before, 1)
    assert.equal((await actionsFor(fixture)).length, 0)
    assert.equal(postsFor(fixture).length, 0)
    assert.equal((await sessions.load(chat.ref))?.state, 'awaiting_confirmation')
  }

  stage('address_redirected_429_classification')
  for (const point of ['baseline', 'write'] as const) {
    const fixture = setup('addr-redir-429-' + point, 'ADDRESS_ISSUE')
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, addressRequest))
    const customReliability = {
      ...reliability,
      readShipment: point === 'baseline'
        ? async () => ({ kind: 'http_failure' as const, status: 429, redirected: true })
        : reliability.readShipment,
      writeAddress: async () => ({ kind: 'http_failure' as const, status: 429, redirected: true }),
    }
    const redirApp = appFor(second, customReliability)
    await turn(chat.token, confirm, redirApp)
    const [act] = await actionsFor(fixture)
    assert.equal(act.state, 'pending')
    const tl = await sessions.timeline(chat.ref, 'swb-' + fixture.awb)
    assert(tl.some(e => e.event_type === 'action_dispatch_deferred'), `expected action_dispatch_deferred for ${point}`)
    assert(!tl.some(e => e.event_type === 'action_quota_deferred'), `must not emit action_quota_deferred for ${point}`)
  }

  stage('address_confirmation_pin_retry_races')
  for (const control of ['stop', 'takeover', 'correction']) {
    const fixture = setup('addr-retry-' + control, 'ADDRESS_ISSUE')
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, addressRequest))
    let interrupted = false
    const duringBackoff = createTmsReliability({ limiter, sleep: async () => {
      assert.equal(interrupted, false)
      interrupted = true
      if (control === 'stop') assert.equal(await turn(chat.token, 'STOP'), '')
      if (control === 'takeover') await locked(store, chat.ref, (db, row) => takeOver(db, row, null))
      if (control === 'correction') assert.notEqual(command(await turn(chat.token, 'landmark: New Gate')), confirm)
      return true
    } })
    pinResponses.push(new Response(null, { status: 502 }))
    assert.equal(await turn(chat.token, confirm, appFor(second, duringBackoff)), '')
    assert(interrupted)
    assert.deepEqual((await actionsFor(fixture)).map(item => item.kind), control === 'stop' ? ['opt_out'] : [])
    assert.deepEqual(postsFor(fixture).map(post => post.endpoint), control === 'stop' ? ['opt-out'] : [])
  }

  stage('address_confirmation_pin_unavailable')
  const outage = setup('addr-pin-outage', 'ADDRESS_ISSUE', {
    phone: domesticPhone, timeline: [{ event: 'delivery_failed' }],
  })
  const outageChat = await start(outage)
  const beforePinReads = pinReads
  let shipmentReads = 0
  onShipmentGet = async () => { shipmentReads++ }
  const confirmOutage = command(await turn(outageChat.token, addressRequest))
  assert.equal(confirmOutage, 'Confirm #2')
  assert.equal(pinReads - beforePinReads, 1)
  assert.equal(postsFor(outage).length, 0)
  const warnings: unknown[][] = []
  const warn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  try {
    for (let i = 0; i < 3; i++) pinResponses.push(new Response(secretSentinel, { status: 503 }))
    assert.equal(await turn(outageChat.token, confirmOutage), 'PIN check unavailable. Retry with the same message.')
  } finally {
    console.warn = warn
    onShipmentGet = async () => {}
  }
  assert.equal(pinReads - beforePinReads, 4)
  assert.equal(shipmentReads, 0)
  assert.equal(postsFor(outage).length, 0)
  assert.equal((await actionsFor(outage)).length, 0)
  const { tenant, id } = outageChat.ref
  const current = await pool.query(`SELECT c.state,c.owner,p.version,p.status FROM conversations c
    JOIN proposals p USING (tenant_id,conversation_id)
    WHERE c.tenant_id=$1 AND c.conversation_id=$2 AND p.version=c.current_proposal_version`, [tenant, id])
  assert.deepEqual(current.rows, [{ state: 'awaiting_confirmation', owner: 'bot', version: 2, status: 'presented' }])
  const events = await sessions.timeline(outageChat.ref, 'swb-' + outage.awb)
  assert.deepEqual(events.map(event => event.event_type), [
    'conversation_started', 'message_saved', 'message_received', 'proposal_drafted', 'proposal_superseded',
    'proposal_presented', 'message_received', 'pin_unavailable', 'message_saved',
  ])
  assert.equal(events[7].proposal_version, 2)
  assert.equal(await turn(outageChat.token, confirmOutage, appFor(second)), 'Address updated.')
  assert.equal(await turn(outageChat.token, confirmOutage), 'Address updated.')
  assert.equal(pinReads - beforePinReads, 5)
  assert.equal(postsFor(outage).length, 1)
  assert.deepEqual(JSON.parse(postsFor(outage)[0]!.body), targetAddress)
  const recovered = await actionsFor(outage)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].attempt_count, 1)
  assert.equal(recovered[0].evidence_source, 'sync_corroborated')
  assert.deepEqual(warnings, [[JSON.stringify({ evaluator: 'address_pin_confirmation', result: 'http_failure',
    upstream_status: 503, details: { request_started: true } })]])

  stage('address_confirmation_correction_stop')
  const edited = setup('addr-edit-stop', 'ADDRESS_ISSUE', { phone: domesticPhone })
  const editedChat = await start(edited)
  const oldCommand = command(await turn(editedChat.token, addressRequest))
  const newCommand = command(await turn(editedChat.token, 'landmark: New Gate'))
  assert.notEqual(newCommand, oldCommand)
  const readsBeforeStale = pinReads
  assert.equal(command(await turn(editedChat.token, oldCommand)), newCommand)
  assert.equal(await turn(editedChat.token, 'STOP'), '')
  await turn(editedChat.token, newCommand, appFor(second), 404)
  assert((await sessions.load(editedChat.ref))?.suppressed)
  assert.equal(pinReads, readsBeforeStale)
  assert.deepEqual(postsFor(edited).map(post => post.endpoint), ['opt-out'])
  assert.deepEqual((await actionsFor(edited)).map(action => action.kind), ['opt_out'])

  stage('address_confirmation_uncertain')
  for (const mode of ['lost', 'mismatch', 'conflict_event', 'missing_event'] as const) {
    const fixture = setup('addr-' + mode, 'ADDRESS_ISSUE', { mode })
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, addressRequest))
    assert.equal(await turn(chat.token, confirm), 'Address update unverified.')
    assert.equal(await turn(chat.token, confirm, appFor(second)), 'Address update unverified.')
    const [action] = await actionsFor(fixture)
    assert.equal(action.state, 'uncertain')
    assert.equal(action.address_receipt, null)
    assert.equal(action.evidence_source, null)
    assert.equal(postsFor(fixture).length, 1)
  }

  stage('sandbox_writeback_address_domestic_phone')
  const addrFixture = setup('addr-missing-landmark', 'ADDRESS_ISSUE', {
    phone: domesticPhone,
    address: { line1: 'Old Road', city: 'Chennai', pincode: '600001' },
  })
  const addrChat = await start(addrFixture)
  assert.equal((await sessions.load(addrChat.ref))?.identified, true)
  // Unserviceable PIN preserves other fields; corrected PIN updates and produces checked prompt.
  const rejectedPin = await turn(addrChat.token, 'line1: 12 Synthetic Lane; landmark: Test Gate; city: Chennai; pincode: 600099')
  assert.match(rejectedPin, /another PIN/i)
  const addrPrompt = await turn(addrChat.token, '600010')
  assert.match(addrPrompt, /600010/)
  assert.equal((await actionsFor(addrFixture)).length, 0)
  const addrConfirm = command(addrPrompt)
  assert.match(await turn(addrChat.token, 'maybe'), /identify an address change/i)
  for (const ambiguous of ['ok', 'Confirm #999'])
    assert.match(await turn(addrChat.token, ambiguous), /Confirm #/i)
  assert.equal(postsFor(addrFixture).length, 0)
  const addrReplies = await Promise.all([
    postJson(`${endpoint}/${addrChat.token}/messages`, { text: addrConfirm }, app),
    postJson(`${endpoint}/${addrChat.token}/messages`, { text: addrConfirm }, appFor(second)),
  ])
  assert(addrReplies.every(r => r.status === 200 || r.status === 409))
  assert.equal(await turn(addrChat.token, addrConfirm, appFor(second)), 'Address updated.')
  const [addrAction] = await actionsFor(addrFixture)
  assert.equal(addrAction.state, 'succeeded')
  assert.equal(addrAction.evidence_source, 'sync_corroborated')
  assert.equal(addrAction.attempt_count, 1)
  assert.equal((await sessions.load(addrChat.ref))?.closeReason, 'resolved')
  assert.deepEqual(JSON.parse(postsFor(addrFixture)[0]!.body), targetAddress)
  assert.equal(postsFor(addrFixture).length, 1)
  // Cross-tenant access rejected.
  assert.equal((await postJson(endpoint, { awb: addrFixture.awb, tms_api_key: 'other-tenant-key' })).status, 404)

  stage('sandbox_writeback_address_requires_identity')
  const privacyTenants = [addrChat.ref.tenant]
  for (const [label, phone] of [['missing', null], ['masked', '9000XXXX01']] as const) {
    const fixture = setup('address-phone-' + label, 'ADDRESS_ISSUE', { phone })
    const chat = await start(fixture)
    privacyTenants.push(chat.ref.tenant)
    assert.equal((await sessions.load(chat.ref))?.identified, false)
    const beforePin = pinReads
    assert.match(await turn(chat.token, 'change my phone number to +91' + domesticPhone), /contact the seller/u)
    for (const text of [addressRequest, 'Confirm #1']) {
      assert.equal(await turn(chat.token, text), '')
    }
    assert.equal((await sessions.load(chat.ref))?.identified, false)
    assert.equal(pinReads, beforePin)
    assert.equal((await pool.query('SELECT 1 FROM proposals WHERE tenant_id=$1 AND conversation_id=$2',
      [chat.ref.tenant, chat.ref.id])).rowCount, 0)
    assert.equal((await actionsFor(fixture)).length, 0)
    assert.equal(postsFor(fixture).length, 0)
  }
  for (const table of ['ndr_events', 'conversations', 'proposals', 'messages', 'actions', 'timeline_events', 'suppressions']) {
    const { rows } = await pool.query(`SELECT 1 FROM ${table} AS persisted
      WHERE tenant_id=ANY($1::text[]) AND strpos(row_to_json(persisted)::text,$2)>0`, [privacyTenants, domesticPhone])
    assert.equal(rows.length, 0, table)
  }

  stage('sandbox_writeback_prepaid_multilingual')
  for (const [language, ask, expectRe] of [
    ['en', 'switch to prepaid', /sent the payment link.*pending/iu],
    ['hinglish', 'prepaid kar do', /payment link bhej diya.*pending/iu],
    ['hi', 'प्रीपेड कर दें', /भुगतान लिंक भेज दिया.*बाकी/u],
    ['ta', 'முன்பணமாக மாற்றுங்கள்', /கட்டண இணைப்பை அனுப்பியுள்ளது.*நிலுவை/u],
  ] as const) {
    const f = setup('prepaid-' + language, 'COD_NOT_READY', { language })
    const chat = await start(f)
    const confirm = command(await turn(chat.token, ask))
    const reply = await turn(chat.token, confirm, appFor(second))
    assert.match(reply, expectRe)
    assert.doesNotMatch(reply, /https?:|SYNTHETIC-SECRET|paid/iu)
    assert.equal(await turn(chat.token, confirm), reply)
    const [act] = await actionsFor(f)
    assert.equal(act.state, 'succeeded')
    assert.equal(act.evidence_source, 'sync_corroborated')
    assert.equal((await sessions.load(chat.ref))?.closeReason, 'payment_pending')
    const tl = await sessions.timeline(chat.ref, 'swb-' + f.awb)
    assert(tl.some(e => e.event_type === 'payment_link_initiated'))
    assert(tl.some(e => e.event_type === 'action_evidence_corroborated'))
    assert.equal(postsFor(f).length, 1)
  }

  stage('sandbox_writeback_rto')
  const rtoFixture = setup('rto-confirmed', 'CUSTOMER_REFUSED')
  const rtoChat = await start(rtoFixture)
  const rtoConfirm = command(await turn(rtoChat.token, 'refuse delivery'))
  const rtoReply = await turn(rtoChat.token, rtoConfirm)
  assert.match(rtoReply, /confirmed the return.*physical return is not confirmed/iu)
  assert.doesNotMatch(rtoReply, /refund|SYNTHETIC-SECRET/iu)
  assert.equal(await turn(rtoChat.token, rtoConfirm, appFor(second)), rtoReply)
  const [rtoAct] = await actionsFor(rtoFixture)
  assert.equal(rtoAct.state, 'succeeded')
  assert.equal(rtoAct.evidence_source, 'sync_corroborated')
  assert.equal((await sessions.load(rtoChat.ref))?.closeReason, 'rto')
  assert.equal(postsFor(rtoFixture).length, 1)

  stage('sandbox_writeback_optout_and_already_suppressed')
  const stopFixture = setup('optout-live', 'CUSTOMER_NOT_REACHABLE')
  const stopChat = await start(stopFixture)
  assert.equal(await turn(stopChat.token, 'Stop messaging me'), '')
  await turn(stopChat.token, 'STOP', appFor(second), 404)
  assert((await sessions.load(stopChat.ref))?.suppressed)
  const [stopAct] = await actionsFor(stopFixture)
  assert.equal(stopAct.state, 'succeeded')
  assert.equal(stopAct.evidence_source, 'sync_corroborated')
  assert.equal(postsFor(stopFixture).length, 1)

  const preSuppressed = setup('optout-already', 'CUSTOMER_NOT_REACHABLE', { optedOut: true })
  const preChat = await start(preSuppressed)
  assert.equal(await turn(preChat.token, 'STOP'), '')
  assert((await sessions.load(preChat.ref))?.suppressed)
  const [preAct] = await actionsFor(preSuppressed)
  assert.equal(preAct.state, 'blocked')
  assert.equal(preAct.attempt_count, 0)
  assert.equal(postsFor(preSuppressed).length, 0)
  assert((await sessions.timeline(preChat.ref, 'swb-' + preSuppressed.awb)).some(e => e.event_type === 'action_already_suppressed'))

  stage('sandbox_writeback_optout_baseline_safety_and_recovery')
  let optOutGets = new Map<string, number>()
  onShipmentGet = async target => {
    optOutGets.set(target.awb, (optOutGets.get(target.awb) ?? 0) + 1)
  }
  const runWorker = async () => {
    const deadlineMs = Date.now() + 8000
    const signal = AbortSignal.timeout(8000)
    await deliveryWorkerPass({ ...store, pool: second, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } },
      deliveryClient)
  }
  const waitDue = async (fixture: Fixture) => {
    await pool.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (next_retry_at-clock_timestamp()))))
      FROM actions WHERE ndr_id=$1 AND state='pending' AND dispatch_started_at IS NULL`, ['swb-' + fixture.awb])
  }
  const permanentBlocked: Fixture[] = []
  for (const mode of ['bad_baseline', 'nested_bad_baseline', 'baseline_conflicting_optout',
    'baseline_missing_opted_out', 'baseline_401', 'baseline_403'] as const) {
    const f = setup('optout-perm-' + mode, 'CUSTOMER_NOT_REACHABLE', { mode })
    const chat = await start(f)
    assert.equal(await turn(chat.token, 'STOP'), '')
    assert((await sessions.load(chat.ref))?.suppressed)
    const [act] = await actionsFor(f)
    assert.equal(act.state, 'blocked', `expected blocked for ${mode}`)
    assert.equal(act.attempt_count, 0, `expected 0 attempts for ${mode}`)
    assert.equal(postsFor(f).length, 0, `expected 0 POSTs for ${mode}`)
    const blockInfo = (await pool.query(`SELECT block_reason FROM actions WHERE action_id=$1`, [act.action_id])).rows[0]
    assert.equal(blockInfo.block_reason, 'review', `expected review block for ${mode}`)
    permanentBlocked.push(f)
  }
  const getsBeforeWorker = new Map(permanentBlocked.map(f => [f.awb, optOutGets.get(f.awb) ?? 0]))
  await runWorker()
  for (const f of permanentBlocked) {
    assert.equal(optOutGets.get(f.awb) ?? 0, getsBeforeWorker.get(f.awb), `permanent conflict ${f.mode} must not loop`)
    assert.equal(postsFor(f).length, 0)
  }

  // Transient 429 (Retry-After: 1), 500, and timeout defer without POST and recover with exactly 1 POST.
  for (const mode of ['baseline_429_short', 'baseline_500', 'timeout'] as const) {
    const f = setup('optout-recover-' + mode, 'CUSTOMER_NOT_REACHABLE', { mode })
    const chat = await start(f)
    assert.equal(await turn(chat.token, 'STOP'), '')
    assert((await sessions.load(chat.ref))?.suppressed)
    const [act] = await actionsFor(f)
    assert.equal(act.state, 'pending', `expected pending for ${mode}`)
    assert.equal(act.attempt_count, 0)
    assert.equal(postsFor(f).length, 0)
    if (mode === 'baseline_429_short') {
      assert((await sessions.timeline(chat.ref, 'swb-' + f.awb)).some(e => e.event_type === 'action_quota_deferred'))
    }
    f.mode = 'ok'
    await waitDue(f)
    await runWorker()
    const [recovered] = await actionsFor(f)
    assert.equal(recovered.state, 'succeeded', `expected recovery for ${mode}`)
    assert.equal(recovered.evidence_source, 'sync_corroborated')
    assert.equal(postsFor(f).length, 1)
    assert((await sessions.load(chat.ref))?.suppressed)
  }

  // Recovery revalidates grant authority and refuses dispatch if revoked.
  const revokedOpt = setup('optout-revoked-recover', 'CUSTOMER_NOT_REACHABLE', { mode: 'baseline_500' })
  const revokedChat = await start(revokedOpt)
  assert.equal(await turn(revokedChat.token, 'STOP'), '')
  assert((await sessions.load(revokedChat.ref))?.suppressed)
  await sessions.revoke(revokedChat.ref)
  revokedOpt.mode = 'ok'
  await waitDue(revokedOpt)
  await runWorker()
  assert.equal((await actionsFor(revokedOpt))[0].state, 'blocked')
  assert.equal(postsFor(revokedOpt).length, 0)

  // Recovery revalidates shipment identity and blocks if baseline turns conflicting.
  const driftOpt = setup('optout-drift-recover', 'CUSTOMER_NOT_REACHABLE', { mode: 'baseline_500' })
  const driftChat = await start(driftOpt)
  assert.equal(await turn(driftChat.token, 'STOP'), '')
  assert((await sessions.load(driftChat.ref))?.suppressed)
  driftOpt.mode = 'nested_bad_baseline'
  await waitDue(driftOpt)
  await runWorker()
  assert.equal((await actionsFor(driftOpt))[0].state, 'blocked')
  assert.equal(postsFor(driftOpt).length, 0)
  onShipmentGet = async () => {}

  // Lost response after eligible opt-out stays uncertain and never replays on worker pass.
  const lostOpt = setup('optout-lost', 'CUSTOMER_NOT_REACHABLE', { mode: 'lost' })
  const lostChat = await start(lostOpt)
  assert.equal(await turn(lostChat.token, 'STOP'), '')
  assert((await sessions.load(lostChat.ref))?.suppressed)
  assert.equal((await actionsFor(lostOpt))[0].state, 'uncertain')
  assert.equal(postsFor(lostOpt).length, 1)
  await runWorker()
  assert.equal(postsFor(lostOpt).length, 1)

  stage('sandbox_writeback_negative_and_no_replay')
  for (const mode of ['lost', 'mismatch', 'rate_limit', 'server_500', 'bad_baseline', 'baseline_500', 'baseline_429',
    'conflict_event', 'missing_event'] as const) {
    const f = setup('neg-' + mode, 'CUSTOMER_REFUSED', { mode })
    const chat = await start(f)
    const confirm = command(await turn(chat.token, 'refuse delivery'))
    const reply = await turn(chat.token, confirm)
    assert.doesNotMatch(reply, /confirmed the return/iu)
    const [act] = await actionsFor(f)
    if (mode === 'bad_baseline' || mode === 'baseline_500' || mode === 'baseline_429') {
      assert.equal(act.state, 'pending')
      assert.equal(act.attempt_count, 0)
      assert.equal(postsFor(f).length, 0)
    } else {
      assert.equal(act.state, 'uncertain')
      assert.equal(act.evidence_source, null)
      assert.equal(postsFor(f).length, 1)
    }
  }

  // Takeover during baseline read fences address write before POST.
  const takeoverAddr = setup('addr-takeover', 'ADDRESS_ISSUE')
  const takeoverChat = await start(takeoverAddr)
  const takeoverConfirm = command(await turn(takeoverChat.token, addressRequest))
  const inRead = gate()
  const release = gate()
  onShipmentGet = async target => {
    if (target === takeoverAddr) {
      inRead.open()
      await release.wait
    }
  }
  const pendingTurn = turn(takeoverChat.token, takeoverConfirm)
  await Promise.race([inRead.wait, pendingTurn.then(() => assert.fail('Expected baseline read'))])
  try {
    await locked(store, takeoverChat.ref, (db, row) => takeOver(db, row, null))
  } finally {
    release.open()
    onShipmentGet = async () => {}
  }
  await pendingTurn
  assert.equal(postsFor(takeoverAddr).length, 0)

  // Already prepaid_pending baseline (both status ndr and status prepaid_pending) blocks duplicate payment link.
  for (const [label, status] of [['ndr', 'ndr'], ['status-prepaid-pending', 'prepaid_pending']] as const) {
    const alreadyPrepaid = setup('already-prepaid-' + label, 'COD_NOT_READY', { status, paymentMode: 'prepaid_pending' })
    const alreadyChat = await start(alreadyPrepaid)
    const alreadyConfirm = command(await turn(alreadyChat.token, 'switch to prepaid'))
    await turn(alreadyChat.token, alreadyConfirm)
    const [act] = await actionsFor(alreadyPrepaid)
    assert.equal(act.state, 'blocked', `expected blocked for prepaid baseline status=${status}`)
    assert.equal(act.attempt_count, 0)
    assert.equal(postsFor(alreadyPrepaid).length, 0)
    const blockReason = (await pool.query('SELECT block_reason FROM actions WHERE action_id=$1', [act.action_id])).rows[0].block_reason
    assert.equal(blockReason, 'review')
  }

  // Already-opted-out baseline with status: 'opted_out' blocks duplicate POST and records action_already_suppressed.
  const preSuppressedStatus = setup('optout-already-status', 'CUSTOMER_NOT_REACHABLE', { status: 'opted_out', optedOut: true })
  const preStatusChat = await start(preSuppressedStatus)
  assert.equal(await turn(preStatusChat.token, 'STOP'), '')
  assert((await sessions.load(preStatusChat.ref))?.suppressed)
  const [preStatusAct] = await actionsFor(preSuppressedStatus)
  assert.equal(preStatusAct.state, 'blocked')
  assert.equal(preStatusAct.attempt_count, 0)
  assert.equal(postsFor(preSuppressedStatus).length, 0)
  assert((await sessions.timeline(preStatusChat.ref, 'swb-' + preSuppressedStatus.awb)).some(e => e.event_type === 'action_already_suppressed'))

  // Worker drain never replays uncertain opt-outs.
  const deadlineMs = Date.now() + 8000
  const signal = AbortSignal.timeout(8000)
  await deliveryWorkerPass({ ...store, pool: second, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } },
    deliveryClient)
  assert.equal(postsFor(stopFixture).length, 1)

  // Existing scheduling flow stays intact with default adapters.
  const sched = setup('sched-intact', 'CUSTOMER_NOT_REACHABLE')
  const schedChat = await start(sched)
  assert.match(await turn(schedChat.token, '2026-12-26 morning'), /2026-12-26.*morning/u)
  assert.match(await turn(schedChat.token, 'confirm 2026-12-26 morning'), /booked for 2026-12-26/u)
  assert.equal((await sessions.load(schedChat.ref))?.closeReason, 'resolved')
  assert.equal(postsFor(sched).length, 1)

  stage('stop_suppression_matrix_and_diagnostics')
  const stopPhone = '9000000077'
  const stopIntlPhone = '+91 9000000077'
  const otherPhone = '9000000088'
  const stopKeyA = 'swb-key-stop-matrix-a'
  const stopKeyB = 'swb-key-stop-matrix-b'
  const stopWarnings: unknown[][] = []
  const origWarn = console.warn
  console.warn = (...args) => { stopWarnings.push(args) }
  try {
    // A & D: Same tenant, domestic phone STOP suppresses subsequent +91 representation and vice versa.
    const a1 = setup('stop-mat-a1', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: stopPhone })
    const a2 = setup('stop-mat-a2', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: stopIntlPhone })
    const a3 = setup('stop-mat-a3', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: stopPhone })
    // B: Same tenant, different customer.
    const bOther = setup('stop-mat-other-cust', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: otherPhone })
    // C: Different tenant, same phone.
    const cOtherTenant = setup('stop-mat-other-tenant', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyB, phone: stopPhone })
    // E: Missing (omitted), null, and masked phones do not share fallback identity.
    const m0 = setup('stop-mat-missing-omit', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: 'OMIT' })
    const m1 = setup('stop-mat-missing-1', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: null })
    const m2 = setup('stop-mat-missing-2', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: null })
    const m3 = setup('stop-mat-masked-1', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: '9000XXXX77' })

    const a1Chat = await start(a1)
    assert.equal(await turn(a1Chat.token, 'STOP'), '')
    assert((await sessions.load(a1Chat.ref))?.suppressed)
    assert.equal(stopWarnings.length, 0)

    const convCountBefore = (await pool.query('SELECT count(*)::int AS c FROM conversations WHERE tenant_id=$1',
      [a1Chat.ref.tenant])).rows[0].c
    const suppressedRes = await postJson(endpoint, { awb: a2.awb, tms_api_key: stopKeyA })
    assert.equal(suppressedRes.status, 404)
    assert.deepEqual(suppressedRes.body, { error: 'missing' })
    assert.deepEqual(stopWarnings, [[JSON.stringify({ evaluator: 'start', result: 'customer_suppressed' })]])
    assert.equal((await pool.query('SELECT count(*)::int AS c FROM conversations WHERE tenant_id=$1',
      [a1Chat.ref.tenant])).rows[0].c, convCountBefore)
    const a2Ref = (await pool.query('SELECT customer_ref FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2',
      [a1Chat.ref.tenant, 'swb-' + a2.awb])).rows[0].customer_ref
    const a1Ref = (await pool.query('SELECT customer_ref FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2',
      [a1Chat.ref.tenant, 'swb-' + a1.awb])).rows[0].customer_ref
    assert(a1Ref && a2Ref && a1Ref.equals(a2Ref))

    // Domestic reverse repeat & third shipment with domestic phone (F: repeated starts + worker passes).
    stopWarnings.length = 0
    const repeatSup = await postJson(endpoint, { awb: a2.awb, tms_api_key: stopKeyA })
    const domesticSup = await postJson(endpoint, { awb: a3.awb, tms_api_key: stopKeyA })
    assert.equal(repeatSup.status, 404)
    assert.equal(domesticSup.status, 404)
    assert.deepEqual(repeatSup.body, { error: 'missing' })
    assert.deepEqual(domesticSup.body, { error: 'missing' })
    assert.equal(stopWarnings.length, 2)
    assert(stopWarnings.every(args => args.length === 1 && args[0] === JSON.stringify({ evaluator: 'start', result: 'customer_suppressed' })))

    const runMatrixWorker = async () => {
      const deadlineMs = Date.now() + 8000
      const signal = AbortSignal.timeout(8000)
      await deliveryWorkerPass({ ...store, pool: second, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } },
        deliveryClient)
    }
    await runMatrixWorker()
    await runMatrixWorker()
    for (const protectedFix of [a1, a2, a3]) {
      assert.equal((await actionsFor(protectedFix)).filter(a => a.kind === 'opt_out').length, 1)
      assert.equal(postsFor(protectedFix).filter(p => p.endpoint === 'opt-out').length, 1)
    }

    // B: Different customer in same tenant proceeds normally.
    stopWarnings.length = 0
    const bChat = await start(bOther)
    assert.equal((await sessions.load(bChat.ref))?.suppressed, false)
    assert.equal((await actionsFor(bOther)).length, 0)
    assert.equal(stopWarnings.length, 0)

    // C: Different tenant with same phone proceeds independently.
    const cChat = await start(cOtherTenant)
    assert.notEqual(cChat.ref.tenant, a1Chat.ref.tenant)
    assert.notEqual(cChat.token, a1Chat.token)
    assert.equal((await sessions.load(cChat.ref))?.suppressed, false)
    assert.equal(stopWarnings.length, 0)

    // E: Missing, null and masked phones never share fallback identity or suppress unrelated shipments.
    const m1Chat = await start(m1)
    assert.equal((await sessions.load(m1Chat.ref))?.identified, false)
    assert.equal(await turn(m1Chat.token, 'STOP'), '')
    const m0Chat = await start(m0)
    const m2Chat = await start(m2)
    const m3Chat = await start(m3)
    assert.equal((await sessions.load(m0Chat.ref))?.suppressed, false)
    assert.equal((await sessions.load(m2Chat.ref))?.suppressed, false)
    assert.equal((await sessions.load(m3Chat.ref))?.suppressed, false)
    assert.equal((await pool.query('SELECT customer_ref FROM ndr_events WHERE ndr_id=ANY($1::text[])',
      [['swb-' + m0.awb, 'swb-' + m1.awb, 'swb-' + m2.awb, 'swb-' + m3.awb]])).rows.every(r => r.customer_ref === null), true)
    // Restarting m1 (same suppressed NDR) emits customer_suppressed.
    stopWarnings.length = 0
    assert.equal((await postJson(endpoint, { awb: m1.awb, tms_api_key: stopKeyA })).status, 404)
    assert.deepEqual(stopWarnings, [[JSON.stringify({ evaluator: 'start', result: 'customer_suppressed' })]])

    // Unknown AWB, auth failure, and ordinary closed (non-STOP) chat must NOT emit customer_suppressed.
    stopWarnings.length = 0
    assert.equal((await postJson(endpoint, { awb: 'swb-does-not-exist', tms_api_key: stopKeyA })).status, 404)
    const authFailApp = appFor(pool, {
      ...reliability,
      read: async () => ({ kind: 'http_failure', status: 401, redirected: false }),
    })
    assert.equal((await postJson(endpoint, { awb: bOther.awb, tms_api_key: stopKeyA }, authFailApp)).status, 401)
    const provFailApp = appFor(pool, {
      ...reliability,
      read: async () => ({ kind: 'http_failure', status: 503, redirected: false }),
    })
    assert.equal((await postJson(endpoint, { awb: bOther.awb, tms_api_key: stopKeyA }, provFailApp)).status, 503)
    // Close bOther as ordinary 'resolved' and verify repeat start does not log customer_suppressed.
    await pool.query(`UPDATE conversations SET state='closed',close_reason='resolved',closed_at=clock_timestamp()
      WHERE tenant_id=$1 AND conversation_id=$2`, [bChat.ref.tenant, bChat.ref.id])
    assert.equal((await postJson(endpoint, { awb: bOther.awb, tms_api_key: stopKeyA })).status, 404)
    assert.equal(stopWarnings.some(args => String(args[0]).includes('customer_suppressed')), false)

    // Rollback inside start transaction must NOT emit customer_suppressed.
    const aRollback = setup('stop-mat-rollback', 'CUSTOMER_NOT_REACHABLE', { key: stopKeyA, phone: stopPhone })
    let throwCommit = true
    const origConnect = pool.connect.bind(pool)
    const rollbackPool = Object.create(pool) as Pool
    rollbackPool.connect = (async () => {
      const client = await origConnect()
      const origQuery = client.query.bind(client)
      client.query = ((text: unknown, ...rest: unknown[]) => {
        if (throwCommit && text === 'COMMIT') {
          throwCommit = false
          client.query = origQuery
          throw Error('synthetic_commit_failure')
        }
        return (origQuery as (...args: unknown[]) => unknown)(text, ...rest)
      }) as typeof client.query
      return client
    }) as typeof pool.connect
    stopWarnings.length = 0
    const rollbackRes = await postJson(endpoint, { awb: aRollback.awb, tms_api_key: stopKeyA }, appFor(rollbackPool))
    assert.equal(rollbackRes.status, 503)
    assert.equal(stopWarnings.some(args => String(args[0]).includes('customer_suppressed')), false)
  } finally {
    console.warn = origWarn
  }

  stage('optout_inspector_read_only_and_isolation')
  const inspKeyA = 'swb-key-insp-a'
  const inspKeyB = 'swb-key-insp-b'
  const inspA1 = setup('insp-a1', 'CUSTOMER_NOT_REACHABLE', { key: inspKeyA, mode: 'lost', phone: '9000000101' })
  const inspA2 = setup('insp-a2', 'CUSTOMER_NOT_REACHABLE', { key: inspKeyA, mode: 'lost', phone: '9000000102' })
  const inspB1 = setup('insp-b1', 'CUSTOMER_NOT_REACHABLE', { key: inspKeyB, mode: 'lost', phone: '9000000103' })
  const inspA1Chat = await start(inspA1)
  const inspA2Chat = await start(inspA2)
  const inspB1Chat = await start(inspB1)
  assert.equal(await turn(inspA1Chat.token, 'STOP'), '')
  assert.equal(await turn(inspA2Chat.token, 'STOP'), '')
  assert.equal(await turn(inspB1Chat.token, 'STOP'), '')
  assert.equal((await actionsFor(inspA1))[0].state, 'uncertain')
  assert.equal((await actionsFor(inspA2))[0].state, 'uncertain')
  assert.equal((await actionsFor(inspB1))[0].state, 'uncertain')

  const dbSnapshot = async () => ({
    actions: (await pool.query(`SELECT action_id,tenant_id,kind,state,outcome_code,evidence_source,attempt_count,block_reason
      FROM actions WHERE tenant_id=ANY($1::text[]) ORDER BY action_id`,
    [[inspA1Chat.ref.tenant, inspB1Chat.ref.tenant]])).rows,
    suppressions: (await pool.query(`SELECT suppression_id,tenant_id,target_type FROM suppressions
      WHERE tenant_id=ANY($1::text[]) ORDER BY suppression_id`,
    [[inspA1Chat.ref.tenant, inspB1Chat.ref.tenant]])).rows,
    conversations: (await pool.query(`SELECT conversation_id,tenant_id,state,close_reason FROM conversations
      WHERE tenant_id=ANY($1::text[]) ORDER BY conversation_id`,
    [[inspA1Chat.ref.tenant, inspB1Chat.ref.tenant]])).rows,
    timeline: (await pool.query(`SELECT event_id,event_type,tenant_id,action_id FROM timeline_events
      WHERE tenant_id=ANY($1::text[]) ORDER BY event_id`,
    [[inspA1Chat.ref.tenant, inspB1Chat.ref.tenant]])).rows,
  })
  const beforeInspect = await dbSnapshot()

  // Local read-only inspection is tenant-isolated and performs zero network requests.
  const noNetwork = async () => { throw Error('unexpected network call in local mode') }
  const localInsp = await inspectUncertainOptOuts({ pool, config }, inspKeyA, { sandboxGet: false }, { request: noNetwork })
  assert.equal(localInsp.status, 'inspected')
  assert.equal(localInsp.mode, 'local_read_only')
  assert.equal(localInsp.total_uncertain, 2)
  assert.equal(localInsp.valid_binding_count, 2)
  assert.equal(localInsp.sandbox_gets_attempted, 0)
  assert.equal(localInsp.outcomes.local_only, 2)
  assert.equal(localInsp.causation_proven, false)
  assert.equal(localInsp.settlement_performed, false)
  assert.equal(localInsp.actions_modified, false)
  assert.doesNotMatch(JSON.stringify(localInsp), /swb-insp-|swb-key-insp-|eval_/)

  // Wrong/unbound key never sees tenant A or tenant B data.
  assert.equal((await inspectUncertainOptOuts({ pool, config }, 'swb-key-unbound', { sandboxGet: false }, { request: noNetwork })).status,
    'no_matching_tenant')

  // Sandbox GET inspection observes suppressed_observed + contradictory + unavailable with GET-only, zero mutations.
  const inspMethods: string[] = []
  const inspGet: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    assert.equal(init?.redirect, 'error')
    inspMethods.push(init?.method ?? '')
    const awbParam = url.pathname.split('/')[3]
    if (awbParam === inspA1.awb) {
      return Response.json({ awb: inspA1.awb, status: 'ndr', opted_out: true, timeline: [{ event: 'delivery_failed' }] })
    }
    if (awbParam === inspA2.awb) {
      return Response.json({ awb: inspA2.awb, status: 'ndr', opted_out: true, rto_status: 'rto_confirmed' })
    }
    throw Error('unexpected tenant or AWB GET')
  }
  const sandboxInsp = await inspectUncertainOptOuts({ pool, config }, inspKeyA, { sandboxGet: true },
    { request: inspGet, transport: createTmsReliability() })
  assert.deepEqual(inspMethods, ['GET', 'GET'])
  assert.equal(sandboxInsp.status, 'inspected')
  assert.equal(sandboxInsp.sandbox_gets_attempted, 2)
  assert.equal(sandboxInsp.outcomes.suppressed_observed, 1)
  assert.equal(sandboxInsp.outcomes.contradictory, 1)
  assert.equal(sandboxInsp.causation_proven, false)
  assert.equal(sandboxInsp.settlement_performed, false)
  assert.equal(sandboxInsp.actions_modified, false)
  assert.doesNotMatch(JSON.stringify(sandboxInsp), /swb-insp-|swb-key-insp-|eval_/)

  // Unavailable (500) and rate-limited (429) responses never mutate state and stop further GETs on 429.
  const unavailInsp = await inspectUncertainOptOuts({ pool, config }, inspKeyA, { sandboxGet: true }, {
    request: async (_input, init) => {
      assert.equal(init?.method, 'GET')
      return new Response('PRIVATE_BODY', { status: 500 })
    },
    transport: createTmsReliability(),
  })
  assert.equal(unavailInsp.outcomes.unavailable, 2)
  assert.equal(unavailInsp.settlement_performed, false)
  assert.equal(unavailInsp.actions_modified, false)
  assert.doesNotMatch(JSON.stringify(unavailInsp), /PRIVATE_BODY/)

  // All business tables for tenants A and B are strictly unchanged.
  assert.deepEqual(await dbSnapshot(), beforeInspect)

  // Tampered shipment_ref fails binding check and skips remote GET without mutating the row.
  const inspC1 = setup('insp-c1', 'CUSTOMER_NOT_REACHABLE', { key: 'swb-key-insp-c', mode: 'lost', phone: '9000000104' })
  const inspC1Chat = await start(inspC1)
  assert.equal(await turn(inspC1Chat.token, 'STOP'), '')
  await pool.query('ALTER TABLE actions DISABLE TRIGGER immutable_action')
  try {
    await pool.query(`UPDATE actions SET shipment_ref=decode('0000000000000000000000000000000000000000000000000000000000000000','hex')
      WHERE ndr_id=$1 AND kind='opt_out'`, ['swb-' + inspC1.awb])
  } finally {
    await pool.query('ALTER TABLE actions ENABLE TRIGGER immutable_action')
  }
  const badBindBefore = await actionsFor(inspC1)
  const badBind = await inspectUncertainOptOuts({ pool, config }, 'swb-key-insp-c', { sandboxGet: true },
    { request: noNetwork, transport: createTmsReliability() })
  assert.equal(badBind.invalid_binding_count, 1)
  assert.equal(badBind.sandbox_gets_attempted, 0)
  assert.equal(badBind.sandbox_gets_skipped, 1)
  assert.deepEqual(await actionsFor(inspC1), badBindBefore)
}
