import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool, PoolClient } from 'pg'
import { chooseLanguage, openingCopy } from '../server/conversation-copy.ts'
import { transaction } from '../server/db.ts'
import { openingReasons } from '../server/ndr-policy.ts'
import { openDemoConversation, type DemoTenantBinding } from '../server/persistence/demo-opening.ts'
import { persistenceConfig, policy } from '../server/persistence/protection.ts'
import { lockTenant } from '../server/persistence/records.ts'
import type { Store } from '../server/persistence/records.ts'
import { recordStop } from '../server/persistence/suppressions.ts'

const reason = 'CUSTOMER_NOT_REACHABLE'

async function seedTenant(store: Store, name: string, scope: 'demo' | 'evaluator' = 'demo') {
  const tenant = `demo-opening-${name}`
  const credentialFingerprint = store.config.digest('tenant', `synthetic-${tenant}`)
  await store.pool.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,$2,$3)`,
    [tenant, scope, credentialFingerprint])
  return { tenant, credentialFingerprint }
}

async function seedNdr(store: Store, binding: DemoTenantBinding, ndr: string, {
  reasonCode = reason, status = 'open', language = 'en',
  customer = store.config.digest('customer', binding.tenant, ndr),
}: { reasonCode?: string; status?: string | null; language?: string | null; customer?: Buffer | null } = {}) {
  await store.pool.query(`INSERT INTO ndr_events
    (tenant_id,ndr_id,awb,reason_code,attempted_at,status,preferred_language,customer_ref)
    VALUES ($1,$2,$3,$4,clock_timestamp(),$5,$6,$7)`,
  [binding.tenant, ndr, `SYNTHETIC-DEMO-${ndr}`, reasonCode, status, language, customer])
  return customer
}

async function snapshot(pool: Pool, { tenant }: DemoTenantBinding, ndr: string) {
  const args = [tenant, ndr]
  const conversations = await pool.query(`SELECT conversation_id AS id,scope,state,owner,language,revoked_at,
    version,next_message_seq FROM conversations WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY id`, args)
  const messages = await pool.query(`SELECT m.conversation_id AS id,m.sequence_no,m.actor,m.content_ciphertext
    FROM messages m JOIN conversations c USING (tenant_id,conversation_id)
    WHERE tenant_id=$1 AND c.ndr_id=$2 ORDER BY id,m.sequence_no`, args)
  const timeline = await pool.query(`SELECT conversation_id AS id,event_type,actor FROM timeline_events
    WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY event_id`, args)
  const jobs = await pool.query(`SELECT j.conversation_id AS id,j.job_id,j.kind,j.expected_version,j.state,j.due_at::text
    FROM scheduled_jobs j JOIN conversations c USING (tenant_id,conversation_id)
    WHERE tenant_id=$1 AND c.ndr_id=$2 ORDER BY j.job_id`, args)
  return { conversations: conversations.rows, messages: messages.rows, timeline: timeline.rows, jobs: jobs.rows }
}

const empty = { conversations: [], messages: [], timeline: [], jobs: [] }

async function checkOpening(store: Store, binding: DemoTenantBinding, ndr: string, text: string, language: string | null) {
  const saved = await snapshot(store.pool, binding, ndr)
  assert.equal(saved.conversations.length, 1)
  const [conversation] = saved.conversations
  assert(conversation)
  const { id } = conversation
  assert.deepEqual(saved.conversations, [{ id, scope: 'demo', state: 'open', owner: 'bot', language,
    revoked_at: null, version: '2', next_message_seq: '2' }])
  assert.deepEqual(saved.timeline, [
    { id, event_type: 'conversation_started', actor: 'system' }, { id, event_type: 'message_saved', actor: 'assistant' },
  ])
  assert.equal(saved.messages.length, 1)
  const [message] = saved.messages
  assert.equal(message.id, id)
  assert.equal(message.actor, 'assistant')
  assert.equal(message.sequence_no, '1')
  assert(Buffer.isBuffer(message.content_ciphertext))
  assert.equal(message.content_ciphertext.includes(Buffer.from(text)), false)
  assert.equal(store.config.open('message', [binding.tenant, id, '1', 'assistant'], message.content_ciphertext), text)
  assert.throws(() => store.config.open('message', [binding.tenant, id, '2', 'assistant'], message.content_ciphertext))
  assert.equal(saved.jobs.length, 1)
  assert.equal(saved.jobs[0].id, id)
  assert.equal(saved.jobs[0].kind, 'reminder')
  assert.equal(saved.jobs[0].state, 'pending')
  assert.equal(saved.jobs[0].expected_version, conversation.version)
  return saved
}

async function waitForTenantWaiter(client: PoolClient) {
  const until = performance.now() + 3000
  do {
    await client.query('SELECT pg_stat_clear_snapshot()')
    const result = await client.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
    if (result.rowCount) return
    await delay(10)
  } while (performance.now() < until)
  throw Error('Expected opening to wait for the STOP transaction')
}

export async function demoOpeningChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const store = { pool, config: persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    REMINDER_DELAY_MS: '12345',
  }) }
  const originalFetch = globalThis.fetch
  let providerCalls = 0
  globalThis.fetch = async () => {
    providerCalls++
    throw Error('Unexpected provider request')
  }
  try {
    await openingChecks(store, { ...store, pool: second }, stage)
    stage('demo_opening_no_provider_calls')
    assert.equal(providerCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
}

async function openingChecks(store: Store, other: Store, stage: (name: string) => void) {
  const { pool } = store
  stage('demo_opening_atomic_creation')
  const binding = await seedTenant(store, 'main')
  const ndr = 'opening'
  await seedNdr(store, binding, ndr)
  const before = (await pool.query('SELECT clock_timestamp()::text AS time')).rows[0].time
  assert.equal(await openDemoConversation(store, binding, ndr), 'created')
  const saved = await checkOpening(store, binding, ndr, openingCopy(reason, 'en'), 'en')
  const timing = await pool.query(`SELECT $1::timestamptz BETWEEN
    $2::timestamptz + $3 * interval '1 millisecond' AND clock_timestamp() + $3 * interval '1 millisecond' AS valid`,
  [saved.jobs[0].due_at, before, store.config.reminderMs])
  assert.equal(timing.rows[0].valid, true)

  stage('demo_opening_contention_and_replay')
  await seedNdr(store, binding, 'race')
  const outcomes = await Promise.all([
    openDemoConversation(store, binding, 'race'), openDemoConversation(other, binding, 'race'),
  ])
  assert.deepEqual(outcomes.sort(), ['already_exists', 'created'])
  await checkOpening(store, binding, 'race', openingCopy(reason, 'en'), 'en')
  assert.equal(await openDemoConversation(other, binding, ndr), 'already_exists')
  assert.deepEqual(await snapshot(pool, binding, ndr), saved)

  stage('demo_opening_languages')
  for (const reasonCode of openingReasons) {
    for (const language of ['en', 'hinglish', 'hi', 'ta']) {
      const id = `${reasonCode}-${language}`
      await seedNdr(store, binding, id, { reasonCode, language })
      assert.equal(await openDemoConversation(store, binding, id), 'created')
      await checkOpening(store, binding, id, openingCopy(reasonCode, language), language)
    }
  }
  await seedNdr(store, binding, 'missing-language', { language: null })
  assert.equal(await openDemoConversation(store, binding, 'missing-language'), 'created')
  await checkOpening(store, binding, 'missing-language', chooseLanguage, null)

  await checkEligibility(store, binding, stage)
  await checkSuppression(store, other, binding, stage)
  await checkRollback(store, binding, stage)
}

async function checkEligibility(store: Store, binding: DemoTenantBinding, stage: (name: string) => void) {
  stage('demo_opening_tenant_and_eligibility')
  const { pool } = store
  const peer = await seedTenant(store, 'peer')
  await seedNdr(store, peer, 'peer-only')
  assert.equal(await openDemoConversation(store, binding, 'peer-only'), 'ineligible')
  assert.equal(await openDemoConversation(store, { ...binding, credentialFingerprint: peer.credentialFingerprint }, 'opening'),
    'ineligible')
  await seedNdr(store, peer, 'opening')
  assert.equal(await openDemoConversation(store, peer, 'opening'), 'created')
  const saved = await checkOpening(store, peer, 'opening', openingCopy(reason, 'en'), 'en')
  assert.notEqual(saved.conversations[0].id, (await snapshot(pool, binding, 'opening')).conversations[0].id)

  const evaluator = await seedTenant(store, 'evaluator', 'evaluator')
  const disabled = await seedTenant(store, 'disabled')
  const unbound = await seedTenant(store, 'unbound')
  await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [disabled.tenant])
  await pool.query('UPDATE tenants SET credential_fingerprint=NULL WHERE tenant_id=$1', [unbound.tenant])
  for (const rejected of [evaluator, disabled, unbound]) {
    await seedNdr(store, rejected, 'opening')
    assert.equal(await openDemoConversation(store, rejected, 'opening'), 'ineligible')
    assert.deepEqual(await snapshot(pool, rejected, 'opening'), empty)
  }
  assert.equal((await pool.query('SELECT credential_fingerprint FROM tenants WHERE tenant_id=$1', [unbound.tenant]))
    .rows[0].credential_fingerprint, null)
  const missingTenant = 'demo-opening-absent'
  assert.equal(await openDemoConversation(store, { ...binding, tenant: missingTenant }, 'opening'), 'ineligible')
  assert.equal((await pool.query('SELECT 1 FROM tenants WHERE tenant_id=$1', [missingTenant])).rowCount, 0)

  for (const [id, data] of [
    ['unidentified', { customer: null }], ['unsupported', { reasonCode: 'SYNTHETIC_UNKNOWN' }],
    ['non-open', { status: 'closed' }], ['missing-status', { status: null }],
  ] as const) {
    await seedNdr(store, binding, id, data)
    assert.equal(await openDemoConversation(store, binding, id), 'ineligible')
    assert.deepEqual(await snapshot(pool, binding, id), empty)
  }

  stage('demo_opening_existing_conversations')
  for (const prior of ['closed', 'human', 'revoked']) {
    await seedNdr(store, binding, prior)
    await pool.query(`INSERT INTO conversations
      (tenant_id,scope,conversation_id,ndr_id,state,owner,version,closed_at,close_reason,revoked_at)
      VALUES ($1,'demo',$2,$3,CASE WHEN $3='closed' THEN 'closed' ELSE 'open' END,
        CASE WHEN $3='human' THEN 'human' ELSE 'bot' END,7,
        CASE WHEN $3='closed' THEN clock_timestamp() END,CASE WHEN $3='closed' THEN 'closed' END,
        CASE WHEN $3='revoked' THEN clock_timestamp() END)`, [binding.tenant, randomUUID(), prior])
    const baseline = await snapshot(pool, binding, prior)
    assert.equal(await openDemoConversation(store, binding, prior), 'already_exists')
    assert.deepEqual(await snapshot(pool, binding, prior), baseline)
  }
}

async function checkSuppression(store: Store, other: Store, binding: DemoTenantBinding, stage: (name: string) => void) {
  stage('demo_opening_suppression')
  const { pool, config } = store
  const customer = config.digest('customer', binding.tenant, 'synthetic-shared-customer')
  await seedNdr(store, binding, 'shipment-stop')
  await pool.query(`INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id)
    VALUES ($1,$2,$3,'ndr',$4,$5)`, [randomUUID(), binding.tenant, policy,
    config.digest('ndr', binding.tenant, policy, 'shipment-stop'), 'shipment-stop'])
  assert.equal(await openDemoConversation(store, binding, 'shipment-stop'), 'ineligible')
  assert.deepEqual(await snapshot(pool, binding, 'shipment-stop'), empty)

  stage('demo_opening_stop_wins_tenant_lock')
  await seedNdr(store, binding, 'stop-source', { customer })
  await seedNdr(store, binding, 'stop-target', { customer })
  assert.equal(await openDemoConversation(store, binding, 'stop-source'), 'created')
  const source = (await snapshot(pool, binding, 'stop-source')).conversations[0]
  const ref = { tenant: binding.tenant, scope: 'demo' as const, id: source.id }
  const blocker = await pool.connect()
  let opening: ReturnType<typeof openDemoConversation> | undefined
  try {
    await transaction(blocker, async () => {
      await lockTenant(blocker, ref)
      opening = openDemoConversation(other, binding, 'stop-target')
      void opening.catch(() => {})
      await waitForTenantWaiter(blocker)
      assert.equal((await recordStop({ ...store, transactionClient: blocker }, ref))?.suppressed, true)
    })
    assert.equal(await opening, 'ineligible')
  } finally {
    blocker.release()
    await opening?.catch(() => {})
  }
  const target = await snapshot(pool, binding, 'stop-target')
  assert.deepEqual(target, { ...empty, timeline: [{ id: null, event_type: 'action_created', actor: 'system' }] })
  const stopped = await snapshot(pool, binding, 'stop-source')
  assert.equal(stopped.conversations[0].state, 'closed')
  assert.equal(stopped.jobs[0].state, 'cancelled')
  assert.equal(await openDemoConversation(store, binding, 'stop-source'), 'ineligible')
  assert.deepEqual(await snapshot(pool, binding, 'stop-source'), stopped)
  await seedNdr(store, binding, 'later-ndr', { customer })
  assert.equal(await openDemoConversation(store, binding, 'later-ndr'), 'ineligible')
  assert.deepEqual(await snapshot(pool, binding, 'later-ndr'), empty)
}

async function checkRollback(store: Store, binding: DemoTenantBinding, stage: (name: string) => void) {
  stage('demo_opening_reminder_insert_rollback')
  const { pool } = store
  const ndr = 'reminder-rollback'
  await seedNdr(store, binding, ndr)
  await pool.query(`CREATE FUNCTION skip_demo_reminder_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER skip_demo_reminder_for_test BEFORE INSERT ON scheduled_jobs
    FOR EACH ROW EXECUTE FUNCTION skip_demo_reminder_for_test()`)
  try {
    await assert.rejects(openDemoConversation(store, binding, ndr), { message: 'Demo opening reminder unavailable' })
    assert.deepEqual(await snapshot(pool, binding, ndr), empty)
  } finally {
    await pool.query(`DROP TRIGGER skip_demo_reminder_for_test ON scheduled_jobs;
      DROP FUNCTION skip_demo_reminder_for_test()`)
  }
  assert.equal(await openDemoConversation(store, binding, ndr), 'created')
  await checkOpening(store, binding, ndr, openingCopy(reason, 'en'), 'en')
}
