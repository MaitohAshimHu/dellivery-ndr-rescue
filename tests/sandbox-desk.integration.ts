import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { diagnoseDesk, provisionDesk, scenarios, verifyDesk } from '../scripts/sandbox-desk.ts'
import { configuredBrowserAuth } from '../server/browser-auth.ts'
import { createApp } from '../server/app.ts'
import { runDemoAutomationTick } from '../server/demo-automation.ts'
import { createDemoClients } from '../server/eval.ts'
import { operatorAuth, provisionOperator } from '../server/persistence/browser-operators.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { claimJob, completeJob, scheduleReminder } from '../server/persistence/jobs.ts'
import { bindTenant, inTransaction } from '../server/persistence/records.ts'
import { ingestNdrRecords, scanOpenNdrs } from '../server/tms/ingestion.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createSandboxDesk, deskCredential, deskValidator, readyDesks, retireExpiredDesk } from '../server/persistence/sandbox-desk.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

export async function sandboxDeskChecks(pool: Pool, stage: (s: string) => void) {
  const config = persistenceConfig({ IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') })
  const key = randomUUID()
  const control = randomUUID()
  const demoCredential = deskCredential({ SANDBOX_DESK_API_KEY: key }, config)!
  const store = { pool, config, demoCredential, businessClock: () => new Date('2026-12-27T10:00:00+05:30') }
  const origin = 'https://synthetic.invalid'
  const writes: string[] = []
  const pins: string[] = []
  const priorities: string[] = []
  const transport = createTmsReliability({ limiter: {
    tryAcquire(_ref, priority) { priorities.push(priority); return { kind: 'admitted' } }, imposeCooldown() {},
  } })
  const records = new Map<string, object>()
  const shipments = new Map<string, Record<string, unknown> & { timeline: object[] }>()
  let shared = false
  let isolated = true
  let expireBeforeDispatch: (() => Promise<void>) | undefined
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer ' + control && url.pathname === '/v1/ndr')
      return Response.json({ data: isolated ? [] : [records.get(url.searchParams.get('awb')!)], next_page: null })
    const expected = url.pathname.startsWith('/v1/shipments/STAFF') ? control : key
    assert(auth === 'Bearer ' + expected && !url.href.includes(expected))
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (url.pathname === '/v1/sandbox/ndr') {
      const id = records.size + 1
      const awb = 'FIXTURE' + id
      const data = { awb, ndr_id: 'ndr' + id, reason_code: body.reason_code, attempted_at: new Date().toISOString() }
      records.set(awb, { ...data, status: 'open', brand: id <= 6 ? 'First' : 'Other',
        customer: { preferred_language: body.language, phone: String(9812345000 + (shared ? 1 : id)) } })
      shipments.set(awb, { awb, status: 'ndr', timeline: [], payment_mode: 'cod', opted_out: false,
        address: { line1: '3 Old St', landmark: 'Gate', city: 'Town', pincode: '600012' } })
      return Response.json(data, { status: 201 })
    }
    if (url.pathname === '/v1/ndr' && url.searchParams.has('page'))
      return Response.json({ page: 1, next_page: null, data: [...records.values()] })
    if (url.pathname === '/v1/ndr') return Response.json({ data: [records.get(url.searchParams.get('awb')!)], next_page: null })
    const [, , type, awb, action] = url.pathname.split('/')
    if (type === 'pincodes') {
      pins.push(awb!)
      return Response.json({ pincode: awb, serviceable: awb === '600010' })
    }
    assert.equal(type, 'shipments')
    const shipment = shipments.get(awb!)!
    if (!action) {
      await expireBeforeDispatch?.()
      return Response.json(shipment)
    }
    writes.push(awb + '/' + action)
    const idempotency_key = new Headers(init?.headers).get('idempotency-key')
    assert(idempotency_key)
    if (action === 'reattempt') {
      shipment.timeline.push({ event: 'reattempt_scheduled', date: body.date, slot: body.slot, idempotency_key })
      if (awb === 'FIXTURE4') throw Error('Lost after acceptance')
      return Response.json({ awb, status: 'ok', date: body.date, slot: body.slot, idempotency_key })
    }
    if (action === 'address') {
      shipment.address = body
      shipment.timeline.push({ event: 'address_updated' })
      return Response.json({ awb, status: 'address_updated', address: body })
    }
    if (action === 'payment-mode') {
      const result = { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending',
        payment_link: 'https://payments.invalid/test', payment_link_sent: true }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'payment_link_sent' })
      return Response.json(result)
    }
    if (action === 'rto') {
      const result = { awb, status: 'rto_confirmed', rto_initiated: true, rto_completed: false }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'rto_confirmed' })
      return Response.json(result)
    }
    assert.equal(action, 'opt-out')
    shipment.opted_out = true
    shipment.status = 'opted_out'
    return Response.json({ awb, status: 'opted_out', opted_out: true })
  }
  stage('sandbox_desk_provision')
  const batch = randomUUID()
  const build = (id: string) => provisionDesk(store, id, control, request, transport)
  // Exercise all six real turn and evidence paths against historical list stock.
  for (const [index, [reason_code, preferred_language]] of scenarios.entries()) {
    const id = index + 1
    const awb = 'FIXTURE' + id
    records.set(awb, { awb, ndr_id: 'ndr' + id, reason_code, attempted_at: '2025-01-01T00:00:00Z',
      status: 'open', brand: 'First', customer: { preferred_language, phone: String(9812345000 + id) } })
    shipments.set(awb, { awb, status: 'ndr', timeline: [], payment_mode: 'cod', opted_out: false,
      address: { line1: '3 Old St', landmark: 'Gate', city: 'Town', pincode: '600012' } })
  }
  const report = await diagnoseDesk(store, control, request, transport)
  assert(report.sufficient && report.scan_complete)
  assert.equal(report.candidate_session_ceiling, 1)
  assert.equal(priorities.length, 19)
  assert.equal((await pool.query('SELECT FROM tenants WHERE tenant_id=$1', [demoCredential.tenant])).rowCount, 0)
  assert.equal(await provisionDesk(store, batch, control, request, transport, false, 'preseeded'), 'provisioned')
  assert.equal(priorities.length, 38)
  assert.equal((await diagnoseDesk(store, control, request, transport)).rejected.reserved_customer, 6)
  assert.equal(priorities.length, 39)
  await pool.query("UPDATE sandbox_desks SET created_at=now()-interval '40 days' WHERE batch_id=$1", [batch])
  assert.equal(await retireExpiredDesk(store), false)
  assert.equal(await build(batch), 'already_provisioned')
  assert.equal(await provisionDesk(store, randomUUID(), control, request, transport, true), 'stocked')
  assert.equal(records.size, 6)
  assert.equal((await readyDesks(pool, store)).rowCount, 1)
  const otherBatch = randomUUID()
  assert.equal(await build(otherBatch), 'provisioned')
  shared = true
  const unsafe = randomUUID()
  await assert.rejects(build(unsafe), /shared_or_reused_identity_customer/)
  assert.equal(await build(unsafe), 'incomplete')
  isolated = false
  const leaked = randomUUID()
  await assert.rejects(build(leaked), /isolation_overlap/)
  isolated = true
  assert.equal(await build(leaked), 'incomplete')
  assert.equal((await readyDesks(pool, store)).rowCount, 2)
  assert(priorities.every(p => p === 'background'))
  const admitted = priorities.length
  stage('sandbox_desk_isolation')
  const access = createSandboxDesk(store, deskValidator({ control, request, transport }))
  const app = createApp(undefined, { enabled: false }, { origin, secure: true, store: { pool, config },
    sandboxDesk: { access, clients: createDemoClients(request, transport) } })
  type Visitor = { cookie: string; id: string }
  const call = (path: string, who?: Visitor, body?: object, id?: string) => app.request('/api/demo/' + path, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(id ? { 'X-Review-Case': id } : {}),
      ...(who ? { Cookie: who.cookie, 'X-Customer-Conversation': id ?? who.id } : {}) },
  })
  async function start() {
    const r = await call('start', undefined, {})
    assert.equal(r.status, 200)
    const cookie = r.headers.get('set-cookie')!
    assert(cookie.startsWith('__Host-ndr_sandbox=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict'))
    return { cookie: cookie.split(';')[0]!, id: (await r.json()).conversation_id as string }
  }
  const a = await start()
  const b = await start()
  assert.notEqual(a.id, b.id)
  assert.equal((await call('start', undefined, {})).status, 503)
  assert.equal((await (await call('start', a, {})).json()).conversation_id, a.id)
  const list = await (await call('ops/conversations', a)).json()
  assert.equal(list.queue_counts.all, 6)
  assert.deepEqual(list.brands, ['First'])
  const firstMetrics = await (await call('ops/metrics', a)).json()
  assert.equal(firstMetrics.total_cases, 6)
  assert.equal(firstMetrics.contacted_cases, 6)
  assert.equal(firstMetrics.outreach_30m.numerator, 0)
  assert.equal(firstMetrics.outreach_30m.denominator, 6)
  assert.equal((await (await call('ops/metrics', b)).json()).outreach_30m.numerator, 6)
  const foreign = await (await call('ops/conversations?awb=FIXTURE7', a)).json()
  assert.equal(foreign.conversations.length, 0)
  const ids = list.conversations.sort((x: { awb: string }, y: { awb: string }) => x.awb.localeCompare(y.awb))
    .map((c: { conversation_id: string }) => c.conversation_id)
  assert.equal(ids[0], a.id)
  for (const suffix of ['', '/messages', '/timeline'])
    assert.equal((await call('ops/conversations/' + b.id + suffix, a)).status, 404)
  assert.equal((await call('ops/conversations/' + b.id + '/takeover', a, { expected_version: '2' })).status, 404)
  assert.equal((await call('ops/conversations/' + b.id + '/messages', a,
    { expected_version: '2', mode: 'text', text: 'hello' })).status, 404)
  assert.equal((await call('customer/messages', a, { text: 'STOP' }, b.id)).status, 401)
  for (const id of ids) {
    const history = await (await call('customer/messages', a, undefined, id)).json()
    assert.equal(history.messages.length, 1)
  }
  assert.equal(priorities.length, admitted + 36) // Two assignments. No polling or resume reads.
  const say = async (index: number, text: string) => {
    const res = await call('customer/messages', a, { text }, ids[index - 1])
    assert.equal(res.status, 200)
    return String((await res.json()).messages[0]?.text ?? '')
  }
  stage('sandbox_desk_schedule')
  assert.match(await say(1, 'Monday morning'), /Monday, 28 December.*morning/)
  assert.match(await say(1, 'Monday evening'), /Monday, 28 December.*evening/)
  assert.match(await say(1, 'Where is my parcel, give me a refund'), /seller/)
  assert.match(await say(1, 'Yes'), /confirm 2026-12-28 evening/)
  assert.equal(writes.length, 0)
  assert.match(await say(1, 'Yes, Monday evening'), /booked/)
  assert.equal((await call('customer/messages', a, { text: 'Yes, Monday evening' }, a.id)).status, 401)
  assert.deepEqual([...writes], ['FIXTURE1/reattempt'])
  stage('sandbox_desk_address')
  for (const text of ['मेरा पता गलत है।', 'मैं अपना डिलीवरी पता बदलना चाहता हूँ।'])
    assert.match(await say(2, text), /घर/)
  assert.match(await say(2, 'House 42, Example Street, Example Nagar'), /लैंडमार्क/)
  assert.match(await say(2, 'Near Example Library'), /शहर/)
  assert.match(await say(2, '110001'), /शहर/)
  assert.match(await say(2, 'Chennai'), /दूसरा पिन/)
  assert.deepEqual(pins, ['110001'])
  assert.equal(await say(2, 'Line: 12 Synthetic Lane; Landmark: Test Gate'), 'पिन?')
  assert.deepEqual(pins, ['110001'])
  assert.match(await say(2, '110001'), /दूसरा पिन/)
  assert.equal(await say(2, 'PIN: 012345'), 'पिन?')
  assert.deepEqual(pins, ['110001'])
  const preview = await say(2, '600010')
  assert.match(preview, /12 Synthetic Lane.*Test Gate.*Chennai.*600010.*पुष्टि #/s)
  const marker = preview.match(/पुष्टि #\d+/u)![0]
  assert((await say(2, 'मेरी डिलीवरी क्यों नहीं हुई?')).includes(marker))
  assert.equal(writes.length, 1)
  assert.match(await say(2, marker), /पता बदल गया/)
  assert.deepEqual(pins, ['110001','600010','600010'])
  stage('sandbox_desk_prepaid')
  await pool.query("UPDATE sandbox_desks SET reset_at=now()-interval '1 second' WHERE batch_id=$1", [batch])
  assert.match(await say(3, 'முன்பணமாக மாற்றுங்கள்'), /முன்பணத்தை உறுதி செய் #1/)
  assert.match(await say(3, 'Please continue in English.'), /Confirm prepaid #1/)
  assert.match(await say(3, 'Where is my parcel?'), /live tracking.*Confirm prepaid #1/)
  assert.equal(writes.length, 2)
  assert.match(await say(3, 'Confirm prepaid #1'), /sent the payment link/)
  stage('sandbox_desk_lost_receipt')
  await say(4, 'Monday morning')
  await say(4, 'Yes, Monday morning')
  assert.equal(writes.filter(w => w.endsWith('/reattempt')).length, 2)
  stage('sandbox_desk_dispute')
  assert.match(await say(5, 'I never ordered this product.'), /household/)
  assert.match(await say(5, 'No, nobody in my family ordered it either.'), /Confirm return #1/)
  assert.match(await say(5, 'I want to return it.'), /Confirm return #1/)
  assert.equal(writes.length, 4)
  assert.match(await say(5, 'Confirm return #1'), /confirmed the return/)
  stage('sandbox_desk_takeover')
  const path = 'ops/conversations/' + ids[5]
  const version = async () => (await (await call(path, a)).json()).conversation.version
  assert.equal((await call(path + '/takeover', a, { expected_version: await version() })).status, 200)
  assert.equal((await call(path + '/messages', a,
    { expected_version: await version(), mode: 'text', text: 'How can I help?' })).status, 201)
  assert.equal((await call('customer/stop', a, { text: 'STOP: no messages' }, ids[5])).status, 204)
  assert.equal((await call('customer/stop', a, { text: 'STOP' }, ids[5])).status, 204)
  assert.equal(writes.length, 6)
  const overview = await (await call('ops/metrics', a)).json()
  assert.equal(overview.provisionally_rescued_cases, 3)
  assert.equal(overview.confirmed_rto_cases, 1)
  assert.equal(await verifyDesk(store, batch, request, transport), 'verified')
  const event = shipments.get('FIXTURE1')!.timeline[0]!
  Object.assign(event, { slot: 'morning' })
  await assert.rejects(verifyDesk(store, batch, request, transport), /booking_unverified/)
  Object.assign(event, { slot: 'evening' })
  shipments.get('FIXTURE2')!.address = { line1: 'unverified' }
  await assert.rejects(verifyDesk(store, batch, request, transport), /readback_unverified/)
  stage('sandbox_desk_silence')
  const silent = (await pool.query('SELECT conversation_id FROM sandbox_cases WHERE batch_id=$1 AND position=4',
    [otherBatch])).rows[0].conversation_id
  const tick = () => runDemoAutomationTick(store, { tenant: demoCredential.tenant,
    credentialFingerprint: config.digest('tenant', key) }, { mode: 'configured' })
  for (const kind of ['reminder', 'silence_handoff']) {
    const due = await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE conversation_id=$1 AND kind=$2 AND state='pending'`, [silent, kind])
    assert.equal(due.rowCount, 1)
    assert.equal((await tick()).summary.jobs_due_completed, 1)
    assert.equal((await tick()).summary.jobs_due_completed, 0)
    const history = await (await call('customer/messages', b, undefined, silent)).json()
    assert.equal(history.messages.length, 2)
    assert.equal(history.support, kind === 'reminder' ? 'automated' : 'waiting')
  }
  stage('sandbox_desk_expiry')
  await call('customer/messages', b, { text: 'Monday evening' }, b.id)
  expireBeforeDispatch = async () => {
    await pool.query("UPDATE sandbox_desks SET expires_at=now()-interval '1 second' WHERE batch_id=$1", [otherBatch])
  }
  await call('customer/messages', b, { text: 'Yes, Monday evening' }, b.id)
  assert.equal(writes.length, 6)
  assert.equal((await call('ops/metrics', b)).status, 401)
  assert.equal((await call('end', a, {})).status, 204)
  assert.equal((await call('session', a)).status, 401)
  assert.equal((await call('start', undefined, {})).status, 503)
  assert.equal(await retireExpiredDesk(store), true)
  assert.equal(await retireExpiredDesk(store), true)
  assert.equal(await retireExpiredDesk(store), false)
  assert.equal((await call('session', a)).status, 401)
  assert.equal((await readyDesks(pool, store)).rowCount, 0)
  assert.equal(writes.length, 6)
  stage('sandbox_desk_seeded_races')
  const seedStore = { ...store, demoCredential: deskCredential({ SANDBOX_DESK_API_KEY: randomUUID() }, config)! }
  const seedTenant = seedStore.demoCredential.tenant
  const seedKey = seedStore.demoCredential.apiKey
  const seedRows = scenarios.map(([reason_code, preferred_language], i) => ({
    reason_code, awb: 'SEEDED' + i, ndr_id: 'seed' + i, attempted_at: '2025-01-01T00:00:00Z',
    status: 'open', brand: 'Seed', customer: { preferred_language, phone: String(9123456700 + i) },
  }))
  let changed = false
  let duringRead: (() => Promise<void>) | undefined
  let reads = 0
  const seedRequest: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get('authorization')
    assert.equal(init?.method, 'GET')
    reads++
    if (auth === 'Bearer ' + control) return Response.json({ data: [], next_page: null })
    assert.equal(auth, 'Bearer ' + seedKey)
    if (url.pathname === '/v1/ndr') {
      if (url.searchParams.has('page')) return Response.json({ page: 1, next_page: null, data: seedRows })
      return Response.json({ data: seedRows.filter(r => r.awb === url.searchParams.get('awb')), next_page: null })
    }
    const awb = url.pathname.split('/').at(-1)!
    await duringRead?.()
    return Response.json({ awb, status: 'ndr', timeline: [], payment_mode: 'cod', opted_out: false,
      address: { line1: changed ? '4 Old St' : '3 Old St', city: 'Town', pincode: '600012' } })
  }
  const stock = (id: string) => provisionDesk(seedStore, id, control, seedRequest, transport, true, 'preseeded')
  const seedAccess = createSandboxDesk(seedStore, deskValidator({ control, request: seedRequest, transport }))
  const reserved = randomUUID()
  // The second replenisher arrives during a provider GET, outside the first transaction.
  duringRead = async () => {
    duringRead = undefined
    await assert.rejects(stock(randomUUID()), /reservation_in_progress/)
    assert.equal(await stock(reserved), 'incomplete')
  }
  assert.equal(await stock(reserved), 'provisioned')
  assert.equal(await stock(reserved), 'already_provisioned')
  assert.equal(reads, 19)
  const denied = createTmsReliability({ limiter: {
    tryAcquire() { return { kind: 'deferred', delayMs: 60000, source: 'local' } }, imposeCooldown() {},
  } })
  const noQuota = createSandboxDesk(seedStore, deskValidator({ control, request: seedRequest, transport: denied }))
  assert.equal((await noQuota.start()).kind, 'busy')
  assert.equal(reads, 19)
  assert.equal((await seedAccess.start()).kind, 'busy') // active check lease
  await pool.query("UPDATE sandbox_desks SET check_until=now()-interval '1 second' WHERE batch_id=$1", [reserved])
  changed = true
  assert.equal((await seedAccess.start()).kind, 'busy') // still eligible, but changed provider baseline
  changed = false
  assert.equal((await seedAccess.start()).kind, 'busy')
  assert.equal((await readyDesks(pool, seedStore)).rowCount, 0)
  assert.equal(await retireExpiredDesk(seedStore), true)
  assert.equal((await diagnoseDesk(seedStore, control, seedRequest, transport)).rejected.reserved_ndr, 6)
  assert.equal((await pool.query('SELECT FROM messages WHERE tenant_id=$1', [seedTenant])).rowCount, 0)
  for (const row of seedRows) {
    row.awb += 'B'
    row.ndr_id += 'B'
    row.customer.phone = String(Number(row.customer.phone) + 100)
  }
  const second = randomUUID()
  assert.equal(await stock(second), 'provisioned')
  duringRead = async () => {
    duringRead = undefined
    assert.equal((await seedAccess.start()).kind, 'busy')
    await pool.query(`INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref)
      SELECT $1,tenant_id,'delivery-chat','customer',customer_ref FROM sandbox_cases
      WHERE batch_id=$2 AND position=1`, [randomUUID(), second])
  }
  assert.equal((await seedAccess.start()).kind, 'busy')
  assert.equal((await pool.query('SELECT FROM browser_customer_sessions WHERE tenant_id=$1', [seedTenant])).rowCount, 0)
  assert.equal((await diagnoseDesk(seedStore, control, seedRequest, transport)).rejected.suppressed, 1)
  assert.equal((await pool.query('SELECT FROM messages WHERE tenant_id=$1', [seedTenant])).rowCount, 0)

  stage('sandbox_desk_shared_fresh_customer')
  const collision = randomUUID()
  const collisionKey = randomUUID()
  const collisionStore = { ...store, demoCredential: deskCredential({ SANDBOX_DESK_API_KEY: collisionKey }, config)! }
  const fresh: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers)
    if (headers.get('authorization') === 'Bearer ' + collisionKey) headers.set('authorization', 'Bearer ' + key)
    return request(input, { ...init, headers })
  }
  const before = records.size
  await assert.rejects(provisionDesk(collisionStore, collision, control, fresh, transport), /shared_or_reused_identity_customer/)
  assert.equal(await provisionDesk(collisionStore, collision, control, fresh, transport), 'incomplete')
  assert.equal(records.size, before + 2)
  assert.equal((await pool.query('SELECT FROM sandbox_cases WHERE batch_id=$1', [collision])).rowCount, 1)
  assert.equal((await readyDesks(pool, collisionStore)).rowCount, 0)

  stage('sandbox_desk_reminder_lifecycle')
  // P1-2 regression suite: short dedicated delays, no slow sleeps.
  const shortCfg = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SANDBOX_DESK_REMINDER_DELAY_MS: '5000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '7000',
  })
  assert.equal(shortCfg.reminderMs, 900_000)
  assert.equal(shortCfg.handoffMs, 900_000)
  const lifecycleCred = deskCredential({ SANDBOX_DESK_API_KEY: key }, shortCfg)!
  const lifecycleStore = { ...store, config: shortCfg, demoCredential: lifecycleCred }
  const lifecycleTenant = lifecycleCred.tenant
  const lifecycleFp = shortCfg.digest('tenant', key)
  const lifecycleTick = () => runDemoAutomationTick(lifecycleStore,
    { tenant: lifecycleTenant, credentialFingerprint: lifecycleFp }, { mode: 'configured' })
  // Provision an unassigned batch and assert no early outreach or reminders.
  const lcBatch = randomUUID()
  const lcReq: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer ' + control && url.pathname === '/v1/ndr')
      return Response.json({ data: [], next_page: null })
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (url.pathname === '/v1/sandbox/ndr') {
      const id = records.size + 1
      const awb = 'LCFIX' + id
      const data = { awb, ndr_id: 'lc-ndr-' + id, reason_code: body.reason_code, attempted_at: new Date().toISOString() }
      records.set(awb, { ...data, status: 'open', brand: 'Lifecycle',
        customer: { preferred_language: body.language, phone: String(9899000000 + id) } })
      shipments.set(awb, { awb, status: 'ndr', timeline: [], payment_mode: 'cod', opted_out: false,
        address: { line1: '3 Old St', landmark: 'Gate', city: 'Town', pincode: '600012' } })
      return Response.json(data, { status: 201 })
    }
    if (url.pathname === '/v1/ndr') return Response.json({ data: [records.get(url.searchParams.get('awb')!)], next_page: null })
    const [, , , awb] = url.pathname.split('/')
    return Response.json(shipments.get(awb!)!)
  }
  assert.equal(await provisionDesk(lifecycleStore, lcBatch, control, lcReq, transport), 'provisioned')
  const lcCases = (await pool.query<{ position: number; conversation_id: string }>(
    'SELECT position,conversation_id FROM sandbox_cases WHERE tenant_id=$1 AND batch_id=$2 ORDER BY position',
    [lifecycleTenant, lcBatch])).rows
  assert.equal(lcCases.length, 6)
  // Inventory is still uncontacted.
  assert.equal((await pool.query(
    `SELECT FROM messages m JOIN sandbox_cases f USING (tenant_id,conversation_id)
     WHERE f.tenant_id=$1 AND f.batch_id=$2`,
    [lifecycleTenant, lcBatch])).rowCount, 0)
  assert.equal((await pool.query(
    'SELECT FROM scheduled_jobs WHERE tenant_id=$1', [lifecycleTenant])).rowCount, 0)

  // Simulate a previously provisioned unassigned batch with an overdue pending reminder
  // AND prove maintenance does NOT deliver it or permanently cancel it as stale.
  const legacyPendingId = lcCases[0]!.conversation_id
  await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at)
    VALUES ($1,$2,$3,'reminder',2,clock_timestamp()-interval '1 minute')`,
  [lifecycleTenant, legacyPendingId, randomUUID()])
  // Simulate a legacy pre-assignment LEASED overdue reminder on case 2 (outstanding across assignment!).
  const legacyLeasedId = lcCases[1]!.conversation_id
  const oldLeaseToken = randomUUID()
  await pool.query(`INSERT INTO scheduled_jobs
    (tenant_id,conversation_id,job_id,kind,expected_version,due_at,state,lease_token,lease_expires_at,attempt_count)
    VALUES ($1,$2,$3,'reminder',2,clock_timestamp()-interval '1 minute','leased',$4,clock_timestamp()+interval '30 seconds',1)`,
  [lifecycleTenant, legacyLeasedId, randomUUID(), oldLeaseToken])
  const oldLeasedJobId = (await pool.query<{ job_id: string }>(
    'SELECT job_id FROM scheduled_jobs WHERE conversation_id=$1 AND kind=$2',
    [legacyLeasedId, 'reminder'])).rows[0]!.job_id
  // Simulate a legitimately cancelled reminder row on case 5; assignment must NEVER revive it.
  const preCancelledId = lcCases[4]!.conversation_id
  await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at,state,cancel_reason,completed_at)
    VALUES ($1,$2,$3,'reminder',2,clock_timestamp()-interval '1 minute','cancelled','stale',clock_timestamp())`,
  [lifecycleTenant, preCancelledId, randomUUID()])
  const unassignedSummary = (await lifecycleTick()).summary
  assert.equal(unassignedSummary.jobs_due_completed, 0)
  assert.equal(unassignedSummary.jobs_skipped, 0)
  const stillPending = (await pool.query(
    'SELECT state,cancel_reason,attempt_count FROM scheduled_jobs WHERE conversation_id=$1 AND kind=$2',
    [legacyPendingId, 'reminder'])).rows[0]
  assert.deepEqual(stillPending, { state: 'pending', cancel_reason: null, attempt_count: 0 })
  // Even a direct completeJob() on a leased unassigned live reminder releases it back to pending.
  await pool.query(`UPDATE scheduled_jobs SET state='leased',lease_token=gen_random_uuid(),
    lease_expires_at=clock_timestamp()+interval '30 seconds',attempt_count=1
    WHERE conversation_id=$1 AND kind='reminder'`, [legacyPendingId])
  const syntheticLease = (await pool.query<{ job_id: string; lease_token: string }>(
    'SELECT job_id,lease_token FROM scheduled_jobs WHERE conversation_id=$1 AND kind=$2',
    [legacyPendingId, 'reminder'])).rows[0]!
  assert.equal(await completeJob(lifecycleStore, {
    tenant: lifecycleTenant, scope: 'demo', id: legacyPendingId,
    job: syntheticLease.job_id, lease: syntheticLease.lease_token,
  }), false)
  const released = (await pool.query(
    'SELECT state,cancel_reason,attempt_count FROM scheduled_jobs WHERE conversation_id=$1 AND kind=$2',
    [legacyPendingId, 'reminder'])).rows[0]
  assert.deepEqual(released, { state: 'pending', cancel_reason: null, attempt_count: 0 })

  // Assign the batch while case 2's legacy pre-assignment lease remains outstanding.
  const lcAccess = createSandboxDesk(lifecycleStore, deskValidator({ control, request: lcReq, transport }))
  const lcApp = createApp(undefined, { enabled: false }, { origin, secure: true, store: { pool, config: shortCfg },
    sandboxDesk: { access: lcAccess, clients: createDemoClients(lcReq, transport) } })
  const lcStart = await lcAccess.start()
  assert(lcStart.kind === 'ready' && lcStart.token)
  assert.equal((await pool.query(`SELECT FROM messages m JOIN sandbox_cases f USING (tenant_id,conversation_id)
    JOIN sandbox_desks d USING (tenant_id,batch_id)
    WHERE f.batch_id=$1 AND m.sequence_no=1 AND m.actor='assistant'
      AND m.created_at BETWEEN d.expires_at-interval '30 minutes' AND d.expires_at`, [lcBatch])).rowCount, 6)
  // Attempting completion with the stale pre-assignment lease MUST fail with zero premature outbound message.
  assert.equal(await completeJob(lifecycleStore, {
    tenant: lifecycleTenant, scope: 'demo', id: legacyLeasedId,
    job: oldLeasedJobId, lease: oldLeaseToken,
  }), false)
  assert.equal((await pool.query(
    'SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor=$2',
    [legacyLeasedId, 'assistant'])).rows[0].n, 1)
  const assignedJobs = (await pool.query<{
    position: number; state: string; cancel_reason: string | null; attempt_count: number;
    has_lease: boolean; exact_offset: boolean; before_expiry: boolean
  }>(`SELECT f.position,j.state,j.cancel_reason,j.attempt_count,
      j.lease_token IS NOT NULL AS has_lease,
      j.due_at = (d.expires_at - interval '1800 seconds' + interval '5000 milliseconds') AS exact_offset,
      j.due_at < d.expires_at AS before_expiry
    FROM sandbox_cases f JOIN sandbox_desks d USING (tenant_id,batch_id)
    JOIN scheduled_jobs j USING (tenant_id,conversation_id)
    WHERE f.tenant_id=$1 AND f.batch_id=$2 ORDER BY f.position`,
  [lifecycleTenant, lcBatch])).rows
  assert.deepEqual(assignedJobs, [
    { position: 1, state: 'pending', cancel_reason: null, attempt_count: 0, has_lease: false, exact_offset: true, before_expiry: true },
    { position: 2, state: 'pending', cancel_reason: null, attempt_count: 0, has_lease: false, exact_offset: true, before_expiry: true },
    { position: 3, state: 'pending', cancel_reason: null, attempt_count: 0, has_lease: false, exact_offset: true, before_expiry: true },
    { position: 4, state: 'pending', cancel_reason: null, attempt_count: 0, has_lease: false, exact_offset: true, before_expiry: true },
    { position: 5, state: 'cancelled', cancel_reason: 'stale', attempt_count: 0, has_lease: false, exact_offset: false, before_expiry: true },
  ])
  // Repeated start/resume never creates duplicates or shifts scheduled due_at.
  const beforeResume = (await pool.query(
    'SELECT job_id,due_at::text FROM scheduled_jobs WHERE tenant_id=$1 ORDER BY job_id', [lifecycleTenant])).rows
  assert.equal((await lcAccess.start(lcStart.token)).kind, 'ready')
  assert.deepEqual((await pool.query(
    'SELECT job_id,due_at::text FROM scheduled_jobs WHERE tenant_id=$1 ORDER BY job_id', [lifecycleTenant])).rows, beforeResume)
  // scheduleReminder with reschedulePending never revives a legitimately cancelled job.
  assert.equal(await scheduleReminder(lifecycleStore,
    { tenant: lifecycleTenant, scope: 'demo', id: preCancelledId }, '2', { reschedulePending: true }), false)

  // Execute due reminder exactly once and verify silence handoff schedules & completes before expiry.
  const lcSilent = lcCases[0]!.conversation_id
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='reminder'`, [lcSilent])
  assert.equal((await lifecycleTick()).summary.jobs_due_completed, 1)
  assert.equal((await lifecycleTick()).summary.jobs_due_completed, 0)
  const handoffTiming = (await pool.query<{ exact_delay: boolean; before_expiry: boolean }>(
    `SELECT h.due_at = r.completed_at + interval '7000 milliseconds' AS exact_delay,
            h.due_at < d.expires_at AS before_expiry
     FROM sandbox_cases f JOIN sandbox_desks d USING (tenant_id,batch_id)
     JOIN scheduled_jobs r ON r.tenant_id=f.tenant_id AND r.conversation_id=f.conversation_id AND r.kind='reminder'
     JOIN scheduled_jobs h ON h.tenant_id=f.tenant_id AND h.conversation_id=f.conversation_id AND h.kind='silence_handoff'
     WHERE f.conversation_id=$1`, [lcSilent])).rows[0]!
  assert.deepEqual(handoffTiming, { exact_delay: true, before_expiry: true })
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='silence_handoff'`, [lcSilent])
  assert.equal((await lifecycleTick()).summary.jobs_due_completed, 1)
  assert.equal((await pool.query('SELECT owner FROM conversations WHERE conversation_id=$1', [lcSilent])).rows[0].owner, 'human')

  // STOP, reply, and takeover cancel applicable jobs on assigned connected desk cases.
  const lcHeaders = (id: string) => ({
    Origin: origin, 'Content-Type': 'application/json',
    Cookie: '__Host-ndr_sandbox=' + lcStart.token,
    'X-Review-Case': id, 'X-Customer-Conversation': id,
  })
  assert.equal((await lcApp.request('/api/demo/customer/stop', {
    method: 'POST', headers: lcHeaders(lcCases[1]!.conversation_id), body: JSON.stringify({ text: 'STOP' }),
  })).status, 204)
  assert.equal((await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE conversation_id=$1',
    [lcCases[1]!.conversation_id])).rows[0].cancel_reason, 'stop')
  assert.equal((await lcApp.request('/api/demo/customer/messages', {
    method: 'POST', headers: lcHeaders(lcCases[2]!.conversation_id), body: JSON.stringify({ text: 'Hello' }),
  })).status, 200)
  assert.equal((await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE conversation_id=$1',
    [lcCases[2]!.conversation_id])).rows[0].cancel_reason, 'reply')
  const lcVer = (await (await lcApp.request('/api/demo/ops/conversations/' + lcCases[3]!.conversation_id, {
    headers: { Origin: origin, Cookie: '__Host-ndr_sandbox=' + lcStart.token, 'X-Customer-Conversation': lcCases[0]!.conversation_id },
  })).json()).conversation.version
  assert.equal((await lcApp.request('/api/demo/ops/conversations/' + lcCases[3]!.conversation_id + '/takeover', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json',
      Cookie: '__Host-ndr_sandbox=' + lcStart.token, 'X-Customer-Conversation': lcCases[0]!.conversation_id },
    body: JSON.stringify({ expected_version: lcVer }),
  })).status, 200)
  assert.equal((await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE conversation_id=$1',
    [lcCases[3]!.conversation_id])).rows[0].cancel_reason, 'takeover')
  assert.equal(await claimJob(lifecycleStore, { tenant: lifecycleTenant, scope: 'demo' }), null)

  // Expiry during final reminder completion rolls back the message and completion atomically.
  const expBatch = randomUUID()
  assert.equal(await provisionDesk(lifecycleStore, expBatch, control, lcReq, transport), 'provisioned')
  const expStart = await lcAccess.start()
  assert(expStart.kind === 'ready' && expStart.token)
  const expCase = (await pool.query<{ conversation_id: string }>(
    'SELECT conversation_id FROM sandbox_cases WHERE tenant_id=$1 AND batch_id=$2 AND position=1',
    [lifecycleTenant, expBatch])).rows[0]!.conversation_id
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='reminder'`, [expCase])
  const expClaim = await claimJob(lifecycleStore, { tenant: lifecycleTenant, scope: 'demo' })
  assert(expClaim && expClaim.id === expCase)
  await pool.query(`CREATE FUNCTION expire_desk_mid_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE sandbox_desks SET expires_at=clock_timestamp()-interval '1 second'
      WHERE batch_id=(SELECT batch_id FROM sandbox_cases WHERE conversation_id=NEW.conversation_id);
      RETURN NEW;
    END $$;
    CREATE TRIGGER expire_desk_mid_completion AFTER INSERT ON messages FOR EACH ROW
      WHEN (NEW.sequence_no=2) EXECUTE FUNCTION expire_desk_mid_completion()`)
  try {
    await assert.rejects(completeJob(lifecycleStore, expClaim), /Job completion unavailable/)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1', [expCase])).rows[0].n, 1)
    assert.equal((await pool.query('SELECT state FROM scheduled_jobs WHERE job_id=$1', [expClaim.job])).rows[0].state, 'leased')
  } finally {
    await pool.query('DROP TRIGGER expire_desk_mid_completion ON messages; DROP FUNCTION expire_desk_mid_completion()')
  }
  // Once no trigger interferes, advancing eligibility delivers exactly one reminder and one handoff.
  assert.equal(await completeJob(lifecycleStore, expClaim), true)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1', [expCase])).rows[0].n, 2)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM scheduled_jobs WHERE conversation_id=$1', [expCase])).rows[0].n, 2)
  // Expiry during silence_handoff rolls back takeover and completion atomically.
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='silence_handoff'`, [expCase])
  const expHandoff = await claimJob(lifecycleStore, { tenant: lifecycleTenant, scope: 'demo' })
  assert(expHandoff && expHandoff.id === expCase)
  await pool.query(`CREATE FUNCTION expire_desk_on_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.kind='silence_handoff' AND NEW.state='completed' THEN
        UPDATE sandbox_desks SET expires_at=clock_timestamp()-interval '1 second'
        WHERE batch_id=(SELECT batch_id FROM sandbox_cases WHERE conversation_id=NEW.conversation_id);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER expire_desk_on_handoff AFTER UPDATE ON scheduled_jobs FOR EACH ROW
      EXECUTE FUNCTION expire_desk_on_handoff()`)
  try {
    await assert.rejects(completeJob(lifecycleStore, expHandoff), /Sandbox assignment expired/)
    assert.equal((await pool.query('SELECT owner FROM conversations WHERE conversation_id=$1', [expCase])).rows[0].owner, 'bot')
    assert.equal((await pool.query('SELECT state FROM scheduled_jobs WHERE job_id=$1', [expHandoff.job])).rows[0].state, 'leased')
  } finally {
    await pool.query('DROP TRIGGER expire_desk_on_handoff ON scheduled_jobs; DROP FUNCTION expire_desk_on_handoff()')
  }
  assert.equal(await lcAccess.end(expStart.token, expStart.exercise.id), true)
  assert.equal(await lcAccess.end(lcStart.token, lcStart.exercise.id), true)
  assert.equal(await retireExpiredDesk(lifecycleStore), true)
  assert.equal(await retireExpiredDesk(lifecycleStore), true)

  stage('sandbox_desk_deadline_and_contention')
  // Native PostgreSQL check: held row/tenant lock forces budgeted claimNextJob and
  // completeJob/verifyTenantBinding to abort within deadline and return connections cleanly.
  const contendBatch = randomUUID()
  assert.equal(await provisionDesk(lifecycleStore, contendBatch, control, lcReq, transport), 'provisioned')
  const contendStart = await lcAccess.start()
  assert(contendStart.kind === 'ready' && contendStart.token)
  const contendCase = (await pool.query<{ conversation_id: string }>(
    'SELECT conversation_id FROM sandbox_cases WHERE tenant_id=$1 AND batch_id=$2 AND position=1',
    [lifecycleTenant, contendBatch])).rows[0]!.conversation_id
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='reminder'`, [contendCase])
  const contendClaim = await claimJob(lifecycleStore, { tenant: lifecycleTenant, scope: 'demo' })
  assert(contendClaim && contendClaim.id === contendCase)
  const locker = await pool.connect()
  try {
    await locker.query('BEGIN')
    await locker.query('SELECT 1 FROM tenants WHERE tenant_id=$1 FOR UPDATE', [lifecycleTenant])
    const shortAc = new AbortController()
    const shortDl = Date.now() + 200
    const tightStore = {
      ...lifecycleStore,
      signal: shortAc.signal,
      budget: { signal: shortAc.signal, deadlineMs: shortDl, remainingMs: () => shortDl - Date.now() },
    }
    // completeJob waits on tenant lock and must fail cleanly within the tight deadline.
    await assert.rejects(completeJob(tightStore, contendClaim), /Database deadline exceeded|lock timeout/i)
    // Concurrent cancellation: STOP executes under the lock while reminder claim stays leased.
    await locker.query(`UPDATE scheduled_jobs SET state='cancelled',cancel_reason='stop',
      lease_token=NULL,lease_expires_at=NULL,completed_at=clock_timestamp()
      WHERE job_id=$1`, [contendClaim.job])
    await locker.query('COMMIT')
  } catch (error) {
    await locker.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    locker.release()
  }
  assert.equal(await completeJob(lifecycleStore, contendClaim), false)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1', [contendCase])).rows[0].n, 1)
  assert.equal(await lcAccess.end(contendStart.token, contendStart.exercise.id), true)
  assert.equal(await retireExpiredDesk(lifecycleStore), true)
  assert.equal(pool.waitingCount, 0)

  // Verify claimNextJob respects an active transaction budget when locking a contended job row.
  const contendBatch2 = randomUUID()
  assert.equal(await provisionDesk(lifecycleStore, contendBatch2, control, lcReq, transport), 'provisioned')
  const contendStart2 = await lcAccess.start()
  assert(contendStart2.kind === 'ready' && contendStart2.token)
  const contendCase2 = (await pool.query<{ conversation_id: string }>(
    'SELECT conversation_id FROM sandbox_cases WHERE tenant_id=$1 AND batch_id=$2 AND position=1',
    [lifecycleTenant, contendBatch2])).rows[0]!.conversation_id
  await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
    WHERE conversation_id=$1 AND kind='reminder'`, [contendCase2])
  const tickAc = new AbortController()
  const tickDl = Date.now() + 2000
  const tickResult = await runDemoAutomationTick({
    ...lifecycleStore,
    signal: tickAc.signal,
    budget: { signal: tickAc.signal, deadlineMs: tickDl, remainingMs: () => tickDl - Date.now() },
  }, { tenant: lifecycleTenant, credentialFingerprint: lifecycleFp }, { mode: 'configured' })
  assert.equal(tickResult.summary.jobs_due_completed, 1)
  assert.equal(await lcAccess.end(contendStart2.token, contendStart2.exercise.id), true)
  assert.equal(await retireExpiredDesk(lifecycleStore), true)

  stage('sandbox_desk_preflight_privileges')
  // Verify migration 015 privilege preflight detects forbidden column-level INSERT/UPDATE grants.
  const roleCaps = (await pool.query<{ rolsuper: boolean; rolcreaterole: boolean }>(
    'SELECT rolsuper,rolcreaterole FROM pg_roles WHERE rolname=current_user',
  )).rows[0]
  if (!roleCaps?.rolsuper && !roleCaps?.rolcreaterole) {
    console.warn(JSON.stringify({ stage: 'sandbox_desk_preflight_privileges', skipped: true, reason: 'role_management_unavailable' }))
  } else {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const rtRole = 'ndr_pf_rt_' + suffix
    const provRole = 'ndr_pf_pv_' + suffix
    const schemaName = (await pool.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s
    await pool.query(`CREATE ROLE ${rtRole} NOLOGIN; CREATE ROLE ${provRole} NOLOGIN`)
    if (!roleCaps.rolsuper) {
      await pool.query(`GRANT ${rtRole}, ${provRole} TO CURRENT_USER WITH SET TRUE`)
    }
    try {
      await pool.query(`GRANT USAGE ON SCHEMA ${schemaName} TO ${rtRole}, ${provRole}`)
      await pool.query(`GRANT SELECT (tenant_id,batch_id,created_at,ready_at,token_digest,operator_id,expires_at,ended_at,retired_at,writes,recent,reset_at,inventory_seal,check_until) ON sandbox_desks TO ${rtRole}`)
      await pool.query(`GRANT UPDATE (token_digest,operator_id,expires_at,ended_at,retired_at,writes,recent,reset_at,check_until) ON sandbox_desks TO ${rtRole}`)
      await pool.query(`GRANT SELECT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref) ON sandbox_cases TO ${rtRole}`)
      await pool.query(`GRANT EXECUTE ON FUNCTION guard_sandbox_assignment() TO ${rtRole}`)
      await pool.query(`GRANT EXECUTE ON FUNCTION reserve_tms_attempt(bytea,integer) TO ${rtRole}, ${provRole}`)
      await pool.query(`GRANT SELECT (quota_ref,attempt_times,cooldown_until_ms), INSERT (quota_ref,cooldown_until_ms), UPDATE (attempt_times,cooldown_until_ms,updated_at) ON tms_rate_limits TO ${rtRole}, ${provRole}`)
      await pool.query(`GRANT SELECT (tenant_id,batch_id,created_at,ready_at,token_digest,ended_at,retired_at,inventory_seal,check_until), INSERT (tenant_id,batch_id), UPDATE (ready_at,inventory_seal) ON sandbox_desks TO ${provRole}`)
      await pool.query(`GRANT SELECT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref), INSERT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref) ON sandbox_cases TO ${provRole}`)
      const checkRt = () => inTransaction(pool, async db => {
        await db.query(`SET LOCAL ROLE ${rtRole}`)
        return (await db.query<{ check_name: string; allowed: boolean }>(`
          SELECT check_name, allowed FROM (VALUES
            ('rt_desks_insert_denied', NOT has_any_column_privilege('sandbox_desks','INSERT')),
            ('rt_desks_update_ready_at_denied', NOT has_column_privilege('sandbox_desks','ready_at','UPDATE')),
            ('rt_cases_update_denied', NOT has_any_column_privilege('sandbox_cases','UPDATE')),
            ('rt_guard_invoker', EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef)),
            ('rt_quota_exec', has_function_privilege('reserve_tms_attempt(bytea,integer)','EXECUTE'))
          ) AS checks(check_name, allowed)`)).rows
      })
      const checkProv = () => inTransaction(pool, async db => {
        await db.query(`SET LOCAL ROLE ${provRole}`)
        return (await db.query<{ check_name: string; allowed: boolean }>(`
          SELECT check_name, allowed FROM (VALUES
            ('pv_desks_insert_ready_at_denied', NOT has_column_privilege('sandbox_desks','ready_at','INSERT')),
            ('pv_desks_update_token_denied', NOT has_column_privilege('sandbox_desks','token_digest','UPDATE')),
            ('pv_cases_update_denied', NOT has_any_column_privilege('sandbox_cases','UPDATE')),
            ('pv_quota_exec', has_function_privilege('reserve_tms_attempt(bytea,integer)','EXECUTE'))
          ) AS checks(check_name, allowed)`)).rows
      })
      assert((await checkRt()).every(r => r.allowed))
      assert((await checkProv()).every(r => r.allowed))
      // Forbidden column-level grants MUST fail has_any_column_privilege / has_column_privilege checks
      // even though table-level has_table_privilege returns false.
      await pool.query(`GRANT INSERT (batch_id), UPDATE (ready_at) ON sandbox_desks TO ${rtRole}`)
      await pool.query(`GRANT UPDATE (position) ON sandbox_cases TO ${provRole}`)
      const rtAfter = Object.fromEntries((await checkRt()).map(r => [r.check_name, r.allowed]))
      const pvAfter = Object.fromEntries((await checkProv()).map(r => [r.check_name, r.allowed]))
      assert.equal(rtAfter.rt_desks_insert_denied, false)
      assert.equal(rtAfter.rt_desks_update_ready_at_denied, false)
      assert.equal(pvAfter.pv_cases_update_denied, false)
    } finally {
      await pool.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schemaName} FROM ${rtRole}, ${provRole};
        REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ${schemaName} FROM ${rtRole}, ${provRole};
        REVOKE USAGE ON SCHEMA ${schemaName} FROM ${rtRole}, ${provRole};
        ${roleCaps.rolsuper ? '' : `REVOKE ${rtRole}, ${provRole} FROM CURRENT_USER;`}
        DROP ROLE IF EXISTS ${rtRole}, ${provRole}`)
    }
  }

  stage('sandbox_desk_staff')
  expireBeforeDispatch = undefined
  const tenant = 'staff-synthetic-' + randomUUID()
  const credentialFingerprint = config.digest('tenant', control)
  const staffStore = { ...store, demoCredential: { tenant, apiKey: control } }
  const recordsForStaff = Array.from({ length: 9 }, (_, i) => ({
    ndrId: 'staff-ndr-' + i, awb: 'STAFF' + i, reasonCode: 'CUSTOMER_NOT_REACHABLE',
    brand: 'More', status: 'open', preferredLanguage: 'en', attemptedAt: new Date().toISOString(),
    customer: config.digest('customer', tenant, String(i === 8 ? 7 : i)),
  }))
  await inTransaction(pool, async db => {
    await bindTenant(db, { tenant, scope: 'demo' }, credentialFingerprint)
    assert.equal(await ingestNdrRecords(db, config, tenant, recordsForStaff), 9)
  })
  for (const item of recordsForStaff) {
    shipments.set(item.awb, { awb: item.awb, status: 'ndr', timeline: [], opted_out: false })
    assert.equal(await openDemoConversation(staffStore, { tenant, credentialFingerprint }, item.ndrId), 'created')
  }
  const staffIds = (await pool.query('SELECT conversation_id FROM conversations WHERE tenant_id=$1 ORDER BY ndr_id',
    [tenant])).rows.map(row => row.conversation_id)
  const login = 'staff' + randomUUID()
  const password = randomUUID()
  const operatorId = await provisionOperator(pool, tenant, login, password)
  const auth = operatorAuth(staffStore)
  const session = await auth.login(login, password)
  assert(session.kind === 'issued')
  const staffApp = (sandboxOperatorId?: string) => createApp(undefined, { enabled: false }, {
    origin, secure: true, store: staffStore, automatedCustomerTurns: true, sandboxOperatorId,
    demoClients: createDemoClients(request, transport),
  })
  const server = staffApp(operatorId)
  const staffCall = (id: string, text?: string, path = 'sandbox-chat/messages', service = server,
    cookie = '__Host-ndr_operator=' + session.token) => service.request('/api/ops/' + path, {
      method: text ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json',
        Cookie: cookie, 'X-Customer-Conversation': id }, body: text ? JSON.stringify({ text }) : undefined,
    })
  for (const id of staffIds) {
    const detail = await (await staffCall(id, undefined, 'conversations/' + id)).json()
    assert.equal(detail.conversation.permissions.can_open_sandbox_chat, true)
    const history = await (await staffCall(id)).json()
    assert.equal(history.conversation_id, id)
    assert.equal(history.messages.length, 1)
  }
  const id = staffIds[6]
  assert.equal((await staffCall(a.id)).status, 401)
  assert.equal((await staffCall(id, undefined, undefined, staffApp())).status, 404)
  assert.equal((await staffCall(id, undefined, undefined, staffApp(randomUUID()))).status, 401)
  assert.equal((await staffCall(id, undefined, undefined, server, a.cookie)).status, 401)
  assert.equal((await staffCall(id, 'Monday morning')).status, 200)
  assert.equal(writes.length, 6)
  assert.equal((await staffCall(id, 'Yes, Monday morning')).status, 200)
  assert.equal(writes[6], 'STAFF6/reattempt')
  const result = await (await staffCall(id, undefined, 'sandbox-chat/messages?after_seq=1')).json()
  assert.equal(result.state, 'closed')
  assert.match(result.messages.at(-1).text, /booked/)
  assert.equal((await (await staffCall(staffIds[0])).json()).messages.length, 1)
  assert.equal((await staffCall(staffIds[7], 'STOP: no further messages', 'sandbox-chat/stop')).status, 204)
  for (const linked of staffIds.slice(7)) assert.equal((await staffCall(linked)).status, 401)
  assert.equal((await pool.query("SELECT FROM actions WHERE tenant_id=$1 AND kind='opt_out'", [tenant])).rowCount, 2)
  assert.equal((await pool.query('SELECT FROM browser_customer_sessions WHERE tenant_id=$1', [tenant])).rowCount, 0)
  assert.equal((await staffCall(staffIds[0], 'Monday evening')).status, 200)
  const beforeLogout = writes.length
  expireBeforeDispatch = () => auth.logout(session.token)
  await staffCall(staffIds[0], 'Yes, Monday evening')
  assert.equal(writes.length, beforeLogout)
  assert.equal((await staffCall(staffIds[0])).status, 401)
  stage('persistent_operator_access')
  await persistentOperatorChecks(pool)
  stage('sandbox_desk_passed')
}

// Uses the real HTTP/session, polling and opening paths in the disposable test schema.
export async function persistentOperatorChecks(pool: Pool) {
  const origin = 'https://synthetic.invalid'
  const tenant = 'review-' + randomUUID()
  const apiKey = randomUUID()
  const env = {
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BROWSER_AUTH_ORIGIN: origin, DATABASE_URL: 'postgresql://unused@127.0.0.1/rescue_test',
    DEMO_CHAT_ENABLED: 'true', DEMO_TMS_ENABLED: 'true', TMS_DEMO_TENANT_ID: tenant, TMS_API_KEY: apiKey,
  }
  const config = persistenceConfig(env)
  const reliability = createTmsReliability({ limiter: {
    tryAcquire() { return { kind: 'admitted' } }, imposeCooldown() {},
  } })
  async function poll(target: string, key: string, awb: string) {
    const scan = await scanOpenNdrs(pool, { tenant: target, apiKey: key, config, reliability, maxPages: 1,
      fetch: async () => Response.json({ page: 1, next_page: null, data: [{
        ndr_id: 'ndr-' + awb, awb, brand: 'Review', attempted_at: '2026-01-01T00:00:00Z',
        reason_code: 'CUSTOMER_NOT_REACHABLE', customer: { phone: '9812345678', preferred_language: 'en' },
      }] }),
    })
    assert.equal(scan.status, 'complete')
    const binding = { tenant: target, credentialFingerprint: config.digest('tenant', key) }
    await runDemoAutomationTick({ pool, config }, binding, { mode: 'configured' })
    const { rows } = await pool.query<{ id: string }>(
      'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2', [target, 'ndr-' + awb])
    assert.equal(rows.length, 1)
    return rows[0]!.id
  }
  const id = await poll(tenant, apiKey, 'REVIEW1')
  const foreign = await poll('other-' + randomUUID(), randomUUID(), 'REVIEW1')
  async function account(username: string) {
    const password = randomUUID()
    const operatorId = await provisionOperator(pool, tenant, username, password)
    return { operatorId, credentials: { username, password } }
  }
  const a = await account('review.operator1')
  const b = await account('review.operator2')
  const third = await account('review.other')
  const browser = configuredBrowserAuth({ ...env, SANDBOX_CHAT_OPERATOR_IDS: [a.operatorId, b.operatorId].join(',') })!
  await browser.store.pool.end()
  const makeApp = (key: string) => createApp(undefined, { enabled: false }, {
    ...browser, store: { ...browser.store, pool, demoCredential: { tenant, apiKey: key } },
    demoClients: createDemoClients(async () => { throw Error('Unexpected provider call') }, reliability),
  })
  const app = makeApp(apiKey)
  assert.deepEqual(await (await app.request('/api/demo/config')).json(), { enabled: false })
  const call = (cookie: string, path: string, body?: object, target = id) => app.request('/api/ops/' + path, {
    method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: origin,
      'Content-Type': 'application/json', 'X-Customer-Conversation': target },
    body: body ? JSON.stringify(body) : undefined,
  })
  const chat = 'sandbox-chat/messages'
  const detail = 'conversations/' + id
  async function login(operator: typeof a) {
    const response = await call('', 'auth/login', operator.credentials)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { tenant_id: tenant, operator_id: operator.operatorId })
    const cookie = response.headers.get('set-cookie')?.split(';')[0]
    assert(cookie)
    return cookie
  }
  // Isolate these attempts from prior tests in this disposable schema.
  await pool.query('UPDATE browser_login_limits SET reset_at=clock_timestamp()')
  const other = await login(third)
  assert.equal((await (await call(other, detail)).json()).conversation.permissions.can_open_sandbox_chat, undefined)
  assert.equal((await call(other, chat)).status, 401)
  assert.equal((await call(other, chat, { text: 'STOP' })).status, 401)
  async function reenter(operator: typeof a, cookie: string) {
    assert.equal((await (await call(cookie, detail)).json()).conversation.permissions.can_open_sandbox_chat, true)
    const history = await (await call(cookie, chat)).json()
    assert.equal(history.conversation_id, id)
    assert.equal(history.messages.length, 1)
    assert.equal((await call(cookie, chat, undefined, foreign)).status, 401)
    assert.equal((await call(cookie, chat, { text: 'STOP' }, foreign)).status, 401)
    assert.equal((await call(cookie, 'auth/logout', {})).status, 204)
    assert.equal((await call(cookie, chat)).status, 401)
    assert.equal((await call(cookie, chat, { text: 'STOP' })).status, 401)
    const next = await login(operator)
    assert.deepEqual(await (await call(next, chat)).json(), history)
    return next
  }
  let first = await login(a)
  let second = await login(b)
  for (let cycle = 0; cycle < 2; cycle++) {
    // Simulate a new five-minute window even when both names hash to one throttle bucket.
    if (cycle) await pool.query('UPDATE browser_login_limits SET reset_at=clock_timestamp()')
    first = await reenter(a, first)
    second = await reenter(b, second)
  }
  const mismatch = await makeApp(randomUUID()).request('/api/ops/' + chat, {
    headers: { Cookie: first, 'X-Customer-Conversation': id },
  })
  assert.equal(mismatch.status, 401)
  await pool.query('UPDATE browser_operators SET disabled_at=clock_timestamp() WHERE operator_id=$1', [b.operatorId])
  assert.equal((await call(second, chat)).status, 401)
  assert.equal((await call(first, chat)).status, 200)
  await pool.query('UPDATE browser_operators SET disabled_at=NULL WHERE operator_id=$1', [b.operatorId])
  const incoming = await poll(tenant, apiKey, 'REVIEW2')
  for (const cookie of [first, second]) {
    assert.equal((await (await call(cookie, chat, undefined, incoming)).json()).conversation_id, incoming)
    assert.equal((await (await call(cookie, 'metrics')).json()).total_cases, 2)
  }
  const version = (await (await call(first, detail)).json()).conversation.version
  const takeover = await call(first, detail + '/takeover', { expected_version: version })
  assert.equal(takeover.status, 200)
  const expected_version = (await takeover.json()).conversation.version
  const reply = { mode: 'template', template_id: 'checking_status', language: 'en', expected_version }
  assert.equal((await call(second, detail + '/takeover', { expected_version })).status, 409)
  assert.equal((await call(second, detail + '/messages', reply)).status, 403)
  assert.equal((await call(first, detail + '/messages', reply)).status, 201)
  assert.equal((await (await call(second, chat)).json()).messages.at(-1).sender, 'human')
  assert.equal((await call(second, chat, { text: 'Thanks' })).status, 200)
  assert.equal((await (await call(first, detail + '/timeline')).json()).events.at(-1).event_type, 'message_received')
  await pool.query('UPDATE browser_operator_sessions SET expires_at=clock_timestamp() WHERE operator_id=$1', [b.operatorId])
  assert.equal((await call(second, chat)).status, 401)
  assert.equal((await call(second, chat, { text: 'STOP' })).status, 401)
  await pool.query('UPDATE conversations SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [incoming])
  assert.equal((await call(first, chat, undefined, incoming)).status, 401)
  await pool.query('UPDATE conversations SET revoked_at=NULL WHERE conversation_id=$1', [incoming])
  assert.equal((await call(first, 'sandbox-chat/stop', { text: 'STOP' })).status, 204)
  assert.equal((await call(first, chat, undefined, incoming)).status, 401)
  const closed = (await (await call(first, detail)).json()).conversation
  assert.equal(closed.suppressed, true)
  const denied = await call(first, detail + '/messages', { ...reply, expected_version: closed.version })
  assert.equal(denied.status, 409)
  assert.equal((await denied.json()).error, 'suppressed')
  assert.equal((await pool.query("SELECT FROM scheduled_jobs WHERE tenant_id=$1 AND state IN ('pending','leased')",
    [tenant])).rowCount, 0)
}
