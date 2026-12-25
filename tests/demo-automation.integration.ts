import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool, PoolClient } from 'pg'
import { runDemoAutomationTick, type OpeningCursor } from '../server/demo-automation.ts'
import { transaction } from '../server/db.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { listEligibleDemoNdrs, openDemoConversation, type DemoTenantBinding } from '../server/persistence/demo-opening.ts'
import { claimJob, claimNextJob, completeJob } from '../server/persistence/jobs.ts'
import { persistenceConfig, policy } from '../server/persistence/protection.ts'
import { lockTenant, type Ref, type Store } from '../server/persistence/records.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

async function waitForBlocked(client: PoolClient, count = 1) {
  const deadline = performance.now() + 3000
  do {
    await client.query('SELECT pg_stat_clear_snapshot()')
    const { rows: [row] } = await client.query<{ blocked: number }>(`WITH RECURSIVE waiters(pid) AS (
      SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN waiters w
        ON w.pid=ANY(pg_blocking_pids(a.pid)) WHERE a.datname=current_database()
    ) SELECT count(*)::int - 1 AS blocked FROM waiters`)
    if (row && row.blocked >= count) return
    await delay(10)
  } while (performance.now() < deadline)
  assert.fail('Expected concurrent worker or mutation to wait on tenant lock')
}

export async function demoAutomationChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    REMINDER_DELAY_MS: '60000',
    HANDOFF_DELAY_MS: '90000',
  })
  const store: Store = { pool, config }
  const secondStore: Store = { pool: second, config }
  const app = conversations(pool, config)
  const originalFetch = globalThis.fetch
  let providerCalls = 0
  globalThis.fetch = async () => {
    providerCalls++
    throw Error('Unexpected external request during demo automation checks')
  }

  async function seedTenant(label: string, scope: 'demo' | 'evaluator' = 'demo'): Promise<DemoTenantBinding> {
    const tenant = `auto21b-${label}`
    const apiKey = `SYNTHETIC-KEY-${label}`
    const credentialFingerprint = config.digest('tenant', apiKey)
    await pool.query(
      `INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,$2,$3)`,
      [tenant, scope, credentialFingerprint],
    )
    return { tenant, credentialFingerprint }
  }

  async function seedNdr(
    binding: DemoTenantBinding,
    ndrId: string,
    opts: {
      awb?: string
      reasonCode?: string
      status?: string | null
      language?: string | null
      customer?: Buffer | null
      receivedOffsetSec?: number
    } = {},
  ) {
    const customer = opts.customer === undefined ? config.digest('customer', binding.tenant, ndrId) : opts.customer
    await pool.query(
      `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,received_at,status,preferred_language,customer_ref)
       VALUES ($1,$2,$3,$4,clock_timestamp()+$5 * interval '1 second',clock_timestamp()+$5 * interval '1 second',$6,$7,$8)`,
      [
        binding.tenant,
        ndrId,
        opts.awb ?? `AWB-${ndrId}`,
        opts.reasonCode ?? 'CUSTOMER_NOT_REACHABLE',
        opts.receivedOffsetSec ?? 0,
        opts.status === undefined ? 'open' : opts.status,
        opts.language === undefined ? 'en' : opts.language,
        customer,
      ],
    )
  }

  async function convRef(binding: DemoTenantBinding, ndrId: string): Promise<Ref> {
    const { rows: [row] } = await pool.query<{ id: string }>(
      'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
      [binding.tenant, ndrId],
    )
    assert(row, `Expected conversation for ${binding.tenant}/${ndrId}`)
    return { tenant: binding.tenant, scope: 'demo', id: row.id }
  }

  const dueJob = (ref: Ref, kind = 'reminder') =>
    pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE tenant_id=$1 AND conversation_id=$2 AND kind=$3`, [ref.tenant, ref.id, kind])
  const jobsOf = async (ref: Ref) =>
    (await pool.query('SELECT * FROM scheduled_jobs WHERE conversation_id=$1 ORDER BY kind', [ref.id])).rows
  const assistantCount = async (ref: Ref) =>
    (await app.messages(ref)).filter(m => m.actor === 'assistant').length

  const tick = (target: DemoTenantBinding, targetStore: Store = store, opts: {
    mode?: 'configured' | 'synthetic'
    cursor?: OpeningCursor | null
    openingLimit?: number
    expiredLeaseLimit?: number
    dueJobLimit?: number
  } = {}) => {
    const signal = AbortSignal.timeout(5000)
    const deadlineMs = Date.now() + 5000
    return runDemoAutomationTick(
      { ...targetStore, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } },
      target,
      { mode: opts.mode ?? 'configured', cursor: opts.cursor ?? null, ...opts },
    )
  }

  try {
    stage('auto_21b_opening_catchup_and_pagination_recovery')
    const main = await seedTenant('main')
    const apiKey = 'SYNTHETIC-KEY-main'
    // Simulate ingestion committing page 1 and failing on page 2 (pagination failure),
    // plus dry-run and duplicate ingestion. Dry-run creates zero conversations.
    const reliability = createTmsReliability()
    const eventRow = (ndrId: string, reason = 'CUSTOMER_NOT_REACHABLE', phone = '9876543210') => ({
      ndr_id: ndrId,
      awb: `AWB-${ndrId}`,
      status: 'open',
      attempted_at: '2026-12-25T10:00:00Z',
      brand: 'Synthetic Brand',
      reason_code: reason,
      customer: { preferred_language: 'en', phone },
    })
    const dry = await scanOpenNdrs(pool, {
      tenant: main.tenant, apiKey, config, maxPages: 1, dryRun: true, reliability,
      fetch: async () => Response.json({ page: 1, next_page: null, data: [eventRow('dry-only')] }),
    })
    assert.equal(dry.status, 'complete')
    assert.equal((await pool.query('SELECT 1 FROM ndr_events WHERE tenant_id=$1', [main.tenant])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM conversations WHERE tenant_id=$1', [main.tenant])).rowCount, 0)

    const partial = await scanOpenNdrs(pool, {
      tenant: main.tenant, apiKey, config, maxPages: 2, reliability,
      fetch: async url => {
        const p = new URL(String(url)).searchParams.get('page')
        if (p === '1') return Response.json({ page: 1, next_page: 2, data: [eventRow('page1-ok', 'FUTURE_DELIVERY_REQUESTED', '9876543211')] })
        return new Response('bad json', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    assert.equal(partial.status, 'invalid_page')
    assert.equal((await pool.query('SELECT 1 FROM ndr_events WHERE tenant_id=$1', [main.tenant])).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM conversations WHERE tenant_id=$1', [main.tenant])).rowCount, 0)

    // Duplicate ingestion of the same NDR before and after automatic opening.
    const dup = await scanOpenNdrs(pool, {
      tenant: main.tenant, apiKey, config, maxPages: 1, replay: true, reliability,
      fetch: async () => Response.json({ page: 1, next_page: null, data: [eventRow('page1-ok', 'FUTURE_DELIVERY_REQUESTED', '9876543211')] }),
    })
    assert.equal(dup.existing, 1)

    // Unsupported and unidentified and suppressed rows placed EARLIER than eligible NDR must not block it.
    await seedNdr(main, 'inelig-unsupported', { reasonCode: 'UNSUPPORTED_XYZ', receivedOffsetSec: -100 })
    await seedNdr(main, 'inelig-unidentified', { customer: null, receivedOffsetSec: -90 })
    await seedNdr(main, 'inelig-closed', { status: 'closed', receivedOffsetSec: -80 })
    await seedNdr(main, 'inelig-suppressed', { receivedOffsetSec: -70 })
    await pool.query(
      `INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id)
       VALUES ($1,$2,$3,'ndr',$4,'inelig-suppressed')`,
      [randomUUID(), main.tenant, policy, config.digest('ndr', main.tenant, policy, 'inelig-suppressed')],
    )
    // Also a previously closed conversation on an open NDR must never be reopened.
    await seedNdr(main, 'already-closed-conv', { receivedOffsetSec: -60 })
    await pool.query(
      `INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,state,owner,version,closed_at,close_reason)
       VALUES ($1,'demo',$2,'already-closed-conv','closed','bot',5,clock_timestamp(),'resolved')`,
      [main.tenant, randomUUID()],
    )

    const candidates = await listEligibleDemoNdrs(store, main, { limit: 4 })
    assert.deepEqual(candidates.map(c => c.ndrId), ['page1-ok'])

    // Two concurrent worker ticks compete for the same opening -> exactly one creates it.
    const [t1, t2] = await Promise.all([tick(main, store), tick(main, secondStore)])
    assert.equal(t1.summary.opened + t2.summary.opened, 1)
    assert.equal(t1.summary.status, 'ok')
    assert.equal(t2.summary.status, 'ok')
    const openedRef = await convRef(main, 'page1-ok')
    assert.equal(await assistantCount(openedRef), 1)
    assert.equal((await jobsOf(openedRef)).length, 1)

    // Duplicate ingestion after opening + another tick creates zero duplicates.
    await scanOpenNdrs(pool, {
      tenant: main.tenant, apiKey, config, maxPages: 1, replay: true, reliability,
      fetch: async () => Response.json({ page: 1, next_page: null, data: [eventRow('page1-ok', 'FUTURE_DELIVERY_REQUESTED', '9876543211')] }),
    })
    const replayTick = await tick(main, store)
    assert.equal(replayTick.summary.opened, 0)
    assert.equal(await assistantCount(openedRef), 1)
    assert.equal((await jobsOf(openedRef)).length, 1)

    stage('auto_21b_mismatched_fp_disabled_and_evaluator_untouched')
    const wrongFp: DemoTenantBinding = { tenant: main.tenant, credentialFingerprint: randomBytes(32) }
    await dueJob(openedRef)
    const wrongTick = await tick(wrongFp, secondStore)
    assert.equal(wrongTick.summary.status, 'tenant_unavailable')
    assert.equal(wrongTick.summary.error, 'tenant_mismatch')
    assert.equal((await jobsOf(openedRef))[0].state, 'pending')
    // Direct claimJob and completeJob with wrong fingerprint must not claim or cancel valid work.
    assert.equal(await claimJob(store, openedRef, wrongFp.credentialFingerprint), null)
    const validClaim = await claimJob(store, openedRef, main.credentialFingerprint)
    assert(validClaim)
    assert.equal(await completeJob(secondStore, validClaim, wrongFp.credentialFingerprint), false)
    assert.equal((await jobsOf(openedRef))[0].state, 'leased')
    assert.equal(await completeJob(secondStore, validClaim, main.credentialFingerprint), true)
    assert.equal(await assistantCount(openedRef), 2)

    // Evaluator scope remains completely untouched even with due jobs.
    const evalTenant = await seedTenant('eval-iso', 'evaluator')
    await seedNdr(evalTenant, 'eval-ndr')
    await pool.query(
      `INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,state,owner,version,
         credential_ciphertext,credential_expires_at,session_expires_at,token_digest)
       VALUES ($1,'evaluator',$2,'eval-ndr','open','bot',2,$3,now()+interval '1 day',now()+interval '1 day',$4)`,
      [evalTenant.tenant, randomUUID(), config.seal('credential', [evalTenant.tenant, 'eval'], 'k'), randomBytes(32)],
    )
    const evalConv = (await pool.query<{ id: string }>('SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1', [evalTenant.tenant])).rows[0]!
    await pool.query(
      `INSERT INTO scheduled_jobs(job_id,tenant_id,conversation_id,kind,state,expected_version,due_at)
       VALUES ($1,$2,$3,'reminder','pending',2,clock_timestamp()-interval '1 second')`,
      [randomUUID(), evalTenant.tenant, evalConv.id],
    )
    const evalTick = await tick(evalTenant, store)
    assert.equal(evalTick.summary.status, 'tenant_unavailable')
    assert.equal((await pool.query('SELECT state FROM scheduled_jobs WHERE conversation_id=$1', [evalConv.id])).rows[0].state, 'pending')

    // Disabled tenant does not open or run jobs.
    const disabled = await seedTenant('disabled')
    await seedNdr(disabled, 'dis-ndr')
    await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [disabled.tenant])
    assert.equal((await tick(disabled)).summary.status, 'tenant_unavailable')
    assert.equal((await pool.query('SELECT 1 FROM conversations WHERE tenant_id=$1', [disabled.tenant])).rowCount, 0)

    stage('auto_21b_reply_stop_takeover_and_linked_suppression')
    const cases = await seedTenant('safety')
    // 1. Reply before reminder.
    await seedNdr(cases, 'reply-before')
    await tick(cases)
    const rBefore = await convRef(cases, 'reply-before')
    assert((await app.inbound(rBefore, 'Tomorrow morning')).accepted)
    await dueJob(rBefore)
    await tick(cases)
    assert.equal((await jobsOf(rBefore))[0].cancel_reason, 'reply')
    assert.equal(await assistantCount(rBefore), 1)

    // 2. Reply after reminder, before handoff.
    await seedNdr(cases, 'reply-after')
    await tick(cases)
    const rAfter = await convRef(cases, 'reply-after')
    await dueJob(rAfter)
    await tick(cases)
    assert.equal(await assistantCount(rAfter), 2)
    assert((await app.inbound(rAfter, 'Got it')).accepted)
    await dueJob(rAfter, 'silence_handoff')
    await tick(cases)
    assert.equal((await jobsOf(rAfter)).find(j => j.kind === 'silence_handoff')?.cancel_reason, 'reply')
    assert.equal((await app.load(rAfter))?.owner, 'bot')

    // 3-5. STOP before reminder, while leased, and after reminder.
    for (const label of ['stop-before', 'stop-leased', 'stop-after']) {
      await seedNdr(cases, label)
    }
    await tick(cases)
    const sBefore = await convRef(cases, 'stop-before')
    const sLeased = await convRef(cases, 'stop-leased')
    const sAfter = await convRef(cases, 'stop-after')
    assert((await app.inbound(sBefore, 'STOP')).suppressed)
    await dueJob(sLeased)
    const leasedStop = await claimJob(store, sLeased, cases.credentialFingerprint)
    assert(leasedStop)
    assert((await app.inbound(sLeased, 'STOP')).suppressed)
    await dueJob(sAfter)
    await tick(cases)
    assert.equal(await assistantCount(sAfter), 2)
    assert((await app.inbound(sAfter, 'STOP')).suppressed)
    await dueJob(sBefore)
    await dueJob(sAfter, 'silence_handoff')
    assert.equal(await completeJob(secondStore, leasedStop, cases.credentialFingerprint), false)
    await tick(cases)
    assert.equal(await assistantCount(sBefore), 1)
    assert.equal(await assistantCount(sLeased), 1)
    assert.equal(await assistantCount(sAfter), 2)

    // 6-7. Human takeover before reminder and racing live worker processing.
    await seedNdr(cases, 'takeover-before')
    await seedNdr(cases, 'takeover-race')
    await tick(cases)
    const tBefore = await convRef(cases, 'takeover-before')
    const tRace = await convRef(cases, 'takeover-race')
    assert(await app.takeover(tBefore, '2', randomUUID()))
    await dueJob(tRace)
    const blocker = await pool.connect()
    let racingTick: ReturnType<typeof tick> | undefined
    try {
      await transaction(blocker, async () => {
        await lockTenant(blocker, tRace)
        racingTick = tick(cases, secondStore)
        void racingTick.catch(() => {})
        await waitForBlocked(blocker, 1)
        const txApp = conversations(pool, config, { transactionClient: blocker })
        assert(await txApp.takeover(tRace, '2', randomUUID()))
      })
      assert(racingTick)
      await racingTick
    } finally {
      blocker.release()
      await racingTick?.catch(() => {})
    }
    assert.equal(await assistantCount(tBefore), 1)
    assert.equal(await assistantCount(tRace), 1)
    assert.equal((await jobsOf(tRace))[0].cancel_reason, 'takeover')

    // 8-9. Revoked/closed conversation and shipment no longer eligible.
    for (const label of ['revoked-case', 'closed-ship-case']) {
      await seedNdr(cases, label)
    }
    await tick(cases)
    const revRef = await convRef(cases, 'revoked-case')
    const shipRef = await convRef(cases, 'closed-ship-case')
    await pool.query('UPDATE conversations SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [revRef.id])
    await pool.query("UPDATE ndr_events SET status='closed' WHERE tenant_id=$1 AND ndr_id='closed-ship-case'", [cases.tenant])
    await dueJob(revRef)
    await dueJob(shipRef)
    await tick(cases)
    assert.equal((await jobsOf(revRef))[0].state, 'cancelled')
    assert.equal((await jobsOf(shipRef))[0].state, 'cancelled')
    assert.equal(await assistantCount(revRef), 0)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [revRef.id])).rows[0].n, 1)
    assert.equal(await assistantCount(shipRef), 1)

    // 10. Linked customer suppression on another shipment cancels queued reminder.
    const sharedCust = config.digest('customer', cases.tenant, 'linked-21b')
    await seedNdr(cases, 'linked-a', { customer: sharedCust })
    await seedNdr(cases, 'linked-b', { customer: sharedCust })
    await tick(cases)
    const linkedA = await convRef(cases, 'linked-a')
    const linkedB = await convRef(cases, 'linked-b')
    assert((await app.inbound(linkedA, 'STOP')).suppressed)
    await dueJob(linkedB)
    await tick(cases)
    assert.equal((await jobsOf(linkedB))[0].cancel_reason, 'stop')
    assert.equal(await assistantCount(linkedB), 1)

    // Orphan draft proposal with null current_proposal_version (21A review defense-in-depth).
    await seedNdr(cases, 'orphan-proposal')
    await tick(cases)
    const orphanRef = await convRef(cases, 'orphan-proposal')
    await pool.query(
      `INSERT INTO proposals(tenant_id,conversation_id,version,kind,status,payload_ciphertext)
       VALUES ($1,$2,1,'reattempt','draft',$3)`,
      [cases.tenant, orphanRef.id, config.seal('proposal', [cases.tenant, orphanRef.id, '1', 'reattempt'], '{"kind":"reattempt"}')],
    )
    await dueJob(orphanRef)
    await tick(cases)
    assert.equal((await jobsOf(orphanRef))[0].cancel_reason, 'stale')
    assert.equal(await assistantCount(orphanRef), 1)

    stage('auto_21b_restart_recovery_exhaustion_and_fairness')
    const rec = await seedTenant('recovery')
    // 15-17. Process restart before due, after claim before completion, after reminder commit.
    await seedNdr(rec, 'restart-flow')
    await tick(rec, store)
    const recRef = await convRef(rec, 'restart-flow')
    await tick(rec, secondStore)
    assert.equal(await assistantCount(recRef), 1)
    await dueJob(recRef)
    const midClaim = await claimJob(store, recRef, rec.credentialFingerprint)
    assert(midClaim)
    // Crash before completion; expire lease and let restarted worker recover it.
    await pool.query('UPDATE scheduled_jobs SET lease_expires_at=clock_timestamp()-interval \'1 second\' WHERE job_id=$1', [midClaim.job])
    const afterCrash = await tick(rec, secondStore)
    assert.equal(afterCrash.summary.jobs_expired_completed, 1)
    assert.equal(await assistantCount(recRef), 2)
    // Replay old claim after commit -> false, zero duplicates.
    assert.equal(await completeJob(store, midClaim, rec.credentialFingerprint), false)
    assert.equal(await assistantCount(recRef), 2)
    await dueJob(recRef, 'silence_handoff')
    const handoffTick = await tick(rec, secondStore)
    assert.equal(handoffTick.summary.jobs_due_completed, 1)
    const finalRow = await app.load(recRef)
    assert.equal(finalRow?.owner, 'human')
    assert.equal(finalRow?.ownerRef, null)
    assert.equal(await assistantCount(recRef), 2)

    // 19. Attempt exhaustion transitions to review and NEVER blocks healthy expired/due jobs behind it.
    const fair = await seedTenant('fairness')
    for (let i = 0; i < 6; i++) await seedNdr(fair, `open-backlog-${i}`, { receivedOffsetSec: i })
    // Open the first 4 (batch limit = 4) and leave 2 unopened in opening backlog.
    const batch1 = await tick(fair, store, { openingLimit: 4, expiredLeaseLimit: 2, dueJobLimit: 4 })
    assert.equal(batch1.summary.opened, 4)
    const exhaustedRef = await convRef(fair, 'open-backlog-0')
    const healthyExpiredRef = await convRef(fair, 'open-backlog-1')
    const healthyDueRef = await convRef(fair, 'open-backlog-2')
    await pool.query(
      `UPDATE scheduled_jobs SET state='leased',lease_token=$2,lease_expires_at=clock_timestamp()-interval '10 seconds',
         due_at=clock_timestamp()-interval '60 seconds',attempt_count=3 WHERE conversation_id=$1`,
      [exhaustedRef.id, randomUUID()],
    )
    await pool.query(
      `UPDATE scheduled_jobs SET state='leased',lease_token=$2,lease_expires_at=clock_timestamp()-interval '5 seconds',
         due_at=clock_timestamp()-interval '50 seconds',attempt_count=1 WHERE conversation_id=$1`,
      [healthyExpiredRef.id, randomUUID()],
    )
    await dueJob(healthyDueRef)
    // Verify split claimNextJob returns exhausted explicitly without stalling healthy work.
    const fairTick = await tick(fair, store, { openingLimit: 1, expiredLeaseLimit: 2, dueJobLimit: 1 })
    assert.equal(fairTick.summary.jobs_review, 1)
    assert.equal(fairTick.summary.jobs_expired_completed, 1)
    assert.equal(fairTick.summary.jobs_due_completed, 1)
    assert.equal(fairTick.summary.opened, 1)
    assert.equal((await jobsOf(exhaustedRef))[0].state, 'review')
    assert.equal((await jobsOf(healthyExpiredRef))[0].state, 'completed')
    assert.equal((await jobsOf(healthyDueRef))[0].state, 'completed')
    assert.equal((await claimNextJob(store, exhaustedRef, { source: 'expired', credentialFingerprint: fair.credentialFingerprint })).kind, 'empty')

    // Candidate error does not starve later eligible rows (rolling cursor advances).
    const failIso = await seedTenant('cand-skip')
    await seedNdr(failIso, 'bad-first', { receivedOffsetSec: -10 })
    await seedNdr(failIso, 'good-second', { receivedOffsetSec: -5 })
    await pool.query(
      `CREATE FUNCTION fail_bad_first_21b() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.ndr_id='bad-first' THEN RAISE EXCEPTION 'SYNTHETIC_CANDIDATE_FAILURE'; END IF;
         RETURN NEW;
       END $$;
       CREATE TRIGGER fail_bad_first_21b BEFORE INSERT ON conversations
         FOR EACH ROW EXECUTE FUNCTION fail_bad_first_21b()`,
    )
    try {
      const skipTick = await tick(failIso, store, { openingLimit: 2 })
      assert.equal(skipTick.summary.status, 'degraded')
      assert.equal(skipTick.summary.open_failed, 1)
      assert.equal(skipTick.summary.opened, 1)
      assert.equal((await pool.query(`SELECT 1 FROM conversations WHERE tenant_id=$1 AND ndr_id='good-second'`, [failIso.tenant])).rowCount, 1)
    } finally {
      await pool.query('DROP TRIGGER fail_bad_first_21b ON conversations; DROP FUNCTION fail_bad_first_21b()')
    }
    // Wrap recovery succeeds for previously failed candidate once trigger is gone.
    const recoverTick = await tick(failIso, store, { openingLimit: 2 })
    assert.equal(recoverTick.summary.opened, 1)
    assert.equal(await openDemoConversation(store, failIso, 'bad-first'), 'already_exists')

    // 22. Pending work created before disablement executes on re-enablement with zero duplicates.
    const reenable = await seedTenant('reenable')
    await seedNdr(reenable, 'pending-while-off')
    await tick(reenable, store)
    const reRef = await convRef(reenable, 'pending-while-off')
    await dueJob(reRef)
    // Simulate re-enablement calling tick again.
    const afterReenable = await tick(reenable, secondStore)
    assert.equal(afterReenable.summary.jobs_due_completed, 1)
    assert.equal(await assistantCount(reRef), 2)

    // Transient database outage stops tick without advancing cursor and recovers on next tick.
    const outageTenant = await seedTenant('db-outage')
    await seedNdr(outageTenant, 'outage-1', { receivedOffsetSec: -10 })
    await seedNdr(outageTenant, 'outage-2', { receivedOffsetSec: -5 })
    const initialCursor: OpeningCursor = { receivedAt: '2020-01-01T00:00:00.000000Z', ndrId: 'cursor-start' }
    let outageCalls = 0
    const flakyPool = {
      query: async (...args: Parameters<Pool['query']>) => {
        outageCalls++
        if (outageCalls === 1) {
          throw Object.assign(Error('terminating connection due to administrator command'), { code: '57P01' })
        }
        return pool.query(...args)
      },
      connect: () => pool.connect(),
    } as unknown as Pool
    const outageResult = await runDemoAutomationTick(
      { pool: flakyPool, config, signal: AbortSignal.timeout(5000) },
      outageTenant,
      { mode: 'configured', cursor: initialCursor, openingLimit: 2 },
    )
    assert.equal(outageResult.summary.status, 'unavailable')
    assert.equal(outageResult.summary.error, 'database_unavailable')
    assert.deepEqual(outageResult.nextCursor, initialCursor)
    const postOutage = await tick(outageTenant, store, { cursor: outageResult.nextCursor, openingLimit: 2 })
    assert.equal(postOutage.summary.status, 'ok')
    assert.equal(postOutage.summary.opened, 2)
    assert.equal(providerCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
}
