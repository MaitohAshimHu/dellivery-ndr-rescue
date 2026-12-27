import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { PoolConfig } from 'pg'
import { createApp } from '../server/app.ts'
import { createDemoClients, createEvaluatorRuntime } from '../server/eval.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { createPublicDemo, exerciseCapacity } from '../server/persistence/public-demo.ts'
import type { Store } from '../server/persistence/records.ts'
import { deliveryWindow } from '../server/window.ts'

const origin = 'https://example.invalid'
type Visitor = { cookie: string; id: string; selected?: string }

export async function publicDemoChecks(options: PoolConfig, store: Store, stage: (name: string) => void, normal: Visitor) {
  stage('public_demo_start')
  const demo = createPublicDemo(options, store.config)
  const db = demo.store.pool
  let attempts = 0
  const request = async () => { attempts++; throw Error() }
  const demoClients = createDemoClients(request, createTmsReliability())
  const app = createApp(undefined, { enabled: true }, {
    origin, secure: true, store, publicDemo: demo, demoClients, automatedCustomerTurns: true,
  })
  function call(path: string, visitor?: Visitor, body?: object, source = origin) {
    return app.request('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Origin: source,
        ...(visitor?.selected ? { 'X-Review-Case': visitor.selected } : {}),
        ...(visitor ? { Cookie: visitor.cookie, 'X-Customer-Conversation': visitor.id } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
  }
  async function start(): Promise<Visitor> {
    const response = await call('demo/start', undefined, {})
    assert.equal(response.status, 200)
    const value = response.headers.get('set-cookie')!
    assert(value.startsWith('__Host-ndr_demo=') && value.includes('Secure') && value.includes('HttpOnly')
      && value.includes('SameSite=Strict') && value.includes('Max-Age=1800') && !value.includes('Domain='))
    const { conversation_id: id } = await response.json()
    return { cookie: value.split(';')[0]!, id }
  }
  const history = 'demo/customer/messages'
  const desk = 'demo/ops/conversations'
  const metrics = 'demo/ops/metrics'
  const end = (who: Visitor) => call('demo/end', who, {})
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM tenants) AS tenants,
    (SELECT count(*)::int FROM conversations) AS cases,
    (SELECT count(*)::int FROM actions) AS actions,
    (SELECT count(*)::int FROM scheduled_jobs) AS jobs`)).rows[0]
  try {
    assert.deepEqual(await (await call('demo/config')).json(), { enabled: true })
    assert.equal((await call('demo/session')).status, 401)
    assert.equal((await call('demo/start', undefined, {}, 'https://foreign.invalid')).status, 403)
    assert.equal((await call('demo/start?tenant=other', undefined, {})).status, 400)
    assert.equal((await call('demo/start', undefined, { awb: 'SAMPLE001' })).status, 400)
    assert.equal(db.totalCount, 0)
    const [a, b] = await Promise.all([start(), start()])
    assert(a.id !== b.id && a.cookie !== b.cookie)
    const resumptions = await Promise.all([call('demo/start', a, {}), call('demo/start', a, {})])
    for (const response of resumptions) assert.equal((await response.json()).conversation_id, a.id)
    assert.deepEqual(await counts(), { tenants: 2, cases: 12, actions: 0, jobs: 0 })
    assert.equal((await store.pool.query("SELECT FROM tenants WHERE tenant_id LIKE 'demo-public-%'")).rowCount, 0)
    stage('public_demo_binding')
    const combined = { ...a, cookie: normal.cookie + '; ' + a.cookie }
    assert.equal((await call(metrics, normal)).status, 401)
    assert.equal((await call(history, normal)).status, 401)
    assert.equal((await (await call('customer/auth/session', combined)).json()).conversation_id, normal.id)
    assert.equal((await (await call('ops/metrics', combined)).json()).total_cases, 1)
    assert.equal((await (await call(metrics, combined)).json()).total_cases, 6)
    assert.equal((await call(desk + '/' + normal.id, combined)).status, 404)
    assert.equal((await call('ops/conversations/' + a.id, combined)).status, 404)
    for (const path of [history, metrics, desk, desk + '/' + b.id]) {
      assert.equal((await call(path, { ...a, id: b.id })).status, 401)
      assert.equal((await call(path, { ...a, cookie: a.cookie + '; ' + b.cookie })).status, 401)
    }
    for (const path of ['ops/auth/session', 'customer/auth/session', 'ops/metrics', 'customer/messages']) {
      assert.equal((await call(path, a)).status, 401)
    }
    for (const path of ['demo/customer/auth/exchange', 'demo/ops/auth/login', 'demo/grant']) {
      assert.equal((await call(path, a, {})).status, 404)
    }
    for (const suffix of ['', '/messages', '/timeline']) {
      assert.equal((await call(desk + '/' + b.id + suffix, a)).status, 404)
    }
    assert.equal((await call(desk + '/' + b.id + '/takeover', a, { expected_version: '2' })).status, 404)
    assert.equal((await call(desk + '/' + b.id + '/messages', a,
      { expected_version: '2', mode: 'text', text: 'Test' })).status, 404)
    assert.equal((await call(history, a, { text: 'Hello' }, 'https://foreign.invalid')).status, 403)
    assert.equal((await call(history, { ...b, id: a.id }, { text: 'STOP' })).status, 401)
    assert.equal((await end({ ...b, id: a.id })).status, 401)
    const snapshot = await (await call(metrics, a)).json()
    assert.equal(snapshot.total_cases, 6)
    assert.equal(snapshot.provisionally_rescued_cases, 0)
    assert.equal((await (await call(desk + '?queue=unassigned_handoffs', a)).json()).conversations.length, 1)
    const chat = async (who: Visitor) => (await call(history, who)).json()
    assert.equal((await chat(a)).shipment.awb, 'SAMPLE001')
    stage('public_demo_provider_isolation')
    // Exercise the shared service even with real dispatch code and a model spy injected.
    const { rows: fixtures } = await db.query<{ tenant: string; id: string; awb: string }>(`
      SELECT tenant_id AS tenant, conversation_id AS id, awb FROM conversations JOIN ndr_events USING (tenant_id,ndr_id)
      WHERE tenant_id=(SELECT tenant_id FROM conversations WHERE conversation_id=$1) ORDER BY awb`, [a.id])
    assert.equal(fixtures.length, 6)
    const select = (i: number) => ({ ...a, id: fixtures[i]!.id, selected: fixtures[i]!.id })
    const languages = ['en', 'hi', 'ta', 'hinglish', 'en', 'en']
    for (const [i, item] of fixtures.entries()) {
      const result = await chat(select(i))
      assert.equal(result.shipment.awb, 'SAMPLE00' + (i + 1))
      assert.equal(result.language, languages[i])
      assert.equal(result.conversation_id, item.id)
      assert.equal(result.support, i === 5 ? 'waiting' : 'automated')
      assert.equal(result.messages.length, 1)
      assert.equal(result.messages[0].sender, 'assistant')
    }
    assert.equal(snapshot.contacted_cases, 6)
    assert.equal(snapshot.resolved_cases, 0)
    assert.equal(snapshot.outreach_30m.numerator, 6)
    for (const invalid of [{ ...select(1), id: a.id }, { ...select(2), selected: fixtures[3]!.id },
      { ...select(1), cookie: b.cookie }, { ...select(1), cookie: normal.cookie },
      { cookie: a.cookie, id: fixtures[1]!.id }, { ...select(2), cookie: '' }]) {
      assert.equal((await call(history, invalid)).status, 401)
      assert.equal((await call(history, invalid, { text: 'Wrong tab' })).status, 401)
      assert.equal((await call('demo/customer/stop', invalid, { text: 'STOP' })).status, 401)
    }
    assert.equal((await call(history, { ...select(1), selected: 'SAMPLE002' })).status, 400)
    assert.equal((await call(history, select(5), { text: 'Is support there?' })).status, 200)
    assert.equal((await chat(select(5))).messages.at(-1).sender, 'customer')
    assert.equal((await call(history, select(3), { text: 'agent' })).status, 200)
    assert.equal((await chat(select(3))).support, 'waiting')
    assert.equal((await chat(select(1))).messages.length, 1)
    assert.equal((await chat(a)).messages.length, 1)
    const runtime = createEvaluatorRuntime({ ...demo.store,
      demoCredential: { tenant: fixtures[0]!.tenant, apiKey: randomUUID() },
      businessClock: () => new Date('2026-12-26T18:57:00+05:30'),
    }, request, createTmsReliability(), { suggest: async () => { attempts++; return undefined } })
    async function injected(index: number, text: string) {
      const { id, tenant } = fixtures[index]!
      return runtime.service.turn({ tenant, id, scope: 'demo' }, text,
        { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000 })
    }
    await injected(0, 'today morning or evening')
    const say = async (text: string) => {
      const result = await injected(0, text)
      assert('messages' in result)
      return result.messages.map(m => m.text).join('')
    }
    assert.match(await say('Why was my delivery unsuccessful?'), /couldn’t reach you/)
    assert.match(await say('Can you deliver on Monday morning?'), /confirm 2026-12-28.*morning/)
    assert.match(await say('Actually Monday evening would be better.'), /confirm 2026-12-28.*evening/)
    assert.match(await say('Yes, Monday evening.'), /Booking is currently unavailable/)
    assert.equal((await counts()).actions, 0)
    assert.equal(attempts, 0)
    await injected(1, '12 Demo Road, near Test Park, Delhi, 110001')
    await injected(2, 'Switch to prepaid')
    await injected(2, 'confirm prepaid #1')
    await injected(2, 'return to origin')
    await injected(2, 'STOP')
    for (const [input, response] of [
      ['I never ordered this product.', /household/],
      ['No, nobody in my family ordered it either.', /seller/],
      ['I want to return it.', /haven’t changed or returned/],
    ] as const) {
      const result = await injected(4, input)
      assert('messages' in result)
      assert.match(result.messages[0]!.text, response)
    }
    await injected(4, 'return to sender')
    await injected(4, 'confirm return #1')
    assert.equal((await call(history, select(2))).status, 401)
    assert.equal((await chat(select(1))).shipment.awb, 'SAMPLE002')
    assert.equal(attempts, 0)
    stage('public_demo_scheduling')
    async function send(text: string) {
      const result = await call(history, a, { text })
      assert.equal(result.status, 200)
      return (await result.json()).messages.map((m: { text: string }) => m.text).join('')
    }
    for (const [language, code] of [['हिंदी', 'hi'], ['தமிழ்', 'ta'], ['Hinglish', 'hinglish'], ['English', 'en']] as const) {
      await send(language)
      assert.equal((await chat(a)).language, code)
    }
    const date = deliveryWindow(new Date()).slice(1).find(day => day.eligible)!.date
    assert.match(await send(date + ' morning'), /confirm.*morning/i)
    assert.match(await send('evening'), /confirm.*evening/i)
    assert.match(await send('confirm ' + date + ' morning'), /evening/i)
    assert.match(await send('confirm ' + date + ' evening'), /unavailable/i)
    assert.equal((await chat(b)).messages.length, 1)
    stage('public_demo_takeover_stop')
    const path = desk + '/' + a.id
    const version = async () => (await (await call(path, a)).json()).conversation.version
    assert.equal((await call(path + '/takeover', a, { expected_version: await version() })).status, 200)
    assert.equal(await send('Tomorrow morning'), '')
    const reply = async (text: string) => call(path + '/messages', a, { expected_version: await version(), mode: 'text', text })
    assert.equal((await reply('How can I help?')).status, 201)
    assert.equal((await chat(a)).messages.at(-1).text, 'How can I help?')
    assert.equal((await call('demo/customer/stop', a, { text: 'STOP' })).status, 204)
    assert.equal((await call(history, a)).status, 401)
    assert.equal((await call(history, select(5))).status, 200)
    assert.equal((await reply('Hello')).status, 409)
    assert((await (await call(path + '/timeline', a)).json()).events
      .some((e: { event_type: string }) => e.event_type === 'outreach_suppressed'))
    assert.equal((await (await call(metrics, b)).json()).pending_cases, 6)
    assert.deepEqual(await counts(), { tenants: 2, cases: 12, actions: 0, jobs: 0 })
    assert.equal(attempts, 0)
    stage('public_demo_rate_and_expiration')
    for (let i = 0; i < 20; i++) assert.equal((await call(history, b, { text: 'hello' })).status, 200)
    assert.equal((await call(history, b, { text: 'hello' })).status, 429)
    assert.equal((await call('demo/customer/stop', b, { text: 'STOP' })).status, 204)
    assert.equal((await end(combined)).status, 204)
    assert.equal((await call('customer/auth/session', normal)).status, 200)
    assert.equal((await call('ops/auth/session', normal)).status, 200)
    assert.equal((await call(metrics, a)).status, 401)
    const fresh = await start()
    assert(fresh.id !== a.id)
    assert.equal((await call(history, { ...select(5), cookie: fresh.cookie }, { text: 'Stale' })).status, 401)
    assert.equal((await chat(fresh)).messages.length, 1)
    assert.equal((await call(history, { ...fresh, id: a.id }, { text: 'STOP' })).status, 401)
    await db.query('UPDATE tenants SET credential_fingerprint=$1 WHERE tenant_id IN (SELECT tenant_id FROM conversations WHERE conversation_id=$2)',
      [Buffer.alloc(32), b.id])
    assert.equal((await call(metrics, b)).status, 401)
    await db.query("UPDATE browser_customer_sessions SET expires_at=now()-interval '1 second'")
    assert.equal((await call('demo/session', fresh)).status, 401)
    assert.equal((await call(history, fresh, { text: 'Hello' })).status, 401)
    stage('public_demo_capacity_restart')
    const visitors = await Promise.all(Array.from({ length: exerciseCapacity }, start))
    assert.equal(new Set(visitors.map(v => v.id)).size, exerciseCapacity)
    assert.equal((await call('demo/start', undefined, {})).status, 503)
    assert.equal((await call('demo/start', visitors[0], {})).status, 200)
    assert.equal((await end(visitors[0]!)).status, 204)
    const replacement = await start()
    assert.deepEqual(await counts(), { tenants: exerciseCapacity, cases: 6 * exerciseCapacity, actions: 0, jobs: 0 })
    for (let i = 0; i < 4; i++) {
      await end(visitors[i + 1]!)
      await start()
    }
    await end(visitors[5]!)
    assert.equal((await call('demo/start', undefined, {})).status, 429)
    const connection = await db.connect()
    connection.release(true)
    assert.equal((await call('demo/session', replacement)).status, 401)
    assert.deepEqual(await counts(), { tenants: 0, cases: 0, actions: 0, jobs: 0 })
  } finally {
    await demo.close()
  }
}
