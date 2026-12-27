import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { deliveryWorkerPass } from '../server/delivery-dispatch.ts'
import { claimAction } from '../server/persistence/actions.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import type { Config } from '../server/persistence/protection.ts'
import { loadProposal, saveProposal } from '../server/persistence/proposals.ts'
import { locked, type Ref } from '../server/persistence/records.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createDeliveryClient, freezeDeliveryAction, type DeliveryAction, type DeliveryEvidence } from '../server/tms/delivery-actions.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

type Fixture = { awb: string; key: string; reason: string; language?: string; phone?: string | null;
  effect?: DeliveryAction; scheduled?: boolean; outcome?: 'reject' | 'malformed' | 'lost' | 'unknown' | 401 | 403 | 404;
  baseline?: 'timeout' | 'mismatch' | 'nested_mismatch' }
type Post = { awb: string; key: string; endpoint: string; body: string; idempotencyKey: string | null }
const sentinel = 'SYNTHETIC-PRIVATE-PAYMENT-URL'
const path = '/api/eval/conversations'
const cod = 'COD_NOT_READY'
const refused = 'CUSTOMER_REFUSED'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

export async function deliveryActionChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  const store = { pool, config, businessClock: () => new Date('2026-12-24T10:00:00+05:30') }
  const sessions = conversations(pool, config)
  const fixtures: Fixture[] = []
  const posts: Post[] = []
  const shipmentRequests: string[] = []
  let interceptRead: (fixture: Fixture) => Promise<void> = async () => {}
  let interceptPost: (fixture: Fixture) => Promise<void> = async () => {}
  let admissions: ('interactive' | 'background')[] = []
  let denyQuota = false
  let reservationsUntilDenial = -1
  const reliability = createTmsReliability({ limiter: {
    tryAcquire(_id, priority) {
      admissions.push(priority)
      return denyQuota || reservationsUntilDenial-- === 0 ?
        { kind: 'deferred', delayMs: 1000, source: 'local' } : { kind: 'admitted' }
    },
    imposeCooldown() {},
  } })
  const evidence: DeliveryEvidence = {
    state: (kind, body) => body !== null && typeof body === 'object' && Object.hasOwn(body, 'fixture_effect') ?
      Reflect.get(body, 'fixture_effect') === kind : undefined,
    // This is an explicit fixture-only completion contract, never used by the default evaluator.
    receipt: (kind, body) => body !== null && typeof body === 'object' && Object.hasOwn(body, 'fixture_completed') &&
      Reflect.get(body, 'fixture_completed') === kind,
  }
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    assert.equal(init?.redirect, 'error')
    const header = new Headers(init?.headers)
    const key = header.get('authorization')?.slice(7)
    const [, , , awb, endpoint] = url.pathname.split('/')
    const target = fixtures.find(item => item.key === key && item.awb === (url.searchParams.get('awb') ?? awb))
    if (url.pathname === '/v1/ndr') {
      return Response.json({ data: target ? [{ awb: target.awb, ndr_id: 'fixture-' + target.awb,
        reason_code: target.reason, brand: 'synthetic', status: 'open', attempted_at: '2026-12-24T00:00:00Z',
        customer: { preferred_language: target.language ?? 'en',
          phone: target.phone === undefined ? '+919898989899' : target.phone, name: sentinel } }] : [], next_page: null })
    }
    if (!target || url.pathname.split('/')[2] !== 'shipments') throw Error('Nonfixture request')
    shipmentRequests.push(target.awb)
    if (init?.method === 'GET') {
      await interceptRead(target)
      if (target.baseline === 'timeout') {
        await new Promise<void>(resolve => init.signal?.addEventListener('abort', () => resolve(), { once: true }))
        throw Error('Synthetic read timeout')
      }
      return Response.json({ awb: target.baseline === 'mismatch' ? 'wrong-awb' : target.awb, fixture_effect: target.effect ?? null, extra: sentinel,
        ...(target.baseline === 'nested_mismatch' ? { data: { shipment: { awb_number: 'wrong-awb' } } } : {}),
        timeline: target.scheduled ? [{ event: 'reattempt_scheduled' }] : [],
        ...(target.awb === 'delivery-cod-alt' ? { status: 'open' } : {}),
        ...(target.awb === 'delivery-already-prepaid' ? { payment_mode: 'prepaid' } : {}) })
    }
    assert(endpoint && key)
    posts.push({ awb: target.awb, endpoint, key, body: String(init?.body), idempotencyKey: header.get('idempotency-key') })
    await interceptPost(target)
    if (endpoint === 'reattempt') {
      target.scheduled = true
      return Response.json({ awb: target.awb, status: 'success' })
    }
    if (typeof target.outcome === 'number') return Response.json({ error: sentinel }, { status: target.outcome })
    if (target.outcome === 'reject') return Response.json({ error: sentinel }, { status: 422 })
    if (target.outcome === 'malformed') return new Response(sentinel)
    target.effect = endpoint === 'payment-mode' ? 'prepaid' : endpoint === 'opt-out' ? 'opt_out' : 'rto'
    if (target.outcome === 'lost') throw Error(sentinel)
    if (target.outcome === 'unknown') return Response.json({ awb: target.awb, status: sentinel })
    return Response.json({ awb: target.awb, extra: sentinel })
  }
  const reader = createTmsClient({ fetch: request, reliability, maxAttempts: 1 })
  const writer = createDeliveryClient(request, reliability, evidence)
  const reattemptClient = createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence })
  const appFor = (db = pool, transport = writer, reattempt?: typeof reattemptClient) => createApp(undefined, {
    enabled: true, service: conversationService({ ...store, pool: db }, reader, reattempt, undefined, transport),
  })
  const app = appFor()
  function setup(label: string, reason = cod, props: Partial<Fixture> = {}) {
    const fixture = { awb: 'delivery-' + label, key: 'synthetic-delivery-' + label, reason, ...props }
    fixtures.push(fixture)
    return fixture
  }
  async function post(url: string, data: unknown, server = app) {
    const response = await server.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data) })
    const raw = await response.text()
    assert.doesNotMatch(raw, /SYNTHETIC-PRIVATE|synthetic-delivery-/u, 'redacted evaluator output')
    return { status: response.status, body: JSON.parse(raw) as unknown }
  }
  async function start(fixture: Fixture, server = app, key = fixture.key) {
    const result = await post(path, { awb: fixture.awb, tms_api_key: key }, server)
    assert.equal(result.status, 200)
    const value = startOutput.parse(result.body)
    const ref = await sessions.resume(value.conversation_id)
    assert(ref)
    return { token: value.conversation_id, ref, greeting: value.messages[0]?.text ?? '' }
  }
  async function turn(token: string, text: string, server = app, expected = 200) {
    const result = await post(path + '/' + token + '/messages', { text }, server)
    assert.equal(result.status, expected)
    return result.status === 200 ? turnOutput.parse(result.body).messages.map(item => item.text).join('') : ''
  }
  const forFixture = (fixture: Fixture) => posts.filter(item => item.awb === fixture.awb)
  const actions = async (fixture: Fixture) => (await pool.query(
    `SELECT action_id,kind,state,outcome_code,attempt_count,idempotency_key,delivery_wire,delivery_receipt,
     dispatch_started_at FROM actions WHERE ndr_id=$1 ORDER BY created_at`, ['fixture-' + fixture.awb])).rows
  const command = (prompt: string) => {
    const match = /“([^”]+)”/u.exec(prompt)
    assert(match, 'requires an explicit action-and-revision command')
    return match[1]!
  }
  async function drain(db = second) {
    const deadlineMs = Date.now() + 12000
    const signal = AbortSignal.timeout(12000)
    await deliveryWorkerPass({ ...store, pool: db, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } }, writer)
  }
  async function due(fixture: Fixture) {
    await pool.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (next_retry_at-clock_timestamp()))))
      FROM actions WHERE ndr_id=$1 AND state='pending' AND dispatch_started_at IS NULL`, ['fixture-' + fixture.awb])
  }

  stage('delivery_prepaid_multilingual')
  const languages = [
    ['en', 'switch to prepaid', /sent the payment link.*pending/iu],
    ['hinglish', 'prepaid kar do', /payment link bhej diya.*pending/iu],
    ['hi', 'प्रीपेड कर दें', /भुगतान लिंक भेज दिया.*बाकी/u],
    ['ta', 'முன்பணமாக மாற்றுங்கள்', /கட்டண இணைப்பை அனுப்பியுள்ளது.*நிலுவை/u],
  ] as const
  for (const [language, initial, completed] of languages) {
    const fixture = setup(language, cod, { language })
    const { token } = await start(fixture)
    if (language === 'en') {
      assert.match(await turn(token, 'Is prepaid available?'), /ask me to switch/)
      assert.equal((await actions(fixture)).length, 0)
    }
    const confirm = command(await turn(token, initial))
    assert.equal((await actions(fixture)).length, 0)
    for (const ambiguous of ['maybe', 'ok', 'Confirm prepaid #999'])
      assert.match(await turn(token, ambiguous), /#/u)
    assert.equal(forFixture(fixture).length, 0)
    const reply = await turn(token, confirm, appFor(second))
    assert.match(reply, completed)
    assert.doesNotMatch(reply, /https:|payment completed|SYNTHETIC-PRIVATE/u)
    assert.equal(await turn(token, confirm), reply)
    const [action] = await actions(fixture)
    assert.equal(action.state, 'succeeded')
    assert.equal(action.attempt_count, 1)
    assert(action.delivery_receipt)
    assert.deepEqual(forFixture(fixture), [{ awb: fixture.awb, key: fixture.key, endpoint: 'payment-mode',
      body: '{"mode":"prepaid"}', idempotencyKey: action.idempotency_key }])
  }

  stage('delivery_cross_action')
  const codAlt = setup('cod-alt')
  const alternate = await start(codAlt)
  const stale = command(await turn(alternate.token, 'switch to prepaid'))
  assert.match(await turn(alternate.token, 'Haan, lekin delivery kal karo'), /choose today/u)
  assert.equal((await actions(codAlt)).length, 0)
  assert.match(await turn(alternate.token, 'tomorrow evening'), /2026-12-25.*evening/u)
  assert.match(await turn(alternate.token, stale), /2026-12-25.*evening/u)
  const reattempt = await loadProposal(store, alternate.ref)
  assert.equal(reattempt?.value.kind, 'reattempt')
  assert.match(await turn(alternate.token, 'Is prepaid available?'), /ask me to switch/)
  assert.deepEqual(await loadProposal(store, alternate.ref), reattempt)
  assert.match(await turn(alternate.token, 'yes'), /2026-12-25.*evening/u)
  assert.equal((await actions(codAlt)).length, 0)
  const revised = command(await turn(alternate.token, 'switch to prepaid'))
  assert.notEqual(revised, stale)
  await turn(alternate.token, stale)
  await turn(alternate.token, 'Yes, but cancel it.')
  await turn(alternate.token, revised)
  assert.equal((await actions(codAlt)).length, 0)
  const bookingApp = appFor(pool, writer, reattemptClient)
  await turn(alternate.token, 'tomorrow evening', bookingApp)
  assert.match(await turn(alternate.token, 'confirm 2026-12-25 evening', bookingApp), /booked/)
  assert.deepEqual(forFixture(codAlt).map(item => item.endpoint), ['reattempt'])

  stage('delivery_refusal_dispute_rto')
  const refusedFixture = setup('refusal', refused)
  const refusal = await start(refusedFixture)
  assert.match(await turn(refusal.token, 'I did not order this ' + sentinel), /did not place this order/)
  await turn(refusal.token, 'தமிழ்', appFor(second))
  const disputed = await turn(refusal.token, 'என் ஆர்டர் இல்லை', appFor(second))
  assert.match(disputed, /திருப்பத்தை உறுதி செய் #1/)
  assert.match(await turn(refusal.token, 'Where is my parcel?'), /live tracking.*Confirm return #1/)
  assert.equal((await actions(refusedFixture)).length, 0)
  await turn(refusal.token, 'English')
  const rto = command(await turn(refusal.token, 'refuse delivery'))
  await turn(refusal.token, 'switch to prepaid')
  await turn(refusal.token, 'yes')
  await turn(refusal.token, rto)
  assert.equal((await actions(refusedFixture)).length, 0)
  const confirmedRto = command(await turn(refusal.token, 'refuse delivery'))
  assert.notEqual(confirmedRto, rto)
  const returned = await turn(refusal.token, confirmedRto)
  assert.match(returned, /confirmed the return/)
  assert.equal(await turn(refusal.token, confirmedRto, appFor(second)), returned)
  assert.equal((await sessions.load(refusal.ref))?.closeReason, 'rto')
  const [returnedAction] = await actions(refusedFixture)
  assert.deepEqual(forFixture(refusedFixture), [{ awb: refusedFixture.awb, key: refusedFixture.key, endpoint: 'rto',
    body: '{"reason":"customer_refused_delivery"}', idempotencyKey: returnedAction.idempotency_key }])
  assert.equal(await turn(refusal.token, 'Stop messaging me', appFor(second)), '')
  await turn(refusal.token, 'STOP', app, 404)

  stage('delivery_reconsider_and_cancel')
  const reconsider = setup('reconsider', refused)
  const chat = await start(reconsider)
  assert.match(await turn(chat.token, 'I still want the delivery'), /contact the seller to arrange another attempt/)
  assert.equal((await sessions.load(chat.ref))?.state, 'collecting')
  const staleReturn = command(await turn(chat.token, 'refuse delivery'))
  assert.match(await turn(chat.token, 'I still want the delivery'), /contact the seller/)
  await turn(chat.token, staleReturn)
  assert.equal((await sessions.load(chat.ref))?.state, 'collecting')
  assert.notEqual(command(await turn(chat.token, 'return to sender')), staleReturn)
  assert.equal((await actions(reconsider)).length, 0)
  assert.equal(forFixture(reconsider).length, 0)
  const cancelFixture = setup('cancel-race')
  const cancel = await start(cancelFixture)
  const cancelConfirm = command(await turn(cancel.token, 'switch to prepaid'))
  const inRead = gate()
  const releaseRead = gate()
  interceptRead = async target => {
    if (target === cancelFixture) {
      inRead.open()
      await releaseRead.wait
    }
  }
  const inFlight = turn(cancel.token, cancelConfirm)
  await Promise.race([inRead.wait, inFlight.then(() => assert.fail('Expected the pre-dispatch read'))])
  try {
    await turn(cancel.token, 'yes, but cancel it', appFor(second))
    const [cancelled] = await actions(cancelFixture)
    assert.equal(cancelled.state, 'failed')
    assert.equal(cancelled.outcome_code, 'cancelled')
    assert.equal(cancelled.attempt_count, 0)
  } finally {
    releaseRead.open()
    interceptRead = async () => {}
  }
  await inFlight
  assert.equal(forFixture(cancelFixture).length, 0)

  stage('delivery_concurrent_and_expired')
  const concurrent = setup('concurrent')
  const simultaneous = await start(concurrent)
  const channel = command(await turn(simultaneous.token, 'switch to prepaid'))
  const send = (server: ReturnType<typeof appFor>) =>
    post(path + '/' + simultaneous.token + '/messages', { text: channel }, server)
  const replies = await Promise.all([send(app), send(appFor(second))])
  assert(replies.every(reply => reply.status === 200 || reply.status === 409))
  assert.equal((await actions(concurrent)).length, 1)
  assert.equal(forFixture(concurrent).length, 1)
  assert.equal((await post(path, { awb: concurrent.awb, tms_api_key: 'wrong-tenant' })).status, 404)
  const expiry = setup('expired')
  const expired = await start(expiry)
  const expiredConfirm = command(await turn(expired.token, 'switch to prepaid'))
  await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1', [expired.ref.id])
  await turn(expired.token, expiredConfirm, appFor(second), 404)
  await turn(expired.token, 'STOP', appFor(second), 404)
  assert.equal((await actions(expiry)).length, 0)
  for (const mode of ['session', 'revoked']) {
    const dead = setup('authorization-' + mode)
    const chat = await start(dead)
    const confirm = command(await turn(chat.token, 'switch to prepaid'))
    if (mode === 'revoked') await sessions.revoke(chat.ref)
    else await pool.query('UPDATE conversations SET session_expires_at=clock_timestamp() WHERE conversation_id=$1', [chat.ref.id])
    await turn(chat.token, confirm, appFor(second), 404)
    await turn(chat.token, 'STOP', appFor(second), 404)
    assert.equal(forFixture(dead).length, 0)
    assert.equal((await actions(dead)).length, 0)
  }
  const promptExpiry = setup('prompt-expired')
  const old = await start(promptExpiry)
  const oldRow = await sessions.load(old.ref)
  assert(oldRow)
  const expiration = new Date(Date.now() + 250)
  const expiring = await saveProposal(store, old.ref, { version: oldRow.version, change: { kind: 'prepaid' },
    prompt: 'Synthetic expiring prepaid proposal', expiresAt: expiration })
  assert(expiring?.presented)
  await pool.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))))`, [expiration])
  await turn(old.token, 'Confirm prepaid #' + expiring.version)
  assert.equal((await actions(promptExpiry)).length, 0)

  stage('delivery_consumed_expiry_and_receipts')
  for (const phase of ['baseline', 'in_flight'] as const) {
    const fixture = setup('expiry-' + phase)
    const chat = await start(fixture)
    const current = await sessions.load(chat.ref)
    assert(current)
    const expiresAt = new Date(Date.now() + 500)
    const proposal = await saveProposal(store, chat.ref, { version: current.version, change: { kind: 'prepaid' },
      prompt: 'Synthetic proposal with short expiry', expiresAt })
    assert(proposal?.presented)
    const waitUntilExpired = async (target: Fixture) => {
      if (target === fixture) await second.query(
        `SELECT pg_sleep(greatest(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))))`, [expiresAt])
    }
    const reset = () => { interceptRead = async () => {}; interceptPost = async () => {} }
    if (phase === 'baseline') interceptRead = waitUntilExpired
    else interceptPost = waitUntilExpired
    const confirm = 'Confirm prepaid #' + proposal.version
    try {
      const receipt = await turn(chat.token, confirm)
      assert.match(receipt, /sent the payment link/)
      assert.equal(await turn(chat.token, confirm, appFor(second)), receipt)
    } finally {
      reset()
    }
    const [delivered] = await actions(fixture)
    assert.equal(delivered.state, 'succeeded')
    assert(delivered.delivery_receipt)
    assert.equal(forFixture(fixture).length, 1)
  }

  stage('delivery_sql_guards')
  const insertWire = async (db: import('pg').PoolClient, ref: Ref, proposal: number, awb: string) => {
    const action = randomUUID()
    const sealed = config.seal('action', [ref.tenant, action, 'prepaid'], freezeDeliveryAction('prepaid', awb))
    await db.query(`INSERT INTO actions
      (action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,idempotency_key,payload_ciphertext,expected_version,delivery_wire)
      SELECT $1,tenant_id,ndr_id,conversation_id,$2,'prepaid',$3,$4,version+1,true
      FROM conversations WHERE tenant_id=$5 AND conversation_id=$6`,
    [action, proposal, randomUUID(), sealed, ref.tenant, ref.id])
    return action
  }
  for (const reason of [cod, refused]) {
    const fixture = setup('sql-' + reason, reason)
    const chat = await start(fixture)
    const row = await sessions.load(chat.ref)
    assert(row)
    const proposal = await saveProposal(store, chat.ref, { version: row.version, change: { kind: 'prepaid' },
      prompt: 'Synthetic delivery guard presentation' })
    assert(proposal?.presented)
    if (reason === refused) {
      await assert.rejects(locked(store, chat.ref, async db => {
        await db.query(`UPDATE proposals SET status='consumed',consumed_at=clock_timestamp()
          WHERE conversation_id=$1`, [chat.ref.id])
        await insertWire(db, chat.ref, proposal.version, fixture.awb)
      }), /Unauthorized delivery action/u)
    } else {
      const action = await locked(store, chat.ref, async db => {
        await db.query(`UPDATE proposals SET status='consumed',consumed_at=clock_timestamp()-interval '16 minutes'
          WHERE conversation_id=$1`, [chat.ref.id])
        const action = await insertWire(db, chat.ref, proposal.version, fixture.awb)
        await db.query(`UPDATE conversations SET state='action_pending',action_version=version+1,version=version+1
          WHERE tenant_id=$1 AND conversation_id=$2`, [chat.ref.tenant, chat.ref.id])
        return action
      })
      await assert.rejects(pool.query(`UPDATE actions SET delivery_wire=false WHERE action_id=$1`, [action]),
        /Immutable wire format/u)
      const lease = await claimAction(store, chat.ref, { id: chat.ref.id, kind: 'prepaid', action })
      assert(lease)
      await assert.rejects(pool.query(`UPDATE actions SET dispatch_started_at=clock_timestamp(),attempt_count=1
        WHERE action_id=$1`, [action]), /Invalid delivery action marker/u)
      // Make this undispatched test lease reclaimable. The normal route must still refuse the stale action.
      await pool.query('UPDATE actions SET lease_expires_at=clock_timestamp() WHERE action_id=$1', [action])
      assert.match(await turn(chat.token, 'Confirm prepaid #' + proposal.version), /can’t confirm/)
      assert.equal((await actions(fixture))[0].state, 'blocked')
    }
    assert.equal(forFixture(fixture).length, 0)
  }

  stage('delivery_invalid_baselines')
  for (const failure of ['timeout', 'mismatch'] as const) {
    const fixture = setup('baseline-' + failure, refused, { baseline: failure })
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, 'refuse delivery'))
    assert.match(await turn(chat.token, confirm), /still being processed/)
    const [pending] = await actions(fixture)
    assert.equal(pending.state, 'pending')
    assert.equal(pending.attempt_count, 0)
    assert.equal(pending.dispatch_started_at, null)
    assert.equal(forFixture(fixture).length, 0)
    const timeline = await sessions.timeline(chat.ref, 'fixture-' + fixture.awb)
    assert.match(JSON.stringify(timeline), failure === 'timeout' ? /action_deadline_deferred/ : /action_dispatch_deferred/)
  }

  stage('delivery_marked_outcomes')
  for (const outcome of ['reject', 'malformed', 'lost', 'unknown', 401, 403, 404] as const) {
    const fixture = setup(String(outcome), cod, { outcome })
    const { token, ref } = await start(fixture)
    const confirm = command(await turn(token, 'switch to prepaid'))
    const reply = await turn(token, confirm)
    assert.match(reply, outcome === 'reject' ? /rejected/ : /can’t confirm/)
    assert.equal(await turn(token, confirm, appFor(second)), reply)
    const [row] = await actions(fixture)
    assert.equal(row.state, outcome === 'reject' ? 'failed' : 'uncertain')
    assert.equal(row.attempt_count, 1)
    assert.equal(forFixture(fixture).length, 1)
    if (outcome !== 'reject') {
      assert.equal((await sessions.load(ref))?.state, 'needs_review')
      assert.equal(await turn(token, 'yes'), '')
      assert.equal((await actions(fixture)).length, 1)
    }
  }

  stage('delivery_pre_dispatch_quota')
  const quota = setup('quota')
  const q = await start(quota)
  const quotaConfirm = command(await turn(q.token, 'switch to prepaid'))
  reservationsUntilDenial = 1 // Baseline GET passes, POST admission fails before marking.
  assert.match(await turn(q.token, quotaConfirm), /still being processed/)
  assert.match(await turn(q.token, quotaConfirm, appFor(second)), /still being processed/)
  reservationsUntilDenial = -1
  const [parked] = await actions(quota)
  assert.equal(parked.state, 'pending')
  assert.equal(parked.attempt_count, 0)
  assert.equal(parked.dispatch_started_at, null)
  assert.equal(forFixture(quota).length, 0)
  assert.equal(await claimAction(store, q.ref, { action: parked.action_id, kind: 'opt_out' }), null)
  assert.equal(await claimAction(store, q.ref, { ...q.ref, action: parked.action_id, kind: 'rto' }), null)
  await due(quota)
  const count = posts.length
  const readsAndWrites = shipmentRequests.filter(awb => awb === quota.awb).length
  await drain()
  assert.equal(posts.length, count)
  assert.equal(shipmentRequests.filter(awb => awb === quota.awb).length, readsAndWrites)
  assert.equal((await actions(quota))[0].state, 'pending')
  assert.match(await turn(q.token, quotaConfirm, appFor(second)), /sent the payment link/)
  assert.equal(forFixture(quota)[0]?.idempotencyKey, parked.idempotency_key)

  stage('delivery_default_unknown_receipt')
  const defaultWriter = createDeliveryClient(request, reliability)
  const defaultFixture = setup('default-receipt')
  const runtime = appFor(pool, defaultWriter)
  const defaultChat = await start(defaultFixture, runtime)
  const defaultConfirm = command(await turn(defaultChat.token, 'switch to prepaid', runtime))
  assert.match(await turn(defaultChat.token, defaultConfirm, runtime), /can’t confirm/)
  assert.equal((await actions(defaultFixture))[0].state, 'uncertain')
  assert.equal(forFixture(defaultFixture).length, 1)
  const defaultStop = setup('default-stop', refused, { outcome: 'unknown' })
  const defaultStopChat = await start(defaultStop, runtime)
  assert.equal(await turn(defaultStopChat.token, 'STOP', runtime), '')
  assert((await sessions.load(defaultStopChat.ref))?.suppressed)
  assert.equal((await actions(defaultStop))[0].state, 'uncertain')
  assert.deepEqual(forFixture(defaultStop).map(item => item.endpoint), ['opt-out'])

  stage('delivery_already_prepaid_and_changed_reason')
  const already = setup('already-prepaid')
  const paid = await start(already, runtime)
  const paidConfirm = command(await turn(paid.token, 'switch to prepaid', runtime))
  assert.match(await turn(paid.token, paidConfirm, runtime), /can’t confirm/u)
  assert.equal((await actions(already))[0].state, 'blocked')
  assert.equal((await actions(already))[0].attempt_count, 0)
  assert.equal(forFixture(already).length, 0)

  const changed = setup('reason-changed', refused)
  const moved = await start(changed)
  const movedConfirm = command(await turn(moved.token, 'refuse delivery'))
  interceptRead = async target => {
    if (target === changed) {
      await second.query(`UPDATE ndr_events SET reason_code='ADDRESS_ISSUE' WHERE tenant_id=$1 AND ndr_id=$2`,
        [moved.ref.tenant, 'fixture-' + changed.awb])
    }
  }
  try {
    await turn(moved.token, movedConfirm)
  } finally {
    interceptRead = async () => {}
  }
  assert.equal((await actions(changed))[0].state, 'blocked')
  assert.equal(forFixture(changed).length, 0)

  stage('delivery_stop_linked_takeover_restart')
  const one = setup('stop-one')
  const two = setup('stop-two', cod, { key: one.key })
  const foreign = setup('stop-foreign')
  const source = await start(one)
  const linked = await start(two)
  const other = await start(foreign)
  await turn(source.token, 'switch to prepaid')
  await locked(store, linked.ref, (db, row) => takeOver(db, row, null))
  denyQuota = true
  assert.equal(await turn(source.token, 'Stop messaging me'), '')
  await turn(source.token, 'STOP', app, 404)
  assert((await sessions.load(source.ref))?.suppressed)
  assert((await sessions.load(linked.ref))?.suppressed)
  assert(!(await sessions.load(other.ref))?.suppressed)
  assert.equal(forFixture(one).length, 0)
  const [queued] = await actions(one)
  assert.equal(queued.kind, 'opt_out')
  assert.equal(queued.attempt_count, 0)
  assert.equal((await actions(two)).length, 1)
  denyQuota = false
  await due(one)
  admissions = []
  await Promise.all([drain(pool), drain(second)])
  for (const fixture of [one, two]) {
    const [optOut] = await actions(fixture)
    assert.deepEqual(forFixture(fixture), [{ awb: fixture.awb, key: one.key, endpoint: 'opt-out',
      body: '{}', idempotencyKey: optOut.idempotency_key }])
    assert.equal(optOut.state, 'succeeded')
  }
  assert(admissions.length > 0 && admissions.every(priority => priority === 'background'))
  const discovered = setup('stop-discovered', cod, { key: one.key })
  assert.equal((await post(path, { awb: discovered.awb, tms_api_key: discovered.key })).status, 404)
  await drain()
  assert.equal(forFixture(discovered).length, 1)

  stage('delivery_stop_closed_fallback_lost')
  const closed = setup('closed-stop', refused, { outcome: 'lost', phone: null })
  const closedChat = await start(closed)
  assert.match(await turn(closedChat.token, 'stop wasting my time'), /end this chat/)
  assert.equal((await actions(closed)).length, 0)
  await turn(closedChat.token, 'yes', appFor(second), 404)
  await turn(closedChat.token, 'STOP', appFor(second))
  assert((await sessions.load(closedChat.ref))?.suppressed)
  await drain()
  assert.equal((await actions(closed))[0].state, 'uncertain')
  assert.equal(forFixture(closed).length, 1)

  stage('delivery_stop_expired_grant_recovery')
  const noGrant = setup('stop-no-grant')
  const blocked = await start(noGrant)
  denyQuota = true
  await turn(blocked.token, 'STOP')
  denyQuota = false
  await due(noGrant)
  await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1',
    [blocked.ref.id])
  await drain()
  assert.equal((await actions(noGrant))[0].state, 'blocked')
  assert.equal(forFixture(noGrant).length, 0)
  const grant = setup('stop-fresh-grant', cod, { key: noGrant.key, phone: null })
  await start(grant, appFor(second))
  await drain()
  assert.equal(forFixture(noGrant).length, 1)
  assert.equal(forFixture(grant).length, 0)

  stage('delivery_optout_corrupt_grant_and_fairness')
  const slow = setup('slow-optout')
  const quick = setup('quick-optout', cod, { key: slow.key })
  const fallback = setup('fallback-grant', cod, { key: slow.key, phone: null })
  const sourceGrant = await start(slow)
  const quickGrant = await start(quick)
  const good = await start(fallback)
  denyQuota = true
  await turn(sourceGrant.token, 'STOP')
  denyQuota = false
  await due(slow)
  for (const ref of [sourceGrant.ref, quickGrant.ref]) {
    await pool.query(`UPDATE conversations SET credential_ciphertext=decode('01','hex'),
      credential_expires_at=(SELECT credential_expires_at+interval '1 day' FROM conversations WHERE conversation_id=$2)
      WHERE conversation_id=$1`, [ref.id, good.ref.id])
  }
  const stalled = gate()
  const deliveredQuick = gate()
  const releaseSlow = gate()
  interceptPost = async target => {
    if (target === slow) {
      stalled.open()
      await releaseSlow.wait
    }
    if (target === quick) deliveredQuick.open()
  }
  const scan = drain()
  try {
    await Promise.race([stalled.wait, scan.then(() => assert.fail('Expected slow opt-out'))])
    await Promise.race([deliveredQuick.wait, scan.then(() => assert.fail('Expected a second opt-out while the first stalled'))])
  } finally {
    releaseSlow.open()
    interceptPost = async () => {}
  }
  await scan
  for (const fixture of [slow, quick]) {
    assert.equal(forFixture(fixture).length, 1)
    assert.equal(forFixture(fixture)[0]?.key, fallback.key)
  }
  assert.equal(forFixture(fallback).length, 0)
  const grantFlags = (await pool.query(`SELECT opt_out_grant_invalid FROM conversations
    WHERE conversation_id=ANY($1::uuid[])`, [[sourceGrant.ref.id, quickGrant.ref.id]])).rows
  assert.equal(grantFlags.filter(row => row.opt_out_grant_invalid).length, 2)

  stage('delivery_stop_provider_rejection')
  const rejectedStop = setup('stop-rejection', cod, { outcome: 'reject' })
  const rejected = await start(rejectedStop)
  await locked(store, rejected.ref, (db, row) => takeOver(db, row, null))
  await turn(rejected.token, 'STOP')
  assert((await sessions.load(rejected.ref))?.suppressed)
  await drain()
  assert.equal((await actions(rejectedStop))[0].state, 'failed')
  assert.equal(forFixture(rejectedStop).length, 1)

  for (const status of [401, 403, 404] as const) {
    const fixture = setup('stop-auth-' + status, cod, { outcome: status })
    const chat = await start(fixture)
    assert.equal(await turn(chat.token, 'STOP'), '')
    assert((await sessions.load(chat.ref))?.suppressed)
    const [action] = await actions(fixture)
    assert.equal(action.state, 'uncertain')
    assert.equal(action.outcome_code, 'unconfirmed')
    assert.equal(action.attempt_count, 1)
    assert(action.dispatch_started_at)
    await drain()
    assert.deepEqual(forFixture(fixture).map(post => post.idempotencyKey), [action.idempotency_key])
  }

  stage('delivery_legacy_optout_identity_conflict')
  for (const baseline of ['mismatch', 'nested_mismatch'] as const) {
    for (const background of [false, true]) {
      const fixture = setup('stop-identity-' + baseline + '-' + background, cod, { baseline })
      const chat = await start(fixture)
      if (background) reservationsUntilDenial = 0
      assert.equal(await turn(chat.token, 'STOP'), '')
      assert((await sessions.load(chat.ref))?.suppressed)
      if (background) {
        assert.equal((await actions(fixture))[0].state, 'pending')
        await due(fixture)
        await drain()
      }
      assert.equal(forFixture(fixture).length, 0)
      const [action] = await actions(fixture)
      assert.equal(action.state, 'blocked')
      assert.equal(action.attempt_count, 0)
      assert.equal(action.dispatch_started_at, null)
      const reads = shipmentRequests.filter(awb => awb === fixture.awb).length
      assert.equal(reads, 1)
      await drain()
      assert.equal(shipmentRequests.filter(awb => awb === fixture.awb).length, reads)
    }
  }

  stage('delivery_marked_customer_recovery')
  for (const kind of ['prepaid', 'rto'] as const) {
    const fixture = setup('marked-' + kind, kind === 'prepaid' ? cod : refused)
    const chat = await start(fixture)
    const confirm = command(await turn(chat.token, kind === 'prepaid' ? 'switch to prepaid' : 'refuse delivery'))
    const marked = gate()
    const release = gate()
    interceptPost = async target => {
      if (target === fixture) {
        marked.open()
        await release.wait
      }
    }
    const interrupted = turn(chat.token, confirm)
    try {
      await Promise.race([marked.wait, interrupted.then(() => assert.fail('Expected marked delivery action'))])
      assert.match(await turn(chat.token, confirm, appFor(second)), /still being processed/)
      await assert.rejects(pool.query(`UPDATE actions a SET state='succeeded',outcome_code='confirmed',
        delivery_receipt=p.presented_message_seq,completed_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL
        FROM proposals p WHERE a.conversation_id=p.conversation_id AND a.proposal_version=p.version
          AND a.ndr_id=$1`, ['fixture-' + fixture.awb]), /Invalid delivery action receipt/u)
      await pool.query('UPDATE actions SET lease_expires_at=clock_timestamp() WHERE ndr_id=$1',
        ['fixture-' + fixture.awb])
      await drain()
      assert.equal((await actions(fixture))[0].outcome_code, 'lease_expired')
    } finally {
      release.open()
      interceptPost = async () => {}
    }
    await interrupted
    assert.match(await turn(chat.token, confirm, appFor(second)), /can’t confirm/)
    assert.equal(forFixture(fixture).length, 1)
    assert.equal((await actions(fixture))[0].delivery_receipt, null)
  }

  stage('delivery_stop_pending_change_and_marked_recovery')
  const racing = setup('stop-pending')
  const changing = await start(racing)
  const change = command(await turn(changing.token, 'switch to prepaid'))
  const changeRead = gate()
  const unblockRead = gate()
  let held = false
  interceptRead = async target => {
    if (target === racing && !held) {
      held = true
      changeRead.open()
      await unblockRead.wait
    }
  }
  const pending = turn(changing.token, change)
  await Promise.race([changeRead.wait, pending.then(() => assert.fail('Expected the pending change'))])
  try {
    await turn(changing.token, 'STOP', appFor(second))
  } finally {
    unblockRead.open()
    interceptRead = async () => {}
  }
  await pending
  assert.deepEqual(forFixture(racing).map(item => item.endpoint), ['opt-out'])
  assert.deepEqual((await actions(racing)).map(item => [item.kind, item.state]), [['prepaid', 'failed'], ['opt_out', 'succeeded']])

  const crash = setup('stop-crash')
  const crashing = await start(crash)
  const onPost = gate()
  const releasePost = gate()
  interceptPost = async target => {
    if (target === crash) {
      onPost.open()
      await releasePost.wait
    }
  }
  const stop = turn(crashing.token, 'STOP')
  await Promise.race([onPost.wait, stop.then(() => assert.fail('Expected the marked opt-out'))])
  try {
    await pool.query(`UPDATE actions SET lease_expires_at=clock_timestamp()
      WHERE ndr_id=$1 AND dispatch_started_at IS NOT NULL`, ['fixture-' + crash.awb])
    await drain(second)
  } finally {
    releasePost.open()
    interceptPost = async () => {}
  }
  await stop
  assert.equal(forFixture(crash).length, 1)
  assert.equal((await actions(crash))[0].state, 'uncertain')
  assert((await sessions.load(crashing.ref))?.suppressed)
  await drain()
  assert.equal(forFixture(crash).length, 1)
  assert.doesNotMatch(JSON.stringify(await sessions.timeline(changing.ref, 'fixture-' + racing.awb)), /SYNTHETIC-PRIVATE/u)
}
