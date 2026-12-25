import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool, PoolClient } from 'pg'
import { createApp } from '../server/app.ts'
import { chooseLanguage } from '../server/conversation-copy.ts'
import { transaction } from '../server/db.ts'
import { createDemoClients } from '../server/eval.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { claimJob, completeJob } from '../server/persistence/jobs.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { lockTenant, type Ref, type Store } from '../server/persistence/records.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

async function waitForBlocked(client: PoolClient, count = 1) {
  const deadline = performance.now() + 3000
  do {
    await client.query('SELECT pg_stat_clear_snapshot()')
    const { rows: [row] } = await client.query(`WITH RECURSIVE waiters(pid) AS (
      SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN waiters w
        ON w.pid=ANY(pg_blocking_pids(a.pid)) WHERE a.datname=current_database()
    ) SELECT count(*)::int - 1 AS blocked FROM waiters`)
    if (row.blocked >= count) return
    await delay(10)
  } while (performance.now() < deadline)
  assert.fail('Expected job or operator to wait for the tenant lock')
}

export async function reminderJobChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    REMINDER_DELAY_MS: '60000', HANDOFF_DELAY_MS: '90000',
  })
  const store: Store = { pool, config }
  const restarted: Store = { pool: second, config }

  const app = conversations(pool, config)
  let providerCalls = 0
  const origin = 'https://reminder.example.invalid'
  const browser = createApp(undefined, { enabled: false }, {
    store, origin, secure: true, automatedCustomerTurns: true,
    demoClients: createDemoClients(async () => {
      providerCalls++
      throw Error('Unexpected provider call')
    }, createTmsReliability()),
  })

  async function seed(label: string, language: string | null = 'en', linked?: Ref): Promise<Ref> {
    const tenant = linked?.tenant ?? `reminder-${label}`
    const credentialFingerprint = config.digest('tenant', tenant)
    if (!linked) await pool.query("INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)",
      [tenant, credentialFingerprint])
    await pool.query(`INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,status,preferred_language,customer_ref)
      VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',clock_timestamp(),'open',$4,$5)`,
      [tenant, label, linked ? 'LINKEDAWB' : 'SAMEAWB', language, config.digest('customer', tenant)])
    assert.equal(await openDemoConversation(store, { tenant, credentialFingerprint }, label), 'created')
    const { rows: [row] } = await pool.query<{ id: string }>(
      'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2', [tenant, label])
    assert(row)
    return { tenant, scope: 'demo', id: row.id }
  }

  async function due(ref: Ref, kind = 'reminder') {
    assert.equal((await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE tenant_id=$1 AND conversation_id=$2 AND kind=$3`, [ref.tenant, ref.id, kind])).rowCount, 1)
  }

  type Claim = NonNullable<Awaited<ReturnType<typeof claimJob>>>
  async function lease(ref: Ref, kind?: string) {
    await due(ref, kind)
    const claim = await claimJob(store, ref)
    assert(claim && claim.id === ref.id)
    return claim
  }

  const expire = (claim: Claim) => pool.query('UPDATE scheduled_jobs SET lease_expires_at=clock_timestamp() WHERE job_id=$1', [claim.job])
  const jobs = (ref: Ref) => pool.query('SELECT * FROM scheduled_jobs WHERE conversation_id=$1 ORDER BY kind', [ref.id])
  const assistants = async (ref: Ref) => (await app.messages(ref)).filter(message => message.actor === 'assistant')

  function request(path: string, cookie?: string, body?: object, ref?: Ref) {
    return browser.request(path, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(ref ? { 'X-Customer-Conversation': ref.id } : {}),
        ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  }

  async function session(path: string, body: object) {
    const response = await request(path, undefined, body)
    assert.equal(response.status, 200)
    const cookie = response.headers.get('set-cookie')?.split(';')[0]
    assert(cookie)
    return cookie
  }

  async function exchange(ref: Ref) {
    const grant = await customerAuth(store).issueGrant(ref)
    assert(grant)
    return session('/api/customer/auth/exchange', { grant })
  }

  async function json(path: string, cookie: string, ref?: Ref) {
    const response = await request(path, cookie, undefined, ref)
    assert.equal(response.status, 200)
    return response.json()
  }

  stage('reminder_21a_persisted_message')
  const ref = await seed('first')
  assert.equal(await claimJob(store, ref), null)
  const customer = await exchange(ref)
  const path = '/api/customer/messages'
  const initial = await json(path, customer, ref)
  assert.equal(initial.newest_seq, '1')
  const other = await seed('same-awb')
  const otherCookie = await exchange(other)
  assert.deepEqual((await json(path, otherCookie, other)).shipment, initial.shipment)
  await due(ref)
  const claims = await Promise.all([claimJob(store, ref), claimJob(restarted, ref)])
  const claim = claims.find(Boolean)
  assert(claim && claims.filter(Boolean).length === 1)
  assert.equal(await completeJob(store, { ...claim, tenant: other.tenant, id: other.id }), false)
  assert.equal(await completeJob(store, { ...claim, scope: 'evaluator' }), false)
  assert.equal(await completeJob(restarted, claim), true)
  assert.equal(await completeJob(store, claim), false)
  const events = await pool.query(`SELECT event_type,actor FROM timeline_events WHERE conversation_id=$1 ORDER BY event_id`, [ref.id])
  assert.deepEqual(events.rows.slice(-2), [
    { event_type: 'message_saved', actor: 'assistant' }, { event_type: 'reminder_recorded', actor: 'system' },
  ])
  const messages = await pool.query(`SELECT sequence_no,actor FROM messages WHERE conversation_id=$1 ORDER BY sequence_no`, [ref.id])
  assert.deepEqual(messages.rows, [
    { sequence_no: '1', actor: 'assistant' }, { sequence_no: '2', actor: 'assistant' },
  ], 'recording a reminder event alone must not count as a delivered browser reminder')
  const { rows: [stored] } = await pool.query(`SELECT content_ciphertext,language FROM messages WHERE conversation_id=$1 AND sequence_no=2`, [ref.id])
  const view = await json(path + '?after_seq=1', customer, ref)
  assert.deepEqual(Object.keys(view).sort(), Object.keys(initial).sort())
  assert.equal(view.messages.length, 1)
  const reminder = view.messages[0]
  assert.deepEqual(Object.keys(reminder).sort(), ['created_at', 'retention', 'sender', 'sequence', 'text'])
  assert.equal(reminder.sender, 'assistant')
  assert.equal(reminder.sequence, '2')
  assert.match(reminder.text, /reminder about your delivery/i)
  assert.equal(stored.language, 'en')
  assert(!stored.content_ciphertext.includes(reminder.text))
  assert.equal(config.open('message', [ref.tenant, ref.id, '2', 'assistant'], stored.content_ciphertext), reminder.text)
  assert.deepEqual((await json(path + '?after_seq=1', otherCookie, other)).messages, [])
  assert.deepEqual((await json(path, customer, ref)).messages.map((m: { sequence: string }) => m.sequence), ['1', '2'])
  const timing = await pool.query(`SELECT h.expected_version,c.version,r.expected_version AS opening_version,
    h.due_at=r.completed_at+$2 * interval '1 millisecond' AS exact_delay
    FROM scheduled_jobs r JOIN scheduled_jobs h USING (tenant_id,conversation_id)
    JOIN conversations c USING (tenant_id,conversation_id)
    WHERE c.conversation_id=$1 AND r.kind='reminder' AND h.kind='silence_handoff'`, [ref.id, config.handoffMs])
  assert.deepEqual(timing.rows, [{ expected_version: '3', version: '3', opening_version: '2', exact_delay: true }])
  assert.equal(await claimJob(store, ref), null)

  stage('reminder_21a_authenticated_handoff')
  const password = 'Synthetic-Reminder-Operator21A!'
  await provisionOperator(pool, ref.tenant, 'ops.reminder', password)
  const ops = await session('/api/ops/auth/login', { username: 'ops.reminder', password })
  const detail = `/api/ops/conversations/${ref.id}`
  const history = await json(detail + '/messages?after_seq=1', ops)
  assert.deepEqual(history.messages.map((m: { actor: string; sequence: string; text: string }) => [m.actor, m.sequence, m.text]),
    [['assistant', '2', reminder.text]])
  const shipmentBefore = await pool.query('SELECT * FROM ndr_events WHERE tenant_id=$1', [ref.tenant])
  await due(ref, 'silence_handoff')
  const handoffs = await Promise.all([claimJob(store, ref), claimJob(restarted, ref)])
  const handoff = handoffs.find(Boolean)
  assert(handoff && handoffs.filter(Boolean).length === 1)
  const blocker = await pool.connect()
  let firstHandoff: Promise<boolean>[] = []
  let racingAssignment: Promise<Response> | undefined
  try {
    await transaction(blocker, async () => {
      await lockTenant(blocker, ref)
      firstHandoff = [completeJob(store, handoff), completeJob(restarted, handoff)]
      for (const pending of firstHandoff) void pending.catch(() => {})
      await waitForBlocked(blocker, 2)
      racingAssignment = Promise.resolve(request(detail + '/takeover', ops, { expected_version: '3' }))
      void racingAssignment.catch(() => {})
      await waitForBlocked(blocker, 3)
    })
  } finally {
    blocker.release()
    await Promise.allSettled([...firstHandoff, racingAssignment])
  }
  assert(racingAssignment)
  assert.equal((await racingAssignment).status, 409)
  assert.equal((await Promise.all(firstHandoff)).filter(Boolean).length, 1)
  const wait = await json(path + '?after_seq=2', customer, ref)
  assert.equal(wait.support, 'waiting')
  assert.deepEqual(wait.messages, [])
  const queue = await json('/api/ops/conversations?queue=unassigned_handoffs', ops)
  assert.equal(queue.conversations.length, 1)
  assert.equal(queue.conversations[0].conversation_id, ref.id)
  assert.equal((await request(detail + '/takeover', ops, { expected_version: '4' })).status, 200)
  const assigned = await json(path + '?after_seq=2', customer, ref)
  assert.equal(assigned.support, 'human')
  assert.deepEqual(assigned.messages, [])
  assert(!JSON.stringify(assigned).includes('ops.reminder'))
  assert.equal((await json(detail + '/messages', ops)).messages.length, 2)
  const timeline = await json(detail + '/timeline', ops)
  assert.deepEqual(timeline.events.filter((e: { event_type: string }) => e.event_type === 'human_takeover')
    .map((e: { actor: string }) => e.actor), ['system', 'human'])
  assert.equal((await json('/api/ops/conversations?queue=unassigned_handoffs', ops)).conversations.length, 0)
  assert.deepEqual((await pool.query('SELECT * FROM ndr_events WHERE tenant_id=$1', [ref.tenant])).rows, shipmentBefore.rows)
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE tenant_id=$1', [ref.tenant])).rowCount, 0)
  assert.equal((await request('/api/customer/stop', customer, { text: 'STOP' }, ref)).status, 204)
  assert.equal((await request(path, customer, undefined, ref)).status, 401)
  assert.equal(await completeJob(store, handoff), false)
  assert.equal((await assistants(ref)).length, 2)

  stage('reminder_21a_languages_browser_expiry_and_restart')
  for (const [language, pattern] of [
    ['hinglish', /delivery ke baare mein/], ['hi', /\p{Script=Devanagari}/u], ['ta', /\p{Script=Tamil}/u], [null, null],
  ] as const) {
    const chat = await seed(language ?? 'unset', language)
    const cookie = await exchange(chat)
    await second.query('UPDATE browser_customer_sessions SET expires_at=clock_timestamp() WHERE conversation_id=$1', [chat.id])
    const interrupted = await lease(chat)
    await expire(interrupted)
    const resumed = await claimJob(restarted, chat)
    assert(resumed && resumed.job === interrupted.job && resumed.lease !== interrupted.lease)
    const attempts = await Promise.all([completeJob(store, interrupted), completeJob(restarted, resumed)])
    assert.deepEqual(attempts, [false, true])
    assert.equal((await request(path, cookie, undefined, chat)).status, 401)
    const latest = await json(path + '?after_seq=1', await exchange(chat), chat)
    assert.equal(latest.language, language)
    assert.equal(latest.messages.length, 1)
    const message = latest.messages[0].text as string
    if (pattern) assert.match(message, pattern)
    else assert.equal(message, chooseLanguage)
    assert(message.length < 160)
    assert.doesNotMatch(message, /\p{Nd}|https?:|SAMEAWB|refund|discount|booked|मुफ्त|தள்ளுபடி/iu)
  }

  stage('reminder_21a_reply_stop_takeover')
  for (const change of ['reply', 'stop', 'takeover'] as const) {
    for (const when of ['before-claim', 'leased', 'after-reminder'] as const) {
      const chat = await seed(`${change}-${when}`)
      let pending: Claim | undefined
      if (when === 'after-reminder') assert(await completeJob(store, await lease(chat)))
      if (when === 'leased') pending = await lease(chat)
      if (when === 'after-reminder') pending = await lease(chat, 'silence_handoff')
      if (change === 'takeover') {
        assert(await conversations(second, config).takeover(chat, when === 'after-reminder' ? '3' : '2', randomUUID()))
      } else {
        const result = await conversations(second, config).inbound(chat, change === 'stop' ? 'STOP' : 'I can reply now')
        assert(result.accepted)
      }
      await due(chat, when === 'after-reminder' ? 'silence_handoff' : 'reminder')
      assert.equal(await claimJob(store, chat), null)
      if (pending) assert.equal(await completeJob(store, pending), false)
      assert.equal((await jobs(chat)).rows.at(-1)?.cancel_reason, change)
      assert.equal((await assistants(chat)).length, when === 'after-reminder' ? 2 : 1)
      assert.equal((await app.load(chat))?.owner, change === 'takeover' ? 'human' : 'bot')
    }
  }

  async function blockedMutation(claim: Claim, change: (client: PoolClient) => Promise<unknown>) {
    const client = await pool.connect()
    let pending: Promise<boolean> | undefined
    try {
      await transaction(client, async () => {
        await lockTenant(client, claim)
        pending = completeJob(restarted, claim)
        void pending.catch(() => {})
        await waitForBlocked(client)
        await change(client)
      })
      assert(pending)
      return await pending
    } finally {
      client.release()
      await pending?.catch(() => {})
    }
  }

  stage('reminder_21a_changes_while_waiting')
  for (const change of ['stop', 'takeover', 'disable', 'revoke', 'shipment-closed', 'lease-expires'] as const) {
    const chat = await seed(`blocked-${change}`)
    const claim = await lease(chat)
    const result = blockedMutation(claim, async client => {
      if (change === 'disable') return client.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [chat.tenant])
      if (change === 'revoke') return client.query('UPDATE conversations SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [chat.id])
      if (change === 'shipment-closed') return client.query("UPDATE ndr_events SET status='closed' WHERE tenant_id=$1", [chat.tenant])
      if (change === 'lease-expires') return client.query('UPDATE scheduled_jobs SET lease_expires_at=clock_timestamp() WHERE job_id=$1', [claim.job])
      const concurrent = conversations(pool, config, { transactionClient: client })
      if (change === 'takeover') assert(await concurrent.takeover(chat, '2', randomUUID()))
      else assert((await concurrent.inbound(chat, 'STOP')).suppressed)
    })
    if (change === 'disable') await assert.rejects(result, /Tenant unavailable/)
    else assert.equal(await result, false)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [chat.id])).rows[0].n, 1)
    assert.equal((await jobs(chat)).rows.length, 1)
    if (change === 'disable') {
      assert.equal(await claimJob(store, chat), null)
      await pool.query('UPDATE tenants SET disabled_at=NULL WHERE tenant_id=$1', [chat.tenant])
    }
    if (change === 'disable' || change === 'lease-expires') {
      await expire(claim)
      const recovered = await claimJob(restarted, chat)
      assert(recovered)
      assert(await completeJob(restarted, recovered))
    }
  }

  stage('reminder_21a_linked_stop_and_stale_claim')
  const linked = await seed('linked-target')
  const source = await seed('linked-source', 'en', linked)
  const linkedClaim = await lease(linked)
  assert((await conversations(second, config).inbound(source, 'STOP')).suppressed)
  assert.equal(await completeJob(store, linkedClaim), false)
  assert.equal((await jobs(linked)).rows[0].cancel_reason, 'stop')
  assert.equal((await assistants(linked)).length, 1)

  const stale = await seed('stale-version')
  const staleClaim = await lease(stale)
  await pool.query('UPDATE conversations SET version=version+1 WHERE conversation_id=$1', [stale.id])
  await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at)
    VALUES ($1,$2,$3,'silence_handoff',3,clock_timestamp()+interval '1 day')`, [stale.tenant, stale.id, randomUUID()])
  assert.equal(await completeJob(restarted, staleClaim), false)
  assert.deepEqual((await jobs(stale)).rows.map(row => [row.kind, row.state]), [
    ['reminder', 'cancelled'], ['silence_handoff', 'pending'],
  ])

  stage('reminder_21a_invalid_and_legacy_state')
  for (const [label, sql] of [
    ['binding', 'UPDATE tenants SET credential_fingerprint=NULL WHERE tenant_id=$1'],
    ['identity', 'UPDATE ndr_events SET customer_ref=NULL WHERE tenant_id=$1'],
    ['unsupported', "UPDATE ndr_events SET reason_code='UNKNOWN' WHERE tenant_id=$1"],
    ['business-state', "UPDATE conversations SET state='collecting' WHERE tenant_id=$1"],
    ['no-opening', 'DELETE FROM messages WHERE tenant_id=$1'],
  ] as const) {
    const chat = await seed(label)
    const pending = await lease(chat)
    await pool.query(sql, [chat.tenant])
    assert.equal(await completeJob(restarted, pending), false)
    assert.deepEqual((await jobs(chat)).rows.map(row => [row.state, row.cancel_reason]), [['cancelled', 'stale']])
    assert.equal((await pool.query('SELECT 1 FROM messages WHERE conversation_id=$1 AND sequence_no=2', [chat.id])).rowCount, 0)
  }
  const legacy = await seed('legacy-decision')
  const legacyReminder = await lease(legacy)
  await pool.query(`UPDATE scheduled_jobs SET state='completed',completed_at=clock_timestamp(),lease_token=NULL,
    lease_expires_at=NULL WHERE job_id=$1`, [legacyReminder.job])
  await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at)
    VALUES ($1,$2,$3,'silence_handoff',2,clock_timestamp())`, [legacy.tenant, legacy.id, randomUUID()])
  assert.equal(await completeJob(store, await lease(legacy, 'silence_handoff')), false)
  assert.equal((await app.load(legacy))?.owner, 'bot')

  stage('reminder_21a_rollback_and_exhaustion')
  const rollback = await seed('rollback')
  const rolledBack = await lease(rollback)
  const snapshot = async () => {
    const [messages, events, state, work] = await Promise.all([
      second.query('SELECT * FROM messages WHERE conversation_id=$1 ORDER BY sequence_no', [rollback.id]),
      second.query('SELECT * FROM timeline_events WHERE conversation_id=$1 ORDER BY event_id', [rollback.id]),
      second.query('SELECT * FROM conversations WHERE conversation_id=$1', [rollback.id]), jobs(rollback),
    ])
    return [messages.rows, events.rows, state.rows, work.rows]
  }
  const before = await snapshot()
  await pool.query(`CREATE FUNCTION skip_21a_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER skip_21a_handoff BEFORE INSERT ON scheduled_jobs FOR EACH ROW
      WHEN (NEW.kind='silence_handoff') EXECUTE FUNCTION skip_21a_handoff()`)
  try {
    await assert.rejects(completeJob(store, rolledBack), /Silence handoff unavailable/)
    assert.deepEqual(await snapshot(), before)
  } finally {
    await pool.query('DROP TRIGGER skip_21a_handoff ON scheduled_jobs; DROP FUNCTION skip_21a_handoff()')
  }
  const conflict = randomUUID()
  await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at)
    VALUES ($1,$2,$3,'silence_handoff',3,clock_timestamp()+interval '1 day')`, [rollback.tenant, rollback.id, conflict])
  const beforeConflict = await snapshot()
  await assert.rejects(completeJob(restarted, rolledBack), { code: '23505' })
  assert.deepEqual(await snapshot(), beforeConflict)
  await pool.query('DELETE FROM scheduled_jobs WHERE job_id=$1', [conflict])
  await pool.query(`CREATE FUNCTION expire_21a_on_append() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE scheduled_jobs SET lease_expires_at=clock_timestamp()
        WHERE conversation_id=NEW.conversation_id AND kind='reminder';
      RETURN NEW;
    END $$;
    CREATE TRIGGER expire_21a_on_append AFTER INSERT ON messages FOR EACH ROW
      WHEN (NEW.sequence_no=2) EXECUTE FUNCTION expire_21a_on_append()`)
  try {
    await assert.rejects(completeJob(store, rolledBack), /Job completion unavailable/)
    assert.deepEqual(await snapshot(), before)
  } finally {
    await pool.query('DROP TRIGGER expire_21a_on_append ON messages; DROP FUNCTION expire_21a_on_append()')
  }
  await expire(rolledBack)
  const retry = await claimJob(restarted, rollback)
  assert(retry)
  assert(await completeJob(restarted, retry))
  assert.equal(await completeJob(store, rolledBack), false)
  assert.equal((await assistants(rollback)).length, 2)

  const exhausted = await seed('exhausted')
  let abandoned = await lease(exhausted)
  for (let i = 0; i < 3; i++) {
    await expire(abandoned)
    assert.equal(await completeJob(store, abandoned), false)
    const next = await claimJob(restarted, exhausted)
    if (i === 2) assert.equal(next, null)
    else {
      assert(next)
      abandoned = next
    }
  }
  const { rows: [parked] } = await jobs(exhausted)
  assert.equal(parked.state, 'review')
  assert.equal(parked.attempt_count, 3)
  assert.equal((await assistants(exhausted)).length, 1)
  assert.equal(providerCalls, 0)
}
