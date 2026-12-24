import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import type { Config } from '../server/persistence/protection.ts'
import { locked } from '../server/persistence/records.ts'
import { confirmProposal, loadProposal, saveProposal } from '../server/persistence/proposals.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { openingReasons, reattemptReasons } from '../server/ndr-policy.ts'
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
    const [_, reasonIndex, language] = awb?.split('-') ?? []
    const matrixReason = awb?.startsWith('matrix-') ? openingReasons[Number(reasonIndex)] : undefined
    const item = {
      awb: awb === 'wrong' ? 'elsewhere' : awb, ndr_id: 'fixture-' + awb,
      status: awb === 'closed' ? 'closed' : 'open', reason_code: awb === 'unsupported' ? 'OTHER' : matrixReason ?? 'CUSTOMER_NOT_REACHABLE',
      attempted_at: '2026-12-21T12:00:00Z', brand: 'test',
      customer: { phone: awb === 'unknown' ? null : '+919898989898', preferred_language: matrixReason ? language : awb === 'tamil' ? 'ta' : awb === 'no-language' ? null : 'en', name: privateText },
    }
    return Response.json({ data: awb === 'ambiguous' ? [item, item] : [item], next_page: null })
  },
})

export async function conversationChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  let now = new Date('2026-12-24T18:29:59Z')
  const store = { pool, config, businessClock: () => now }
  const sessions = conversations(pool, config)
  function appFor(db: Pool, writer?: ReturnType<typeof createReattemptClient>) {
    return createApp(undefined, { enabled: true, service: conversationService({ ...store, pool: db }, reader, writer) })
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
    ['001', 'rejected', 401], ['wrong', secret, 502], ['ambiguous', secret, 409], ['unsupported', secret, 409], ['closed', secret, 409],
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
    'पता नहीं', 'मुझे पता नहीं', 'can I change my address?', 'is prepaid available?', 'what if I refuse?',
    'do not change address', "don't refuse delivery", '2026-12-25 evening?']) {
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
  const tamil = await start('tamil', secret + '-tamil')
  assert.match(tamil.messages[0]?.text ?? '', /\p{Script=Tamil}/u)
  assert.match(await message(tamil.conversation_id, 'நாளை காலை', rebuilt), /2026-12-25.*காலை/u)
  assert.match(await message(tamil.conversation_id, 'OK'), /\p{Script=Tamil}/u)
  assert(!JSON.stringify(await sessions.timeline(ref, 'fixture-0001')).includes(privateText))
  assert.equal((await sessions.messages(otherRef)).length, 1)

  stage('eval_multilingual_schedule')
  const noLanguage = await start('no-language', secret + '-no-language')
  assert.equal(noLanguage.messages[0]?.text, 'English, Hinglish, हिंदी, தமிழ்?')
  assert.match(await message(noLanguage.conversation_id, 'தமிழ்: நாளை மாலை'), /2026-12-25.*மாலை/u)
  assert.match(await message(noLanguage.conversation_id, 'OK', rebuilt), /\p{Script=Tamil}/u)
  assert.match(await message(noLanguage.conversation_id, 'English', rebuilt), /confirm.*evening/u)

  const modes = [
    ['en', 'tomorrow morning', 'yes', /booked/],
    ['hinglish', 'aane wala kal subah', 'haan', /book ho gayi/],
    ['hi', 'आने वाला कल सुबह', 'हाँ', /बुक हो गई/u],
    ['ta', 'நாளை காலை', 'ஆம்', /முன்பதிவு செய்யப்பட்டுள்ளது/u],
  ] as const
  for (const [index, reason] of openingReasons.entries()) {
    for (const [language, request, yes, receipt] of modes) {
      stage(`eval_multilingual_schedule_${index}_${language}`)
      const awb = `matrix-${index}-${language}`
      const credential = secret + '-' + awb
      const effects: string[] = []
      const writer = createReattemptClient({
        reliability: createTmsReliability(),
        evidence: sandboxEvidence,
        fetch: async (input, init) => {
          assert.equal(new Headers(init?.headers).get('authorization') === 'Bearer ' + credential, true)
          const url = new URL(String(input))
          if (init?.method === 'POST') {
            assert.equal(url.pathname === '/v1/shipments/' + awb + '/reattempt', true)
            const body = JSON.parse(String(init.body))
            assert.equal(body.date, '2026-12-25')
            assert.equal(body.slot, 'morning')
            effects.push(body.slot)
            return Response.json({ awb, status: 'success' })
          }
          assert.equal(url.pathname === '/v1/shipments/' + awb, true)
          return Response.json({ awb, status: 'open', timeline: effects.map(() => ({ event: 'reattempt_scheduled' })) })
        },
      })
      const server = appFor(pool, writer)
      const restart = appFor(second, writer)
      const started = await start(awb, credential, server)
      const token = started.conversation_id
      const ref = await sessions.resume(token)
      assert(ref)
      const greeting = started.messages[0]?.text ?? ''
      assert.match(greeting, [
        /couldn't complete|Delivery nahi ho payi|पूरी नहीं हो पाई|செய்ய முடியவில்லை/u,
        /later delivery|baad mein|बाद में|பிறகு/u, /street|landmark|सड़क|தெரு/u,
        /refuse|mana karna|मना|மறுக்க/u, /prepaid|प्रीपेड|முன்பணம்/iu,
      ][index]!)
      if (language === 'ta') assert.match(greeting, /\p{Script=Tamil}/u)
      if (language === 'hi') assert.match(greeting, /\p{Script=Devanagari}/u)
      if (language === 'hinglish') assert.match(greeting, /(?:chahiye|hain|batayein|chahenge)/)
      assert.deepEqual(await start(awb, credential, restart), started)
      const proposal = await message(token, request, restart)
      assert.equal(effects.length, 0)
      const bookable = reattemptReasons.some(allowed => allowed === reason)
      if (bookable) assert.match(proposal, /2026-12-25/)
      else assert.equal(await loadProposal(store, ref), null)
      if (reason === 'FUTURE_DELIVERY_REQUESTED') {
        await message(token, 'confirm 2026-12-25 evening', restart)
        assert.equal(effects.length, 0)
        assert.equal((await pool.query('SELECT 1 FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
          [ref.tenant, ref.id])).rowCount, 0)
      }
      const result = await message(token, yes, server)
      if (bookable) {
        assert.match(result, receipt)
        assert.equal(await message(token, yes, restart), result)
        assert.equal(await message(token, 'booking status', restart), result)
      } else {
        assert.doesNotMatch(result, receipt)
      }
      const actions = await pool.query(
        `SELECT payload_version,state,attempt_count FROM actions WHERE tenant_id=$1 AND conversation_id=$2`,
        [ref.tenant, ref.id],
      )
      assert.deepEqual(actions.rows, bookable ? [{ payload_version: 1, state: 'succeeded', attempt_count: 1 }] : [])
      assert.equal(effects.length, bookable ? 1 : 0)
    }
  }

  stage('eval_cod_competing_action')
  for (const state of ['pending', 'processing', 'uncertain', 'blocked']) {
    const cod = await start('matrix-4-en', secret + '-competing-' + state)
    const target = await sessions.resume(cod.conversation_id)
    assert(target)
    const initial = await sessions.load(target)
    assert(initial?.reasonCode === 'COD_NOT_READY')
    const prepaid = await saveProposal(store, target, {
      version: initial.version, change: { kind: 'prepaid' }, prompt: 'Synthetic competing payment proposal',
    })
    const ready = await sessions.load(target)
    assert(prepaid?.presented && ready)
    const competing = await confirmProposal(store, target, {
      version: ready.version, proposal: prepaid.version, decision: 'confirm',
    })
    assert(competing)
    if (state !== 'pending') {
      await pool.query(`UPDATE actions SET state='processing',lease_token=gen_random_uuid(),
        lease_expires_at=now()+interval '30 seconds' WHERE action_id=$1`, [competing])
    }
    if (state === 'uncertain') {
      await pool.query(`UPDATE actions SET state='uncertain',lease_token=NULL,lease_expires_at=NULL,
        dispatch_started_at=now(),attempt_count=1,outcome_code='unconfirmed' WHERE action_id=$1`, [competing])
    }
    if (state === 'blocked') {
      await pool.query(`UPDATE actions SET state='blocked',lease_token=NULL,lease_expires_at=NULL,
        block_reason='review' WHERE action_id=$1`, [competing])
    }
    // Simulate resumed collection while the prior payment action remains outstanding.
    await pool.query(`UPDATE conversations SET state='collecting',action_version=NULL,version=version+1
      WHERE tenant_id=$1 AND conversation_id=$2`, [target.tenant, target.id])
    await message(cod.conversation_id, 'OK, tomorrow morning')
    const current = await sessions.load(target)
    const appointment = await loadProposal(store, target)
    assert(current?.state === 'awaiting_confirmation' && appointment?.status === 'presented')
    assert.equal(await confirmProposal(store, target, {
      version: current.version, proposal: appointment.version, decision: 'confirm', shipmentReattempt: true,
    }), null)
    assert.deepEqual((await pool.query('SELECT kind,state FROM actions WHERE tenant_id=$1 AND ndr_id=$2',
      [target.tenant, current.ndr])).rows, [{ kind: 'prepaid', state }])
    assert.deepEqual(await loadProposal(store, target), appointment)
  }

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

  stage('eval_sql_authorization')
  const guardSession = await start('authorization', secret + '-authorization')
  const guardRef = await sessions.resume(guardSession.conversation_id)
  assert(guardRef)
  await message(guardSession.conversation_id, 'confirm today morning')
  const presented = await loadProposal(store, guardRef)
  assert(presented?.status === 'presented')
  const row = await sessions.load(guardRef)
  assert(row)
  assert.equal(await confirmProposal(store, guardRef, {
    version: row.version, proposal: presented.version + 1, decision: 'confirm', shipmentReattempt: true,
  }), null)
  const action = await confirmProposal(store, guardRef, {
    version: row.version, proposal: presented.version, decision: 'confirm', shipmentReattempt: true,
  })
  assert(action)
  const pending = await sessions.load(guardRef)
  assert(pending?.actionVersion)
  await locked(store, guardRef, async (db) => {
    const testGuard = async (tenant = guardRef.tenant, version = presented.version) => (await db.query(
      `SELECT reattempt_authorized($1,$2,$3,$4,$5,'action_pending') AS permitted`,
      [tenant, row.ndr, row.id, version, pending.actionVersion],
    )).rows[0]?.permitted
    assert.equal(await testGuard(), true)
    assert.equal(await testGuard(otherRef.tenant), false)
    assert.equal(await testGuard(guardRef.tenant, presented.version + 1), false)
    for (const reason of [...openingReasons, 'OTHER']) {
      await db.query('UPDATE ndr_events SET reason_code=$3 WHERE tenant_id=$1 AND ndr_id=$2', [row.tenant, row.ndr, reason])
      assert.equal(await testGuard(), reattemptReasons.some(allowed => allowed === reason))
    }
    await db.query("UPDATE ndr_events SET reason_code='CUSTOMER_NOT_REACHABLE',status='closed' WHERE tenant_id=$1 AND ndr_id=$2",
      [row.tenant, row.ndr])
    assert.equal(await testGuard(), false)
    await db.query("UPDATE ndr_events SET status='open' WHERE tenant_id=$1 AND ndr_id=$2", [row.tenant, row.ndr])
    await db.query('UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL WHERE tenant_id=$1 AND conversation_id=$2',
      [row.tenant, row.id])
    assert.equal(await testGuard(), false)
  })
  await missing(guardSession.conversation_id)

  stage('eval_nonexecuting_intents')
  const safe = await start('safety', secret + '-safety')
  const safeRef = await sessions.resume(safe.conversation_id)
  assert(safeRef)
  await message(safe.conversation_id, 'tomorrow morning')
  for (const text of ['yes, cancel it', 'okay but change address', 'prepaid', 'refuse delivery', 'change my phone number']) {
    await message(safe.conversation_id, text)
    assert.equal(await loadProposal(store, safeRef), null)
    await message(safe.conversation_id, 'tomorrow morning')
  }
  assert.match(await message(safe.conversation_id, 'stop wasting my time'), /end this chat/)
  await missing(safe.conversation_id)
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [safeRef.id])).rowCount, 0)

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
  await post(app, path + '/' + id + '/messages', { text: 'unsubscribe' }, 404)
  assert((await sessions.load(ref))?.suppressed)
  assert.equal((await pool.query("SELECT kind FROM actions WHERE conversation_id=$1", [ref.id])).rows[0].kind, 'opt_out')
  assert(await sessions.resume(other.conversation_id))
}
