import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import type { Config } from '../server/persistence/protection.ts'
import { locked } from '../server/persistence/records.ts'
import { loadProposal } from '../server/persistence/proposals.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

const path = '/api/eval/conversations'
const secret = 'SYNTHETIC_EVAL_SENTINEL'
const privateText = 'SYNTHETIC_CUSTOMER_SENTINEL'
const reader = createTmsClient({
  reliability: createTmsReliability(),
  fetch: async (url, options) => {
    assert(options?.method === 'GET')
    const auth = new Headers(options.headers).get('authorization')
    if (auth === 'Bearer rejected') return new Response(secret, { status: 403 })
    assert(auth?.startsWith('Bearer ' + secret) || auth === 'Bearer second-test-key')
    const awb = new URL(String(url)).searchParams.get('awb')
    if (awb === 'limited') return new Response(secret, { status: 429, headers: { 'Retry-After': '90' } })
    const item = {
      awb: awb === 'wrong' ? 'elsewhere' : awb, ndr_id: 'fixture-' + awb,
      status: 'open', reason_code: awb === 'unsupported' ? 'OTHER' : 'CUSTOMER_NOT_REACHABLE',
      attempted_at: '2026-12-21T12:00:00Z', brand: 'test',
      customer: { phone: awb === 'unknown' ? null : '+919898989898', preferred_language: 'ta', name: privateText },
    }
    return Response.json({ data: awb === 'ambiguous' ? [item, item] : [item], next_page: null })
  },
})

export async function conversationChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  let now = new Date('2026-12-24T18:29:59Z')
  const store = { pool, config, businessClock: () => now }
  const sessions = conversations(pool, config)
  function appFor(db: Pool) {
    return createApp(undefined, { enabled: true, service: conversationService({ ...store, pool: db }, reader) })
  }
  const app = appFor(pool)
  async function post(app: ReturnType<typeof createApp>, url: string, body: unknown, status = 200) {
    const response = await app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const data = await response.text()
    assert(!data.includes(secret) && !data.includes(privateText))
    if (response.status !== status) stage('eval_http_' + status + '_got_' + response.status)
    assert.equal(response.status, status)
    return JSON.parse(data)
  }
  const start = async (awb: string, key = secret, server = app) =>
    startOutput.parse(await post(server, path, { awb, tms_api_key: key }))
  const message = async (id: string, text: string, server = app) => {
    const data = await post(server, path + '/' + id + '/messages', { text })
    assert(!JSON.stringify(data).includes(id))
    return turnOutput.parse(data).messages.map(m => m.text).join('')
  }
  const missing = (id: string) => post(app, path + '/' + id + '/messages', { text: 'yes' }, 404)
  stage('eval_start')
  for (const [awb, key, status] of [
    ['001', 'rejected', 401], ['wrong', secret, 502], ['ambiguous', secret, 409], ['unsupported', secret, 409],
  ] as const) await post(app, path, { awb, tms_api_key: key }, status)
  const limited = await app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ awb: 'limited', tms_api_key: secret + '-limited' }),
  })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '90')
  assert.deepEqual(await limited.json(), { error: 'rate_limit' })
  await missing('x'.repeat(43))
  stage('eval_duplicate')
  // Race fresh tenant inserts across both unique keys, not just repeated NDRs on a bound tenant.
  for (let i = 0; i < 10; i++) {
    const awb = 'duplicate-' + i
    const pair = await Promise.all([start(awb, secret + i), start(awb, secret + i, appFor(second))])
    assert.deepEqual(pair[0], pair[1])
  }
  const [a, b] = await Promise.all([start('0001'), start('0001', secret, appFor(second))])
  assert.deepEqual(a, b)
  assert.equal(a.messages.length, 1)
  const id = a.conversation_id
  const ref = await sessions.resume(id)
  assert(ref)
  assert.equal((await sessions.messages(ref)).length, 1)
  stage('eval_isolation')
  const other = await start('0001', 'second-test-key')
  const otherRef = await sessions.resume(other.conversation_id)
  assert(otherRef && otherRef.tenant !== ref.tenant)
  const demo = await sessions.start(reader, { scope: 'demo', tenant: 'eval-demo', apiKey: secret, awb: '0001' })
  assert(demo && !demo.token)
  await missing(demo.id)
  assert.equal(await sessions.load({ ...ref, scope: 'demo' }), null)
  assert.equal(await sessions.load({ ...ref, tenant: otherRef.tenant }), null)

  stage('eval_correction')
  assert.match(await message(id, 'Tomorrow'), /slot/)
  const rebuilt = appFor(second)
  assert.match(await message(id, 'morning', rebuilt), /2026-12-25.*morning/)
  assert.equal((await start('0001')).messages.length, 0)
  assert.match(await message(id, 'evening instead'), /2026-12-25.*evening/)
  const corrected = await loadProposal(store, ref)
  assert(corrected?.corrected && corrected.status === 'presented')
  for (const text of ['please confirm 2026-12-25 morning', 'yes', privateText,
    'yes, but cancel order 123', '2026-12-25 evening?']) {
    assert.match(await message(id, text), /confirm.*evening/)
    assert.deepEqual(await loadProposal(store, ref), corrected)
  }
  for (const text of ['please confirm 2026-12-25 evening', 'yes, 2026-12-25 evening']) {
    assert.match(await message(id, text, rebuilt), /unavailable/)
    assert.deepEqual(await loadProposal(store, ref), corrected)
  }
  assert.equal((await sessions.load(ref))?.state, 'awaiting_confirmation')
  assert.equal((await loadProposal(store, ref))?.status, 'presented')
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [ref.id])).rowCount, 0)
  assert.equal((await pool.query('SELECT language FROM conversations WHERE conversation_id=$1', [ref.id])).rows[0].language, 'ta')
  assert(!JSON.stringify(await sessions.timeline(ref, 'fixture-0001')).includes(privateText))
  assert.equal((await sessions.messages(otherRef)).length, 1)

  stage('eval_dates')
  for (const date of ['2026-02-30', '2026-12-27', 'in 4 days']) {
    assert.match(await message(id, date), /excluding Sundays/)
    assert.equal((await loadProposal(store, ref))?.status, 'draft')
  }
  assert.match(await message(id, 'today'), /2026-12-24.*evening/)
  now = new Date('2026-12-24T18:30:01Z')
  assert.match(await message(id, 'yes'), /excluding Sundays/)
  const unknown = await start('unknown')
  assert.deepEqual(unknown.messages, [])
  assert.match(await message(unknown.conversation_id, 'afternoon'), /choose today/)
  assert.match(await message(unknown.conversation_id, '2026-12-26'), /2026-12-26.*afternoon/)

  stage('eval_concurrency')
  const responses = await Promise.all([app, rebuilt].map((server, index) =>
    server.request(path + '/' + id + '/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: index ? 'tomorrow morning' : 'today evening' }),
    })))
  assert(responses.some(r => r.status === 200))
  for (const [index, response] of responses.entries()) {
    if (response.status === 409) continue
    assert.equal(response.status, 200)
    const result = turnOutput.parse(await response.json())
    assert.equal(result.messages.length, 1)
    assert(result.messages[0]?.text.includes(index ? 'morning' : 'evening'))
  }

  stage('eval_expiry')
  for (const column of ['session_expires_at', 'credential_expires_at']) {
    const expired = await start(column)
    const target = await sessions.resume(expired.conversation_id)
    assert(target)
    await pool.query(`UPDATE conversations SET ${column}=now() WHERE conversation_id=$1`, [target.id])
    await missing(expired.conversation_id)
  }
  stage('eval_stop')
  await locked(store, ref, (client, row) => takeOver(client, row, null))
  assert.equal(await message(id, 'tomorrow morning'), '')
  assert.equal((await sessions.messages(ref)).at(-1)?.actor, 'customer')
  assert.equal(await message(id, 'STOP'), '')
  await missing(id)
  assert((await sessions.load(ref))?.suppressed)
  assert.equal((await pool.query("SELECT kind FROM actions WHERE conversation_id=$1", [ref.id])).rows[0].kind, 'opt_out')
  assert(await sessions.resume(other.conversation_id))
}
