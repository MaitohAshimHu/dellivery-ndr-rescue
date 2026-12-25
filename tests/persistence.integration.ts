import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { saveProposal, loadProposal, confirmProposal } from '../server/persistence/proposals.ts'
import {
  authorizeDispatch,
  claimAction,
  reconcile,
  recordOutcome,
  recoverActions,
} from '../server/persistence/actions.ts'
import { claimJob, completeJob, scheduleReminder } from '../server/persistence/jobs.ts'
import { deliveryWindow } from '../server/window.ts'
import type { Ref, Store } from '../server/persistence/records.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'

const env = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}
const record = {
  ndr_id: 'same',
  awb: '001',
  status: 'open',
  attempted_at: '2026-12-21T01:00:00Z',
  brand: 'sample',
  reason_code: 'reason',
}
const identified = { phone: '+91' + '98'.repeat(5) }
const domestic = { phone: identified.phone.slice(3) }
function reader(known = true, customer = identified) {
  return createTmsClient({
    reliability: createTmsReliability(),
    fetch: async url => {
      const awb = new URL(String(url)).searchParams.get('awb')
      const ndr_id = awb === '001' ? 'same' : 'ndr-' + awb
      return Response.json({
        data: [{ ...record, awb, ndr_id, customer: known ? customer : null }],
        next_page: null,
      })
    },
  })
}

async function version(store: Store, ref: Ref) {
  const row = await conversations(store.pool, store.config).load(ref)
  assert(row)
  return row.version
}

export async function persistenceChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  stage('identity')
  const db = { pool, config: persistenceConfig(env) }
  const otherDb = { pool: second, config: persistenceConfig(env) }
  const store = conversations(pool, db.config)
  const restarted = conversations(second, otherDb.config)
  const tms = reader()
  const input = { scope: 'evaluator' as const, apiKey: 'synthetic-a', awb: '001' }
  const [first, duplicate] = await Promise.all([store.start(tms, input), restarted.start(reader(true, domestic), input)])
  const other = await store.start(reader(true, domestic), { ...input, apiKey: 'synthetic-b' })
  assert(first && other && duplicate)
  assert(first.id !== other.id && first.tenant !== other.tenant)
  assert(first.id === duplicate.id && first.token === duplicate.token)
  const customerRef = async (tenant: string) => (await pool.query<{ customer_ref: Buffer }>(
    "SELECT customer_ref FROM ndr_events WHERE tenant_id=$1 AND ndr_id='same'", [tenant])).rows[0]?.customer_ref
  assert.deepEqual(await customerRef(first.tenant), db.config.customer(first.tenant, identified.phone))
  assert.deepEqual(await customerRef(other.tenant), db.config.customer(other.tenant, identified.phone))
  assert.notDeepEqual(await customerRef(first.tenant), await customerRef(other.tenant))
  await assert.rejects(restarted.start(reader(true, { phone: '9000000002' }), input), { message: 'Shipment identity conflict' })
  assert.deepEqual(await customerRef(first.tenant), db.config.customer(first.tenant, identified.phone))
  assert.equal(await restarted.load({ ...first, tenant: other.tenant }), null)
  assert.equal(await restarted.load({ ...other, tenant: first.tenant }), null)
  assert.equal(await restarted.load({ ...other, scope: 'demo' }), null)
  assert.equal((await restarted.resume(first.token!))?.id, first.id)
  assert.equal(await restarted.resume(first.id), null)
  assert((await restarted.credential(first)) === input.apiKey)
  assert.equal(await restarted.start({ lookupNdr: async () => ({ kind: 'authentication' }) }, input), null)
  assert.equal((await pool.query('SELECT 1 FROM conversations')).rowCount, 2)
  const demo = await store.start(tms, { ...input, scope: 'demo', tenant: 'configured-demo' })
  assert(demo && !demo.token && demo.id !== first.id)
  assert.equal(await store.load({ ...first, tenant: demo.tenant, scope: 'demo' }), null)
  await assert.rejects(store.start(tms, { ...input, scope: 'demo', tenant: demo.tenant, apiKey: 'changed' }))
  const raw = await pool.query('SELECT * FROM conversations')
  assert(!JSON.stringify(raw.rows).includes(first.token!))
  assert(!raw.rows.some(row => row.credential_ciphertext?.includes(input.apiKey)))

  // Ciphertext copied from a different conversation must fail authentication even with the same master key.
  const otherGrant = raw.rows.find(row => row.conversation_id === other.id).credential_ciphertext
  const swap = (bytes: Buffer) =>
    pool.query('UPDATE conversations SET credential_ciphertext=$1 WHERE conversation_id=$2', [bytes, other.id])
  await swap(raw.rows.find(row => row.conversation_id === first.id).credential_ciphertext)
  await assert.rejects(restarted.resume(other.token!), { message: 'Protected record unavailable' })
  await swap(otherGrant)
  assert.equal((await restarted.resume(other.token!))?.id, other.id)
  await assert.rejects(
    pool.query("INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor) VALUES ($1,$2,1,'customer')", [
      other.tenant,
      first.id,
    ]),
    { code: '23503' },
  )
  assert.equal(
    await restarted.start({ lookupNdr: async () => ({ kind: 'ambiguous' }) }, { ...input, apiKey: 'unknown' }),
    null,
  )
  assert.equal((await pool.query("SELECT 1 FROM tenants WHERE scope='evaluator'")).rowCount, 2)
  await pool.query('UPDATE conversations SET session_expires_at=now() WHERE conversation_id=$1', [other.id])
  assert.equal(await restarted.resume(other.token!), null)
  assert((await store.credential(other)) === 'synthetic-b')
  await pool.query(
    "UPDATE conversations SET session_expires_at=now()+interval '1 day',credential_expires_at=now() WHERE conversation_id=$1",
    [other.id],
  )
  assert.equal(await restarted.resume(other.token!), null)
  assert.equal(await store.credential(other), null)
  await pool.query(
    "UPDATE conversations SET credential_expires_at=now()+interval '1 day' WHERE conversation_id=$1",
    [other.id],
  )
  assert(await restarted.resume(other.token!))
  await store.revoke(other)
  assert.equal(await restarted.resume(other.token!), null)
  assert.equal(await store.credential(other), null)
  assert.equal(await store.start(tms, { ...input, apiKey: 'synthetic-b' }), null)

  stage('conversations')
  const beforeInbound = await version(db, first)
  await Promise.all([store.inbound(first, 'SENTINEL'), restarted.inbound(first, 'test')])
  assert.deepEqual(
    (await store.messages(first)).map(m => m.sequence),
    ['1', '2'],
  )
  assert(
    !(await pool.query('SELECT content_ciphertext FROM messages')).rows.some(r =>
      r.content_ciphertext.includes('SENTINEL'),
    ),
  )
  assert.equal(await store.reply(first, beforeInbound, 'stale'), false)
  assert.deepEqual(await restarted.messages({ ...first, tenant: other.tenant }), [])
  const history = await store.timeline(first, 'same')
  assert.deepEqual(
    history.map(e => e.event_type),
    ['conversation_started', 'message_received', 'message_received'],
  )
  assert(BigInt(history[1].event_id) < BigInt(history[2].event_id))
  assert(!JSON.stringify(await store.timeline(first, 'same')).includes('SENTINEL'))
  assert.deepEqual(await store.timeline({ ...first, scope: 'demo' }, 'same'), [])
  stage('actions')
  await actionChecks(db, otherDb, first)
  assert.equal(await store.start(tms, input), null)
  assert.equal(await store.resume(first.token!), null)
  assert.equal(
    (
      await pool.query(
        `SELECT 1 FROM messages WHERE conversation_id=$1
    AND purge_after>now()+interval '44 days'`,
        [first.id],
      )
    ).rowCount,
    4,
  )
  await pool.query('UPDATE messages SET purge_after=now() WHERE conversation_id=$1', [first.id])
  await store.purgeExpired()
  assert.deepEqual(await store.messages(first), [])

  stage('proposals')
  await confirmationChecks(db, otherDb)
  stage('jobs_and_stop')
  await jobsAndStop(db, otherDb, demo)
  stage('retention')
  await retentionChecks(db, otherDb)
  stage('remediation')
  await remediationChecks(db, otherDb, stage)
  stage('quota')
  await quotaChecks(db, otherDb)
}

// Verify contention in PostgreSQL, with the first caller already queued before starting the second.
async function contend<A, B>(pool: Pool, ref: Ref, first: () => Promise<A>, second: () => Promise<B>) {
  const blocker = await pool.connect()
  async function queued(count: number) {
    const until = performance.now() + 3000
    do {
      const result = await blocker.query(`WITH RECURSIVE waiters(pid) AS (
        SELECT pg_backend_pid() UNION
        SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid=ANY(pg_blocking_pids(a.pid))
        WHERE a.datname=current_database()
      ) SELECT count(*)-1 AS queued FROM waiters`)
      if (Number(result.rows[0].queued) >= count) return
      await blocker.query('SELECT pg_stat_clear_snapshot()')
    } while (performance.now() < until)
    throw Error('Expected competing transactions')
  }
  try {
    await blocker.query('BEGIN')
    await blocker.query('SELECT 1 FROM tenants WHERE tenant_id=$1 FOR UPDATE', [ref.tenant])
    const earlier = first()
    await queued(1)
    const later = second()
    await queued(2)
    return Promise.all([earlier, later] as const)
  } finally {
    await blocker.query('ROLLBACK').finally(() => blocker.release(true))
  }
}

async function actionChecks(db: Store, other: Store, ref: Ref) {
  const pool = db.pool
  const date = deliveryWindow(new Date()).find(d => d.eligible)!.date
  const change = { kind: 'reattempt' as const, date, slot: 'morning' as const }
  const first = await saveProposal(db, ref, { version: await version(db, ref), change, prompt: 'Morning?' })
  assert(first?.presented)
  const old = { version: await version(db, ref), proposal: 1, decision: 'confirm' as const }
  const next = await saveProposal(db, ref, {
    version: old.version,
    change: { ...change, slot: 'evening' },
    prompt: 'Evening?',
  })
  assert(next?.presented)
  const latest = { ...old, version: await version(db, ref), proposal: 2 }
  assert.equal(await confirmProposal(db, ref, old), null)
  assert.equal(await confirmProposal(db, ref, { ...latest, decision: 'ambiguous' }), null)
  assert.equal(await confirmProposal(db, ref, { ...latest, version: old.version }), null)
  await pool.query("ALTER TABLE actions ADD CONSTRAINT prevent_insert CHECK (kind <> 'reattempt')")
  await assert.rejects(confirmProposal(db, ref, latest))
  assert.equal((await loadProposal(db, ref))?.status, 'presented')
  await pool.query('ALTER TABLE actions DROP CONSTRAINT prevent_insert')
  const actions = await contend(
    pool,
    ref,
    () => confirmProposal(db, ref, latest),
    () => confirmProposal(other, ref, latest),
  )
  const action = actions[0]
  assert(action && action === actions[1] && action === (await confirmProposal(db, ref, latest)))
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE tenant_id=$1', [ref.tenant])).rowCount, 1)
  await assert.rejects(pool.query(`UPDATE proposals SET payload_ciphertext='altered' WHERE status='consumed'`))
  await assert.rejects(pool.query("UPDATE actions SET payload_ciphertext='tamper' WHERE action_id=$1", [action]))
  await assert.rejects(
    pool.query('UPDATE actions SET idempotency_key=gen_random_uuid() WHERE action_id=$1', [action]),
  )
  // A valid shipment FK alone would still allow attributing the outcome to a different proposal.
  await assert.rejects(
    pool.query(
      `INSERT INTO timeline_events(tenant_id,ndr_id,conversation_id,proposal_version,action_id,event_type,actor)
     SELECT tenant_id,ndr_id,conversation_id,1,action_id,'action_created','system'
     FROM actions WHERE action_id=$1`,
      [action],
    ),
  )
  const expire = () => pool.query('UPDATE actions SET lease_expires_at=now() WHERE action_id=$1', [action])
  const stale = await claimAction(db, ref)
  assert(stale)
  await expire()
  const claim = await claimAction(other, ref)
  assert(claim)
  assert.equal(await authorizeDispatch(db, stale), null)
  const dispatch = await authorizeDispatch(other, claim)
  assert(dispatch && JSON.parse(dispatch.body).slot === 'evening')
  assert.equal(await authorizeDispatch(other, claim), null)
  assert(await recordOutcome(other, claim, { retry: 'verified_safe', delayMs: 0 }))
  const retry = await claimAction(db, ref)
  assert(retry)
  const retried = await authorizeDispatch(db, retry)
  assert(retried && retried.body === dispatch.body && retried.idempotencyKey === dispatch.idempotencyKey)
  await expire()
  await recoverActions(other, ref)
  assert.equal(await claimAction(db, ref), null)
  assert.equal(await recordOutcome(db, retry, 'confirmed'), false)
  await assert.rejects(
    pool.query(
      `UPDATE actions SET state='pending',dispatch_started_at=NULL,
    next_retry_at=now() WHERE action_id=$1`,
      [action],
    ),
  )
  assert.equal((await conversations(pool, db.config).load(ref))?.state, 'needs_review')
  assert(await reconcile(other, ref, action, 'confirmed'))
  assert.equal(await reconcile(db, ref, action, 'rejected'), null)
  const timeline = await conversations(pool, db.config).timeline(ref, 'same')
  assert.equal(timeline.filter(row => row.event_type === 'action_succeeded').length, 1)
}

async function confirmationChecks(db: Store, other: Store) {
  const app = conversations(db.pool, db.config)
  const input = { scope: 'evaluator' as const, apiKey: 'synthetic-policy', awb: '001' }
  const ref = await app.start(reader(), input)
  assert(ref)
  const midnight = await app.start(reader(), { ...input, awb: 'calendar' })
  assert(midnight)
  const before = { ...db, businessClock: () => new Date('2026-12-25T23:59:59+05:30') }
  const draft = await saveProposal(before, midnight, {
    version: await version(db, midnight),
    change: { kind: 'reattempt', date: '2026-12-25' },
    prompt: 'Incomplete',
  })
  assert(draft && !draft.presented)
  assert.equal(
    await confirmProposal(before, midnight, {
      version: await version(db, midnight),
      proposal: draft.version,
      decision: 'confirm',
    }),
    null,
  )
  const today = await saveProposal(before, midnight, {
    version: await version(db, midnight),
    change: { kind: 'reattempt', slot: 'morning' },
    prompt: 'Today?',
  })
  assert(today?.presented)
  const after = { ...other, businessClock: () => new Date('2026-12-26T00:00:01+05:30') }
  assert.equal(
    await confirmProposal(after, midnight, {
      version: await version(db, midnight),
      proposal: today.version,
      decision: 'confirm',
    }),
    null,
  )
  assert.equal((await app.load(midnight))?.state, 'collecting')
  assert.equal(await claimAction(db, midnight), null)

  // A valid confirmation may sit in the queue until the requested day is no longer eligible.
  const delayed = await app.start(reader(), { ...input, awb: 'delayed' })
  assert(delayed)
  const scheduled = await saveProposal(before, delayed, {
    version: await version(db, delayed),
    change: { kind: 'reattempt', date: '2026-12-25', slot: 'evening' },
    prompt: 'Today?',
  })
  assert(scheduled?.presented)
  assert(
    await confirmProposal(before, delayed, {
      version: await version(db, delayed),
      proposal: scheduled.version,
      decision: 'confirm',
    }),
  )
  const expiredClaim = await claimAction(after, delayed)
  assert(expiredClaim)
  assert.equal(await authorizeDispatch(after, expiredClaim), null)
  assert.equal((await app.load(delayed))?.state, 'collecting')
  assert.equal(await claimAction(before, delayed), null)

  const initial = { version: await version(db, ref), change: { kind: 'prepaid' as const }, prompt: 'Prepaid?' }
  const expiresAt = new Date(Date.now() + 1000)
  assert((await saveProposal(db, ref, { ...initial, expiresAt }))?.presented)
  await delay(expiresAt.getTime() - Date.now() + 10)
  assert.equal(
    await confirmProposal(db, ref, { version: await version(db, ref), proposal: 1, decision: 'confirm' }),
    null,
  )
  assert.equal((await app.load(ref))?.state, 'collecting')
  const rto = await saveProposal(db, ref, {
    version: await version(db, ref),
    change: { kind: 'rto' },
    prompt: 'Return?',
  })
  assert(rto?.presented)
  const action = await confirmProposal(db, ref, {
    version: await version(db, ref),
    proposal: 2,
    decision: 'confirm',
  })
  assert(action)
  const claim = await claimAction(db, ref)
  assert(claim && (await authorizeDispatch(db, claim)))
  assert(await recordOutcome(db, claim, 'unconfirmed'))
  assert.equal(await claimAction(other, ref), null)
  await app.inbound(ref, 'STOP')
  await app.purgeExpired()
  const evidence = await db.pool.query(
    `SELECT state,dispatch_started_at,attempt_count,payload_ciphertext
    FROM actions WHERE action_id=$1`,
    [action],
  )
  assert.equal(evidence.rows[0].state, 'uncertain')
  assert(evidence.rows[0].dispatch_started_at && evidence.rows[0].payload_ciphertext)
  assert.equal(evidence.rows[0].attempt_count, 1)
  assert(await reconcile(other, ref, action, 'confirmed'))
  assert.equal(
    (await db.pool.query('SELECT close_reason FROM conversations WHERE conversation_id=$1', [ref.id])).rows[0]
      .close_reason,
    'stop',
  )
  assert.equal(await app.start(reader(), input), null)
}

async function jobsAndStop(db: Store, other: Store, demo: Ref) {
  const { pool, config } = db
  const app = conversations(pool, config)
  const input = { scope: 'demo' as const, tenant: demo.tenant, apiKey: 'synthetic-a', awb: '002' }
  const second = await app.start(reader(true, domestic), input)
  assert(second)
  const due = () => pool.query("UPDATE scheduled_jobs SET due_at=now() WHERE state='pending'")
  // The original persistence fixture starts a chat without a demo opening.
  await pool.query("UPDATE ndr_events SET reason_code='CUSTOMER_NOT_REACHABLE' WHERE tenant_id=$1 AND ndr_id='same'", [demo.tenant])
  assert(await app.reply(demo, await version(db, demo), 'Synthetic opening'))
  const initial = await version(db, demo)
  assert(await scheduleReminder(db, demo, initial))
  assert.equal(await scheduleReminder(db, demo, initial), false)
  await due()
  const claims = await Promise.all([claimJob(db, demo), claimJob(other, demo)])
  const stale = claims.find(Boolean)
  assert(stale && claims.filter(Boolean).length === 1)
  await pool.query("UPDATE scheduled_jobs SET lease_expires_at=now() WHERE state='leased'")
  const claim = await claimJob(other, demo)
  assert(claim)
  assert.equal(await completeJob(db, stale), false)
  assert(await completeJob(db, claim))
  const timing = await pool.query(
    `SELECT h.due_at >= r.completed_at + $2 * interval '1 millisecond' AS after_reminder
      FROM scheduled_jobs r JOIN scheduled_jobs h USING (tenant_id,conversation_id)
      WHERE r.conversation_id=$1 AND r.kind='reminder' AND h.kind='silence_handoff'`,
    [demo.id, config.handoffMs],
  )
  assert(timing.rows[0].after_reminder)
  assert.equal(await claimJob(db, demo), null)
  await due()
  const handoff = await claimJob(db, demo)
  assert(handoff && (await completeJob(db, handoff)))
  assert.equal((await app.load(demo))?.owner, 'human')
  assert.equal(await app.reply(demo, initial, 'stale'), false)

  assert(await scheduleReminder(db, second, await version(db, second)))
  await due()
  const late = await claimJob(db, second)
  assert(late)
  await app.inbound(second, 'reply')
  assert.equal(await completeJob(db, late), false)

  const draft = {
    kind: 'address_update' as const,
    line: 'SENTINEL',
    landmark: 'marker',
    city: 'town',
    pin: '123456',
  }
  const address = await saveProposal(db, second, {
    version: await version(db, second),
    change: draft,
    pinCheck: { pin: draft.pin, result: 'unserviceable' },
  })
  assert(address && !address.presented)
  const corrected = await saveProposal(db, second, {
    version: await version(db, second),
    change: { kind: 'address_update', pin: '654321' },
    pinCheck: { pin: '654321', result: 'serviceable' },
    prompt: 'Correct?',
  })
  assert(corrected?.presented)
  assert.deepEqual((await loadProposal(db, second))?.value, { ...draft, pin: '654321' })
  const action = await confirmProposal(db, second, {
    version: await version(db, second),
    proposal: 2,
    decision: 'confirm',
    pinCheck: { pin: '654321', result: 'serviceable' },
  })
  assert(action)
  const pending = await claimAction(db, second)
  assert(pending)
  const stops = await contend(
    pool,
    demo,
    () => recordStop(db, demo, true),
    () => recordStop(other, second, true),
  )
  assert(stops.every(result => result.suppressed))
  assert.equal(stops.filter(result => result.acknowledgementReserved).length, 1)
  assert.equal((await recordStop(db, demo, true)).acknowledgementReserved, false)
  assert.equal(await authorizeDispatch(db, pending), null)
  assert.equal(await app.start(reader(), input), null)
  assert.equal((await pool.query('SELECT 1 FROM suppressions WHERE tenant_id=$1', [demo.tenant])).rowCount, 1)
  assert.equal(
    (await pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND kind='opt_out'", [demo.tenant])).rowCount,
    2,
  )
  const optOut = await claimAction(db, demo)
  assert(optOut && (await authorizeDispatch(db, optOut)))
  assert(await recordOutcome(db, optOut, 'rejected'))
  assert((await app.load(second))?.suppressed)
  assert.equal(await app.reply(second, await version(db, second), 'late'), false)
  const ingest = (customer: { phone: string }, replay = false) => scanOpenNdrs(pool, {
    ...input,
    config,
    replay,
    maxPages: 1,
    reliability: createTmsReliability(),
    fetch: async () =>
      Response.json({
        page: 1,
        next_page: null,
        data: [{ ...record, ndr_id: 'third', awb: '003', customer }],
      }),
  })
  const page = await ingest(domestic)
  assert.equal(page.inserted, 1)
  const thirdCustomer = async () => (await pool.query("SELECT customer_ref FROM ndr_events WHERE tenant_id=$1 AND ndr_id='third'",
    [demo.tenant])).rows[0]?.customer_ref
  const expected = config.customer(demo.tenant, identified.phone)
  assert.deepEqual(await thirdCustomer(), expected)
  const conflict = await ingest({ phone: '9000000002' }, true)
  assert.equal(conflict.status, 'failed')
  assert.equal(conflict.stage, 'persist')
  assert.deepEqual(await thirdCustomer(), expected)
  assert.equal(
    (await pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND kind='opt_out'", [demo.tenant])).rowCount,
    3,
  )
  const missing = await app.start(reader(false), { ...input, awb: '004' })
  assert(missing)
  assert.equal(await scheduleReminder(db, missing, await version(db, missing)), false)
  await app.inbound(missing, 'STOP')
  assert((await app.load(missing))?.suppressed)
  // A shipment-level STOP cannot authorize opt-out on another NDR in the same tenant.
  await assert.rejects(
    pool.query(
      `INSERT INTO actions (tenant_id, ndr_id, action_id, kind, suppression_id, shipment_ref,
       payload_ciphertext, idempotency_key)
     SELECT tenant_id, 'same', gen_random_uuid(), 'opt_out', suppression_id, target_ref,
       'synthetic', gen_random_uuid() FROM suppressions WHERE tenant_id=$1 AND target_type='ndr'`,
      [demo.tenant],
    ),
  )
  const later = { ...input, tenant: 'late-match', apiKey: 'late' }
  const unknown = await app.start(reader(false), later)
  const known = await app.start(reader(), { ...later, awb: '005' })
  assert(unknown && known)
  assert.equal(await app.reply(unknown, '1', 'outreach'), false)
  const reserved = await app.inbound(unknown, 'STOP', 'ta', { allowAcknowledgement: true })
  assert(reserved.accepted && reserved.acknowledgementReserved)
  assert.equal(await app.start(reader(true, domestic), later), null)
  const promoted = await pool.query(
    `SELECT count(*)=2 AND count(ack_reserved_at)=2
    AND min(ack_reserved_at)=max(ack_reserved_at) AS preserved FROM suppressions WHERE tenant_id=$1`,
    [later.tenant],
  )
  assert(promoted.rows[0].preserved)
  assert.equal(
    (await app.inbound(known, 'STOP', 'hi', { allowAcknowledgement: true })).acknowledgementReserved,
    false,
  )
  assert.equal(
    (await pool.query('SELECT language FROM messages WHERE conversation_id=$1', [unknown.id])).rows[0].language,
    'ta',
  )
  assert((await app.load(known))?.suppressed)
  const syncBefore = await pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND kind='opt_out'", [
    later.tenant,
  ])
  assert.equal(syncBefore.rowCount, 2)
  await app.inbound(unknown, 'STOP')
  assert.equal(
    (await pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND kind='opt_out'", [later.tenant])).rowCount,
    2,
  )
  const takeover = await app.start(reader(), { ...input, tenant: 'separate', apiKey: 'different' })
  assert(takeover)
  assert(await scheduleReminder(db, takeover, await version(db, takeover)))
  await due()
  const interrupted = await claimJob(db, takeover)
  assert(interrupted)
  const operator = randomUUID()
  const captured = await version(db, takeover)
  const [owned, posted] = await contend(
    pool,
    takeover,
    () => app.takeover(takeover, captured, operator),
    () => conversations(other.pool, other.config).reply(takeover, captured, 'stale bot result'),
  )
  assert(owned && !posted)
  assert.equal(await completeJob(other, interrupted), false)
  assert(await app.reply(takeover, await version(db, takeover), 'human', operator))
  assert((await app.inbound(takeover, 'STOP')).suppressed)
  assert.equal((await app.messages(takeover)).at(-1)?.text, 'STOP')
  assert.equal(await app.reply(takeover, await version(db, takeover), 'late human', operator), false)
  assert.equal((await recordStop(db, takeover, true)).acknowledgementReserved, false)

  const silent = await app.start(reader(), { ...input, tenant: 'silent', apiKey: 'synthetic-silent' })
  assert(silent && (await scheduleReminder(db, silent, await version(db, silent))))
  await due()
  const reminder = await claimJob(other, silent)
  assert(reminder)
  const [stopped, completed] = await contend(
    pool,
    silent,
    () => app.inbound(silent, 'STOP'),
    () => completeJob(other, reminder),
  )
  assert(stopped.suppressed && !completed)
  assert.equal(await claimJob(other, silent), null)
  assert.equal(
    (await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE tenant_id=$1', [silent.tenant])).rows[0]
      .cancel_reason,
    'stop',
  )
  assert(!(await app.timeline(silent, 'ndr-002')).some(event => event.event_type === 'reminder_recorded'))
}

async function retentionChecks(db: Store, other: Store) {
  const app = conversations(db.pool, db.config)
  const restarted = conversations(other.pool, other.config)
  const input = { scope: 'evaluator' as const, apiKey: 'synthetic-lifetime', awb: '001' }
  const ref = await app.start(reader(), input)
  assert(ref?.token)
  const metadata = async (id: string) =>
    (
      await db.pool.query(
        `SELECT credential_expires_at,session_expires_at,
     credential_expires_at-created_at=interval '1080 hours' AS credential_lifetime,
     session_expires_at-created_at=interval '1080 hours' AS session_lifetime,
     revoked_at IS NOT NULL AS revoked,closed_at IS NOT NULL AS closed,
     credential_ciphertext IS NULL AND token_digest IS NULL AS cleared
     FROM conversations WHERE conversation_id=$1`,
        [id],
      )
    ).rows[0]
  const original = await metadata(ref.id)
  assert(original.credential_lifetime && original.session_lifetime)
  await db.pool.query("UPDATE conversations SET updated_at=now()-interval '40 days' WHERE conversation_id=$1", [
    ref.id,
  ])
  assert((await restarted.resume(ref.token))?.id === ref.id)
  assert((await restarted.start(reader(), input))?.token === ref.token)
  assert.deepEqual(await metadata(ref.id), original)
  assert(await app.reply(ref, await version(db, ref), 'synthetic'))
  assert(await scheduleReminder(db, ref, await version(db, ref)))
  const { rows: [evalJob] } = await db.pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()
    WHERE conversation_id=$1 RETURNING job_id`, [ref.id])
  assert.equal(await claimJob(db, ref), null)
  const lease = randomUUID()
  await db.pool.query(`UPDATE scheduled_jobs SET state='leased',lease_token=$2,
    lease_expires_at=clock_timestamp()+interval '30 seconds' WHERE job_id=$1`, [evalJob.job_id, lease])
  assert.equal(await completeJob(db, { ...ref, job: evalJob.job_id, lease }), false)
  assert.equal((await app.messages(ref)).length, 1)
  await db.pool.query('UPDATE conversations SET credential_expires_at=now() WHERE conversation_id=$1', [ref.id])
  assert.equal(await restarted.resume(ref.token), null)
  assert.equal(await restarted.credential(ref), null)
  await restarted.purgeExpired()
  const expired = await metadata(ref.id)
  assert(expired.closed && expired.revoked && expired.cleared)
  assert.equal(
    (await db.pool.query('SELECT state FROM scheduled_jobs WHERE conversation_id=$1', [ref.id])).rows[0].state,
    'cancelled',
  )
  const retained = await db.pool.query(
    `SELECT 1 FROM messages m JOIN conversations c USING(tenant_id,conversation_id)
    WHERE conversation_id=$1 AND m.content_ciphertext IS NOT NULL AND m.purge_after=c.closed_at+interval '1080 hours'`,
    [ref.id],
  )
  assert.equal(retained.rowCount, 1)
  await db.pool.query('UPDATE messages SET purge_after=now() WHERE conversation_id=$1', [ref.id])
  await app.purgeExpired()
  assert.equal(
    (await db.pool.query('SELECT content_ciphertext FROM messages WHERE conversation_id=$1', [ref.id])).rows[0]
      .content_ciphertext,
    null,
  )
  const session = await app.start(reader(), { ...input, awb: '002' })
  assert(session?.token)
  await db.pool.query('UPDATE conversations SET session_expires_at=now() WHERE conversation_id=$1', [session.id])
  await app.purgeExpired()
  assert((await metadata(session.id)).closed)
  assert.equal(await restarted.resume(session.token), null)
  assert((await restarted.credential(session)) === input.apiKey)
  const pending = await app.start(reader(), { ...input, awb: '003' })
  assert(pending)
  const proposal = await saveProposal(db, pending, {
    version: await version(db, pending),
    change: { kind: 'prepaid' },
    prompt: 'Prepaid?',
  })
  assert(proposal?.presented)
  const action = await confirmProposal(db, pending, {
    version: await version(db, pending),
    proposal: proposal.version,
    decision: 'confirm',
  })
  assert(action)
  const claim = await claimAction(db, pending)
  assert(claim)
  await app.revoke(pending)
  await app.revoke(pending)
  await restarted.purgeExpired()
  const revoked = await metadata(pending.id)
  assert(revoked.closed && revoked.revoked && revoked.cleared)
  assert.equal(
    (await app.timeline(pending, 'ndr-003')).filter(row => row.event_type === 'grant_revoked').length,
    1,
  )
  assert.equal(await authorizeDispatch(other, claim), null)
  assert.equal(
    (
      await db.pool.query(
        "SELECT 1 FROM actions WHERE action_id=$1 AND state='failed' AND payload_ciphertext IS NOT NULL AND dispatch_started_at IS NULL",
        [action],
      )
    ).rowCount,
    1,
  )
}

async function quotaChecks(db: Store, other: Store) {
  const a = postgresLimiter(db.pool, db.config)
  const b = postgresLimiter(other.pool, other.config)
  const id = a.fingerprint('quota-test')
  assert(id === b.fingerprint('quota-test'))
  const results = await Promise.all(
    Array.from({ length: 32 }, (_, i) => (i % 2 ? a : b).tryAcquire(id, 'background')),
  )
  assert.equal(results.filter(r => r.kind === 'admitted').length, 24)
  for (let i = 0; i < 6; i++) assert.equal((await b.tryAcquire(id, 'interactive')).kind, 'admitted')
  assert.equal((await a.tryAcquire(id, 'interactive')).kind, 'deferred')
  await Promise.all([a.imposeCooldown(id, 120000), b.imposeCooldown(id, 2000)])
  const result = await postgresLimiter(other.pool, other.config).tryAcquire(id, 'interactive')
  assert(result.kind === 'deferred' && result.source === 'upstream' && result.delayMs > 110000)
  const reliability = createTmsReliability({ limiter: a })
  let attempts = 0
  const afterRestart = createTmsReliability({ limiter: b })
  // Saturate the five application connections. The scan must use independent admission capacity.
  const held = await Promise.all(Array.from({ length: 4 }, () => db.pool.connect()))
  try {
    const scan = await scanOpenNdrs(db.pool, {
      tenant: 'saturation',
      apiKey: 'saturation-test',
      reliability: afterRestart,
      config: db.config,
      maxPages: 1,
      dryRun: true,
      fetch: async () => {
        assert.equal(db.pool.idleCount, 0)
        return Response.json({ page: 1, next_page: null, data: [] })
      },
    })
    assert.equal(scan.status, 'complete')
  } finally {
    for (const client of held) client.release()
  }
  const sameKey = 'shared-quota'
  await Promise.all(
    Array.from({ length: 24 }, () =>
      reliability.read(
        async () => Response.json({}),
        sameKey,
        {},
        { priority: 'background', deferRateLimit: true },
      ),
    ),
  )
  const attempt = await afterRestart.read(
    async () => {
      throw Error('blocked')
    },
    sameKey,
    {},
    { priority: 'background', deferRateLimit: true },
  )
  assert.equal(attempt.kind, 'rate_limit')
  const interactive = await afterRestart.read(async () => Response.json({}), sameKey, {})
  assert.equal(interactive.kind, 'ok')
  const tenant = 'paced-synthetic'
  const paced = await scanOpenNdrs(db.pool, {
    tenant,
    config: db.config,
    apiKey: sameKey,
    reliability: afterRestart,
    wait: true,
    waitBudgetMs: 5000,
    maxPages: 1,
    fetch: async () => {
      attempts++
      throw Error('Unexpected attempt')
    },
  })
  assert.equal(paced.error, 'wait_budget_exhausted')
  assert.equal(paced.status, 'rate_limit')
  assert.equal(paced.resumable, true)
  assert.equal(attempts, 0)
  const lock = await other.pool.query('SELECT pg_try_advisory_xact_lock(174302,hashtext($1)) AS available', [
    tenant,
  ])
  assert.equal(lock.rows[0].available, true)
  const response = await reliability.read(
    async () => {
      attempts++
      return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
    },
    'cooldown',
    {},
  )
  assert.equal(response.kind, 'http_failure')
  assert.equal(attempts, 1)
  const blocked = await b.tryAcquire(b.fingerprint('cooldown'), 'interactive')
  assert(blocked.kind === 'deferred' && blocked.source === 'upstream')
  // Force a response to arrive after caller cancellation, then observe it from a second pool.
  const controller = new AbortController()
  let reply!: (response: Response) => void
  const pending = new Promise<Response>(resolve => {
    reply = resolve
  })
  let saved!: () => void
  const persisted = new Promise<void>(resolve => {
    saved = resolve
  })
  const cancellable = createTmsReliability({
    limiter: {
      ...a,
      async imposeCooldown(id, delayMs) {
        await a.imposeCooldown(id, delayMs)
        saved()
      },
    },
  })
  const cancelled = await cancellable.read(
    async () => {
      controller.abort()
      return pending
    },
    'late',
    {},
    { signal: controller.signal },
  )
  assert.equal(cancelled.kind, 'cancelled')
  reply(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
  const timeout = new AbortController()
  try {
    await Promise.race([
      persisted,
      delay(3000, undefined, { signal: timeout.signal }).then(() => assert.fail('Late cooldown lost')),
    ])
  } finally {
    timeout.abort()
  }
  const late = await b.tryAcquire(b.fingerprint('late'), 'interactive')
  assert(late.kind === 'deferred' && late.source === 'upstream')
  const discarded = a.fingerprint('obsolete')
  const retained = a.fingerprint('retained')
  await db.pool.query(
    `INSERT INTO tms_rate_limits(quota_ref,updated_at,cooldown_until_ms)
    VALUES (decode($1,'hex'),now()-interval '2 days',NULL),
           (decode($2,'hex'),now()-interval '2 days',extract(epoch FROM now())*1000+60000)`,
    [discarded, retained],
  )
  await conversations(db.pool, db.config).purgeExpired()
  const idle = await db.pool.query(
    "SELECT encode(quota_ref,'hex') AS ref FROM tms_rate_limits WHERE quota_ref IN (decode($1,'hex'),decode($2,'hex'))",
    [discarded, retained],
  )
  assert.deepEqual(idle.rows, [{ ref: retained }])

  // Admission succeeds, then a database constraint simulates an outage limited to cooldown writes.
  await db.pool.query(
    'ALTER TABLE tms_rate_limits ADD CONSTRAINT unavailable CHECK (cooldown_until_ms IS NULL) NOT VALID',
  )
  let providerAttempts = 0
  const limited = () =>
    reliability.read(
      async () => {
        providerAttempts++
        return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
      },
      'cooldown-outage',
      {},
      { maxAttempts: 3 },
    )
  const upstream = await limited()
  assert(
    upstream.kind === 'http_failure' &&
      upstream.status === 429 &&
      upstream.cooldownError === 'quota_coordination_unavailable',
  )
  assert.equal(upstream.rateLimitSource, 'upstream')
  assert.equal(upstream.retryAfterSeconds, 20)
  assert.equal((await limited()).kind, 'quota_coordination_unavailable')
  await db.pool.query('ALTER TABLE tms_rate_limits DROP CONSTRAINT unavailable')
  assert.equal((await limited()).kind, 'rate_limit')
  assert.equal((await b.tryAcquire(b.fingerprint('cooldown-outage'), 'interactive')).kind, 'deferred')
  assert.equal(providerAttempts, 1)

  // Hold a quota row through the caller's deadline. A late reservation remains charged.
  const blockedId = b.fingerprint('deadline')
  await b.tryAcquire(blockedId, 'interactive')
  const blocker = await db.pool.connect()
  let lateReservation: ReturnType<typeof b.tryAcquire> | undefined
  const delayed = createTmsReliability({
    limiter: {
      ...b,
      tryAcquire: (id, priority) => {
        lateReservation = b.tryAcquire(id, priority)
        return lateReservation
      },
    },
  })
  try {
    await blocker.query('BEGIN')
    await blocker.query("SELECT 1 FROM tms_rate_limits WHERE quota_ref=decode($1,'hex') FOR UPDATE", [blockedId])
    const timeout = await delayed.read(
      async () => {
        providerAttempts++
        return Response.json({})
      },
      'deadline',
      {},
      { timeoutMs: 30 },
    )
    assert.equal(timeout.kind, 'timeout')
  } finally {
    await blocker.query('ROLLBACK').finally(() => blocker.release())
  }
  assert(lateReservation && (await lateReservation).kind === 'admitted')
  assert.equal(providerAttempts, 1)
  const charged = await db.pool.query(
    "SELECT cardinality(attempt_times) AS attempts FROM tms_rate_limits WHERE quota_ref=decode($1,'hex')",
    [blockedId],
  )
  assert.equal(charged.rows[0].attempts, 2)
  const expired = a.fingerprint('boundary')
  await db.pool.query(
    `INSERT INTO tms_rate_limits(quota_ref,attempt_times)
    VALUES (decode($1,'hex'),array_fill(now()-interval '60 seconds',ARRAY[30]))`,
    [expired],
  )
  assert.equal((await b.tryAcquire(expired, 'interactive')).kind, 'admitted')
  await b.imposeCooldown(expired, Number.MAX_SAFE_INTEGER * 1000)
  const extreme = await a.tryAcquire(expired, 'interactive')
  assert(extreme.kind === 'deferred' && extreme.delayMs > 1e18)
}

async function remediationChecks(db: Store, other: Store, stage: (name: string) => void) {
  const app = conversations(db.pool, db.config)
  const start = async (label: string) => {
    const ref = await app.start(reader(), { scope: 'demo', tenant: label, apiKey: 'key-' + label, awb: '001' })
    assert(ref)
    return ref
  }
  const confirmed = async (label: string) => {
    const ref = await start(label)
    const offered = await saveProposal(db, ref, {
      version: await version(db, ref),
      change: { kind: 'prepaid' },
      prompt: 'Prepaid?',
    })
    assert(offered?.presented)
    const decision = { version: await version(db, ref), proposal: offered.version, decision: 'confirm' as const }
    const [id, duplicate] = await contend(
      db.pool,
      ref,
      () => confirmProposal(db, ref, decision),
      () => confirmProposal(other, ref, decision),
    )
    assert(id && id === duplicate)
    const keys = await db.pool.query('SELECT idempotency_key FROM actions WHERE tenant_id=$1', [ref.tenant])
    assert.equal(keys.rowCount, 1)
    return { ref, id, key: keys.rows[0].idempotency_key }
  }
  stage('confirmed_followup')
  for (const before of [true, false]) {
    const { ref, key } = await confirmed('thanks-' + before)
    const captured = await version(db, ref)
    if (before) await app.inbound(ref, 'ok thanks')
    const claim = await claimAction(other, ref)
    assert(claim)
    if (!before) await app.inbound(ref, 'ok thanks')
    assert.equal(await app.reply(ref, captured, 'late'), false)
    const dispatch = await authorizeDispatch(db, claim)
    assert(dispatch && dispatch.idempotencyKey === key)
    await app.inbound(ref, 'STOP')
    assert(await recordOutcome(other, claim, 'unconfirmed'))
    assert.equal((await app.load(ref))?.state, 'closed')
    assert((await app.timeline(ref, 'same')).some(e => e.event_type === 'action_uncertain'))
  }
  const unrelatedTurn = await confirmed('unrelated-turn')
  await app.inbound(unrelatedTurn.ref, 'Another shipment?', undefined, { pendingIntent: 'unrelated' })
  const accepted = await claimAction(db, unrelatedTurn.ref)
  assert(accepted && (await authorizeDispatch(db, accepted))?.idempotencyKey === unrelatedTurn.key)
  stage('authorization_controls')
  for (const control of ['STOP', 'takeover', 'change the address', 'cancel']) {
    const { ref } = await confirmed('control-' + control.replaceAll(' ', '-'))
    const claim = await claimAction(db, ref)
    assert(claim)
    if (control === 'takeover') assert(await app.takeover(ref, await version(db, ref), randomUUID()))
    else await app.inbound(ref, control)
    assert.equal(await authorizeDispatch(other, claim), null)
    if (control !== 'STOP' && control !== 'takeover') assert.equal((await app.load(ref))?.state, 'needs_review')
  }
  stage('cross_shipment_opt_out')
  const input = { scope: 'evaluator' as const, apiKey: 'synthetic-opt-out', awb: '001' }
  const a = await app.start(reader(), input)
  assert(a)
  await app.inbound(a, 'STOP', 'hi')
  assert.equal((await app.messages(a)).at(-1)?.text, 'STOP')
  assert.equal((await app.timeline(a, 'same')).filter(e => e.event_type === 'message_received').length, 1)
  const first = await claimAction(db, a)
  assert(first && (await authorizeDispatch(db, first)))
  assert(await recordOutcome(db, first, 'rejected'))
  assert.equal(await app.start(reader(), { ...input, awb: 'B' }), null)
  const b = await claimAction(other, a)
  assert(b && b.credentialConversationId === a.id)
  assert.equal((await db.pool.query('SELECT 1 FROM conversations WHERE tenant_id=$1', [a.tenant])).rowCount, 1)
  const target = await authorizeDispatch(db, b)
  assert(target && JSON.parse(target.body).awb === 'B')
  assert(await recordOutcome(db, b, 'rejected'))
  assert.equal(await app.start(reader(), { ...input, awb: 'C' }), null)
  const c = await claimAction(db, a)
  assert(c)
  await app.revoke(a)
  assert.equal(await authorizeDispatch(other, c), null)
  const missing = await db.pool.query(
    'SELECT state,attempt_count,dispatch_started_at FROM actions WHERE action_id=$1',
    [c.action],
  )
  assert.deepEqual(missing.rows[0], { state: 'blocked', attempt_count: 0, dispatch_started_at: null })
  assert.equal(await claimAction(db, a), null)
  const unrelated = await app.start(reader(), { ...input, apiKey: 'other-opt-out' })
  assert(unrelated)
  assert.equal(await app.credential({ ...a, id: unrelated.id }), null)
  assert.equal(await claimAction(other, a), null)
  // A valid new grant can come from another customer in the same tenant.
  const fresh = await app.start(reader(false), { ...input, awb: 'unrelated' })
  assert(fresh)
  const renewed = await claimAction(other, a)
  assert(renewed && renewed.action === c.action && renewed.credentialConversationId === fresh.id)
  await db.pool.query('UPDATE conversations SET credential_expires_at=now() WHERE conversation_id=$1', [fresh.id])
  assert.equal(await authorizeDispatch(other, renewed), null)
  assert.equal(await claimAction(other, a), null)
  assert.equal(await app.start(reader(), { ...input, awb: 'D' }), null)
  assert.equal(await claimAction(other, a), null)
  assert.equal(
    (
      await db.pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND block_reason='authorization_required'", [
        a.tenant,
      ])
    ).rowCount,
    2,
  )
  const valid = await app.start(reader(false), { ...input, awb: 'renewed' })
  assert(valid)
  const recovered = await claimAction(other, a)
  assert(recovered && recovered.credentialConversationId === valid.id)
  const replay = await authorizeDispatch(db, recovered)
  assert(replay && replay.attempt === 1)
  const closed = await app.start(reader(), { ...input, apiKey: 'closed-stop' })
  assert(closed && (await app.finish(closed, await version(db, closed))))
  for (let n = 0; n < 2; n++) {
    const stop = await app.inbound(closed, 'STOP', 'hi', { allowAcknowledgement: true })
    assert(stop.suppressed && !stop.acknowledgementReserved)
  }
  const closedClaim = await claimAction(other, closed)
  assert(closedClaim && closedClaim.credentialConversationId === closed.id)
  assert(await authorizeDispatch(db, closedClaim))
  assert.equal(await claimAction(other, closed), null)
  assert.equal((await app.messages(closed)).length, 1)
  stage('pin_recheck')
  const address = await start('recheck')
  const change = {
    kind: 'address_update' as const,
    line: 'marker',
    city: 'city',
    landmark: 'landmark',
    pin: '123456',
  }
  const pinCheck = { pin: change.pin, result: 'serviceable' as const }
  const proposed = await saveProposal(db, address, {
    version: await version(db, address),
    change,
    pinCheck,
    prompt: 'Address?',
  })
  assert(proposed?.presented)
  const yes = { version: await version(db, address), proposal: proposed.version, decision: 'confirm' as const }
  assert.equal(
    await confirmProposal(db, address, { ...yes, pinCheck: { ...pinCheck, result: 'unavailable' } }),
    null,
  )
  assert.deepEqual((await loadProposal(db, address))?.value, change)
  assert.equal(await claimAction(db, address), null)
  assert(await confirmProposal(db, address, { ...yes, pinCheck }))
  const rejected = await start('unserviceable')
  const invalid = await saveProposal(db, rejected, {
    version: await version(db, rejected),
    change,
    pinCheck,
    prompt: 'Address?',
  })
  assert(invalid?.presented)
  const attempt = { version: await version(db, rejected), proposal: invalid.version, decision: 'confirm' as const }
  assert.equal(
    await confirmProposal(db, rejected, { ...attempt, pinCheck: { ...pinCheck, result: 'unserviceable' } }),
    null,
  )
  assert.equal(await confirmProposal(db, rejected, { ...attempt, pinCheck }), null)
  assert.equal((await loadProposal(db, rejected))?.status, 'draft')
  assert.equal(await claimAction(db, rejected), null)
  const replaced = await saveProposal(db, rejected, {
    version: await version(db, rejected),
    change: { kind: 'address_update', pin: '654321' },
    pinCheck: { pin: '654321', result: 'serviceable' },
    prompt: 'Confirm replacement?',
  })
  assert(replaced?.presented)
  assert.deepEqual((await loadProposal(db, rejected))?.value, { ...change, pin: '654321' })
  stage('lease_limits')
  const action = await confirmed('lease-limit')
  const job = await start('lease-job')
  assert(await scheduleReminder(db, job, await version(db, job)))
  await db.pool.query('UPDATE scheduled_jobs SET due_at=now() WHERE conversation_id=$1', [job.id])
  for (let n = 0; n < 3; n++) {
    const leased = await claimAction(other, action.ref)
    const task = await claimJob(db, job)
    assert(leased && task)
    await db.pool.query('UPDATE actions SET lease_expires_at=now() WHERE action_id=$1', [leased.action])
    await db.pool.query('UPDATE scheduled_jobs SET lease_expires_at=now() WHERE job_id=$1', [task.job])
    assert.equal(await authorizeDispatch(db, leased), null)
    assert.equal(await completeJob(other, task), false)
  }
  assert.equal(await claimAction(other, action.ref), null)
  assert.equal(await claimJob(db, job), null)
  assert.equal(await claimAction(db, action.ref), null)
  assert.equal(await claimJob(other, job), null)
  const parked = await db.pool.query(
    'SELECT state,lease_recoveries,attempt_count,block_reason FROM actions WHERE action_id=$1',
    [action.id],
  )
  assert.deepEqual(parked.rows[0], {
    state: 'blocked',
    lease_recoveries: 2,
    attempt_count: 0,
    block_reason: 'lease_limit',
  })
  const parkedJob = await db.pool.query(
    'SELECT state,attempt_count FROM scheduled_jobs WHERE conversation_id=$1',
    [job.id],
  )
  assert.deepEqual(parkedJob.rows[0], { state: 'review', attempt_count: 3 })
  stage('clock_skew')
  const clock = await start('clock')
  const instant = (await db.pool.query('SELECT clock_timestamp() AS instant')).rows[0].instant.getTime()
  const now = Date.now
  try {
    Date.now = () => instant + 3600000
    assert(
      (
        await saveProposal(db, clock, {
          version: await version(db, clock),
          change: { kind: 'rto' },
          prompt: 'Future?',
          expiresAt: new Date(instant + 60000),
        })
      )?.presented,
    )
    Date.now = () => instant - 3600000
    assert.equal(
      (
        await saveProposal(db, clock, {
          version: await version(db, clock),
          change: { kind: 'rto' },
          prompt: 'Expired?',
          expiresAt: new Date(instant),
        })
      )?.presented,
      false,
    )
  } finally {
    Date.now = now
  }
  assert.equal(await loadProposal(db, clock), null)
  assert(
    (
      await saveProposal(db, clock, {
        version: await version(db, clock),
        change: { kind: 'prepaid' },
        prompt: 'Corrected?',
      })
    )?.presented,
  )
}
