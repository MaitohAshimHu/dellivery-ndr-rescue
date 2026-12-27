import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { transaction } from '../server/db.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import type { OpsMetricsResponse } from '../shared/ops.ts'

const attempted = '2026-01-01T23:50:00+05:30'
const reasons = {
  reattempt: 'CUSTOMER_NOT_REACHABLE', address_update: 'ADDRESS_ISSUE',
  rto: 'CUSTOMER_REFUSED', prepaid: 'COD_NOT_READY',
}
type Kind = keyof typeof reasons
type Outcome = 'proposal' | 'pending' | 'failed' | 'uncertain' | 'blocked' | 'succeeded'

export async function opsMetricsChecks(pool: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const app = createApp(undefined, { enabled: false }, {
    origin: 'https://metrics.example.invalid', secure: true, store: { pool, config },
  })
  const tenant = 'metrics-demo'
  const token = randomBytes(32).toString('base64url')
  const digest = config.digest('browser-operator', token)
  const get = () => app.request('/api/ops/metrics', { headers: { Cookie: `__Host-ndr_operator=${token}` } })
  async function metrics() {
    const response = await get()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    const { as_of, ...data } = await response.json() as OpsMetricsResponse
    assert.equal(new Date(as_of).toISOString(), as_of)
    return data
  }

  async function ndr(key: string, kind: Kind = 'reattempt', scope = tenant) {
    await pool.query(`INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,status,customer_ref,attempted_at)
      VALUES ($1,$2,'SAME-AWB-SENTINEL',$3,'OPEN',$4,$5)`,
    [scope, key, reasons[kind], config.digest('customer', scope, key), attempted])
  }

  async function chat(key: string, delay: string | null = '10 min', actor = 'assistant', scope = tenant) {
    const id = randomUUID()
    await pool.query(`INSERT INTO conversations(tenant_id,ndr_id,conversation_id,scope)
      VALUES ($1,$2,$3,'demo')`, [scope, key, id])
    if (delay) await pool.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor,content_ciphertext,created_at)
      VALUES ($1,$2,1,$3,$4,$5::timestamptz+$6::interval)`,
    [scope, id, actor, config.seal('message', [scope, id, '1', actor], 'SYNTHETIC-TEXT'), attempted, delay])
    return id
  }

  // Keep all FK and dispatch triggers enabled. Control the immutable completion time at settlement.
  async function action(id: string, kind: Kind, outcome: Outcome, minutes = 60, source: string | null = 'sync_corroborated',
    options: { legacy?: boolean; firstProposal?: boolean } = {}) {
    const client = await pool.connect()
    try {
      await transaction(client, async () => {
        const sequence = options.firstProposal ? 1 : 2
        const presented = outcome === 'proposal'
        await client.query(`INSERT INTO proposals(tenant_id,conversation_id,version,kind,status,payload_ciphertext,
          presented_message_seq,consumed_at) VALUES ($1,$2,1,$3,$4,'synthetic',$6,$5)`,
        [tenant, id, kind, presented ? 'presented' : 'consumed', presented ? null : new Date(), sequence])
        await client.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor,proposal_version,content_ciphertext)
          VALUES ($1,$2,$3,'assistant',1,'synthetic')`, [tenant, id, sequence])
        await client.query(`UPDATE conversations SET state='awaiting_confirmation',current_proposal_version=1
          WHERE conversation_id=$1`, [id])
        if (presented) return
        await client.query(`INSERT INTO actions(action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,
          idempotency_key,payload_ciphertext,expected_version,payload_version,address_wire,delivery_wire)
          SELECT gen_random_uuid(),tenant_id,ndr_id,conversation_id,1,$2,gen_random_uuid(),'synthetic',version+1,$3,$4,$5
          FROM conversations WHERE conversation_id=$1`,
        [id, kind, kind === 'reattempt' && !options.legacy ? 1 : 0, kind === 'address_update', kind === 'prepaid' || kind === 'rto'])
        await client.query(`UPDATE conversations SET state='action_pending',action_version=version+1,version=version+1
          WHERE conversation_id=$1`, [id])
        if (outcome === 'pending') return
        await client.query(`UPDATE actions SET state='processing',lease_token=gen_random_uuid(),
          lease_expires_at=clock_timestamp()+interval '30 seconds' WHERE conversation_id=$1`, [id])
        if (outcome !== 'blocked') await client.query(`UPDATE actions SET attempt_count=1,
          dispatch_started_at=$2::timestamptz+$3*interval '1 minute' WHERE conversation_id=$1`,
        [id, attempted, minutes === 0 ? 0 : 5])
        const success = outcome === 'succeeded'
        await client.query(`UPDATE actions SET state=$2,lease_token=NULL,lease_expires_at=NULL,
          block_reason=CASE WHEN $2='blocked' THEN 'review' END,outcome_code=$3,evidence_source=$4,
          completed_at=CASE WHEN $2 IN ('succeeded','failed') THEN $5::timestamptz+$6*interval '1 minute' END
          WHERE conversation_id=$1`,
        [id, outcome, success ? 'confirmed' : outcome === 'failed' ? 'rejected' : outcome === 'uncertain' ? 'unconfirmed' : null,
          success && kind !== 'reattempt' ? source : null, attempted, minutes])
        if (success) {
          await client.query(`UPDATE conversations SET state='resolved',closed_at=now(),close_reason=$2
            WHERE conversation_id=$1`, [id, kind === 'prepaid' ? 'payment_pending' : kind === 'rto' ? 'rto' : 'resolved'])
        } else {
          await client.query('UPDATE conversations SET state=$2 WHERE conversation_id=$1',
            [id, outcome === 'failed' ? 'collecting' : 'needs_review'])
        }
      })
    } finally {
      client.release()
    }
  }

  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw Error('Unexpected metrics provider call') }
  try {
    stage('metrics_empty_and_isolation')
    for (const name of [tenant, 'metrics-other', 'metrics-eval']) {
      await pool.query('INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,$2,$3)',
        [name, name === 'metrics-eval' ? 'evaluator' : 'demo', randomBytes(32)])
    }
    await pool.query(`INSERT INTO browser_operators(operator_id,tenant_id,username,password_salt,password_hash)
      VALUES (gen_random_uuid(),$1,'metrics.operator',$2,$3)`, [tenant, randomBytes(16), randomBytes(32)])
    await pool.query(`INSERT INTO browser_operator_sessions(token_digest,tenant_id,operator_id,expires_at)
      SELECT $1,tenant_id,operator_id,now()+interval '1 hour' FROM browser_operators WHERE tenant_id=$2`, [digest, tenant])
    await ndr('book', 'reattempt', 'metrics-other')
    await chat('book', '1 min', 'assistant', 'metrics-other')
    await ndr('book', 'reattempt', 'metrics-eval')
    await pool.query(`WITH c AS (
      INSERT INTO conversations(tenant_id,ndr_id,conversation_id,scope,credential_ciphertext,credential_expires_at,
        session_expires_at,token_digest) VALUES ('metrics-eval','book',gen_random_uuid(),'evaluator','synthetic',
        now()+interval '1 day',now()+interval '1 day',$1) RETURNING tenant_id,conversation_id)
      INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor) SELECT tenant_id,conversation_id,1,'assistant' FROM c`,
    [randomBytes(32)])
    const empty = await metrics()
    assert.deepEqual(empty, {
      by_language: { en: 0, hinglish: 0, hi: 0, ta: 0, missing: 0 }, by_reason: {},
      needs_review_cases: 0, unassigned_handoff_cases: 0, suppressed_cases: 0, prepaid_links_sent: 0,
      estimated_cost_per_rescue_inr: null,
      cohort: 'demo_all_time', total_cases: 0, contacted_cases: 0, resolved_cases: 0,
      provisionally_rescued_cases: 0, confirmed_rto_cases: 0, pending_cases: 0,
      provisional_rescue_rate: { numerator: 0, denominator: 0, percentage: null },
      median_resolution: { seconds: null, sample_size: 0 },
      outreach_30m: { numerator: 0, denominator: 0, percentage: null, eligible_cases: 0, within_window_unopened_cases: 0 },
    })

    stage('metrics_confirmations_and_medians')
    await ndr('book')
    const booking = await chat('book', '30 minutes')
    assert.deepEqual(await metrics(), {
      ...empty, by_language: { ...empty.by_language, missing: 1 },
      by_reason: { CUSTOMER_NOT_REACHABLE: { total: 1, contacted: 1, resolved: 0, rescued: 0 } },
      total_cases: 1, contacted_cases: 1, pending_cases: 1,
      provisional_rescue_rate: { numerator: 0, denominator: 1, percentage: 0 },
      outreach_30m: { numerator: 1, denominator: 1, percentage: 100, eligible_cases: 1, within_window_unopened_cases: 0 },
    })
    // Midnight IST falls between this attempt and the confirmed booking.
    await action(booking, 'reattempt', 'succeeded', 40)
    assert.deepEqual((await metrics()).median_resolution, { seconds: 2400, sample_size: 1 })
    await ndr('return', 'rto')
    await action(await chat('return', '30 minutes 1 microsecond'), 'rto', 'succeeded', 100)
    assert.deepEqual((await metrics()).median_resolution, { seconds: 4200, sample_size: 2 })
    await ndr('address', 'address_update')
    await action(await chat('address'), 'address_update', 'succeeded', 50, 'keyed_readback')
    await ndr('link', 'prepaid')
    await action(await chat('link'), 'prepaid', 'succeeded')
    const settled = await metrics()
    assert.deepEqual(settled, {
      ...empty, by_language: { ...empty.by_language, missing: 4 }, prepaid_links_sent: 1,
      by_reason: {
        CUSTOMER_NOT_REACHABLE: { total: 1, contacted: 1, resolved: 1, rescued: 1 },
        CUSTOMER_REFUSED: { total: 1, contacted: 1, resolved: 1, rescued: 0 },
        ADDRESS_ISSUE: { total: 1, contacted: 1, resolved: 1, rescued: 1 },
        COD_NOT_READY: { total: 1, contacted: 1, resolved: 0, rescued: 0 },
      },
      total_cases: 4, contacted_cases: 4, resolved_cases: 3, provisionally_rescued_cases: 2, confirmed_rto_cases: 1,
      provisional_rescue_rate: { numerator: 2, denominator: 4, percentage: 50 },
      median_resolution: { seconds: 3000, sample_size: 3 },
      outreach_30m: { numerator: 3, denominator: 4, percentage: 75, eligible_cases: 4, within_window_unopened_cases: 0 },
    })

    stage('metrics_duplicate_and_incomplete_evidence')
    await pool.query(`UPDATE messages SET content_ciphertext=NULL WHERE conversation_id=$1 AND sequence_no=1`, [booking])
    await pool.query(`INSERT INTO timeline_events(tenant_id,ndr_id,conversation_id,event_type,actor)
      SELECT $1,'book',$2,'action_succeeded','system' FROM generate_series(1,5)`, [tenant, booking])
    await action(await chat('book', '90 min'), 'reattempt', 'succeeded', 120)
    assert.deepEqual(await metrics(), settled)
    await ndr('no-source', 'address_update')
    await action(await chat('no-source'), 'address_update', 'succeeded', 60, null)
    await ndr('label-only')
    await pool.query(`UPDATE conversations SET state='resolved',closed_at=now(),close_reason='resolved'
      WHERE conversation_id=$1`, [await chat('label-only')])
    await ndr('no-opening', 'address_update')
    await action(await chat('no-opening', '2 min', 'customer'), 'address_update', 'succeeded', -2)
    const incomplete = await metrics()
    assert.equal(incomplete.resolved_cases, 4)
    assert.equal(incomplete.provisionally_rescued_cases, 3)
    assert.deepEqual(incomplete.provisional_rescue_rate, { numerator: 2, denominator: 6, percentage: 33.33 })
    assert.deepEqual(incomplete.median_resolution, settled.median_resolution)

    stage('metrics_active_review_and_suppression')
    for (const state of ['proposal', 'pending', 'failed', 'uncertain', 'blocked'] as const) {
      await ndr(state)
      await action(await chat(state), 'reattempt', state)
    }
    for (const key of ['stop', 'closed', 'revoked', 'handoff', 'assigned']) {
      await ndr(key)
      const id = await chat(key, '15 min', key === 'assigned' ? 'human' : 'assistant')
      if (key === 'revoked') await pool.query('UPDATE conversations SET revoked_at=now() WHERE conversation_id=$1', [id])
      else if (key === 'stop' || key === 'closed') {
        await pool.query("UPDATE conversations SET state='closed',closed_at=now(),close_reason=$2 WHERE conversation_id=$1", [id, key])
      } else {
        await pool.query("UPDATE conversations SET owner='human',owner_ref=$2 WHERE conversation_id=$1",
          [id, key === 'assigned' ? randomUUID() : null])
        if (key === 'handoff') {
          await pool.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor) VALUES ($1,$2,2,'assistant')`, [tenant, id])
          await pool.query(`INSERT INTO scheduled_jobs(tenant_id,conversation_id,job_id,kind,expected_version,due_at,state,completed_at)
            SELECT $1,$2,gen_random_uuid(),kind,2,now(),'completed',now() FROM unnest(ARRAY['reminder','silence_handoff']) kind`, [tenant, id])
        }
      }
    }
    const active = await metrics()
    assert.equal(active.pending_cases, 7)
    assert.equal(active.contacted_cases, 16)
    assert.equal(active.resolved_cases, 4)
    assert.equal(active.provisionally_rescued_cases, 3)
    assert.deepEqual(active.median_resolution, settled.median_resolution)
    for (const key of ['suppressed', 'ndr-stop', 'unidentified', 'unsupported', 'terminal', 'overdue', 'new']) await ndr(key)
    await pool.query(`INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id)
      SELECT gen_random_uuid(),tenant_id,'delivery-chat',CASE WHEN ndr_id='suppressed' THEN 'customer' ELSE 'ndr' END,
        customer_ref,nullif(ndr_id,'suppressed') FROM ndr_events WHERE tenant_id=$1 AND ndr_id IN ('suppressed','ndr-stop')`, [tenant])
    await pool.query(`UPDATE ndr_events SET customer_ref=NULL WHERE tenant_id=$1 AND ndr_id='unidentified'`, [tenant])
    await pool.query(`UPDATE ndr_events SET reason_code='UNKNOWN' WHERE tenant_id=$1 AND ndr_id='unsupported'`, [tenant])
    await pool.query(`UPDATE ndr_events SET status='closed' WHERE tenant_id=$1 AND ndr_id='terminal'`, [tenant])
    await pool.query(`UPDATE ndr_events SET attempted_at=now()-interval '2 minutes' WHERE tenant_id=$1 AND ndr_id='new'`, [tenant])
    // Repeated suppression evidence for one NDR must not multiply the case count.
    await pool.query(`INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id)
      VALUES (gen_random_uuid(),$1,'delivery-chat','ndr',$2,'ndr-stop')`, [tenant, randomBytes(32)])
    const versions = async () => (await pool.query(`SELECT array_agg(x ORDER BY x) AS versions FROM (
      SELECT xmin::text AS x FROM ndr_events WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM conversations WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM messages WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM scheduled_jobs WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM actions WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM proposals WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM timeline_events WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM suppressions WHERE tenant_id=$1
      UNION ALL SELECT xmin::text FROM browser_operator_sessions WHERE tenant_id=$1
    ) v`, [tenant])).rows
    const before = await versions()
    const final = await metrics()
    assert.equal(final.pending_cases, 9)
    assert.equal(final.total_cases, 24)
    assert.equal(final.suppressed_cases, 2)
    assert((final.needs_review_cases ?? 0) >= 2)
    assert.deepEqual(final.outreach_30m, {
      numerator: 15, denominator: 17, percentage: 88.24, eligible_cases: 18, within_window_unopened_cases: 1,
    })
    assert.deepEqual(await metrics(), final)
    assert.deepEqual(await versions(), before)
    assert.equal(calls, 0)

    stage('metrics_conflicting_return_and_incomplete_outreach')
    await pool.query(`UPDATE conversations SET close_reason='rto' WHERE conversation_id=$1`, [booking])
    const conflicting = await metrics()
    assert.deepEqual(conflicting.provisional_rescue_rate, { numerator: 1, denominator: 16, percentage: 6.25 })
    assert.equal(conflicting.confirmed_rto_cases, 1)
    assert.equal(conflicting.resolved_cases, 3)
    assert.equal(conflicting.provisionally_rescued_cases, 2)
    assert.deepEqual(conflicting.median_resolution, { seconds: 4500, sample_size: 2 })
    const missing = await chat('overdue', null)
    await pool.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor)
      VALUES ($1,$2,2,'assistant')`, [tenant, missing])
    assert.deepEqual(await metrics(), conflicting)
    await pool.query("UPDATE ndr_events SET attempted_at='infinity' WHERE tenant_id=$1 AND ndr_id='address'", [tenant])
    assert.deepEqual((await metrics()).median_resolution, { seconds: 6000, sample_size: 1 })

    stage('metrics_legacy_and_timing_boundaries')
    const prior = await metrics()
    await ndr('first-proposal')
    await action(await chat('first-proposal', null), 'reattempt', 'proposal', 60, null, { firstProposal: true })
    const proposal = await metrics()
    assert.equal(proposal.contacted_cases, prior.contacted_cases)
    await ndr('early-opening')
    await chat('early-opening', '-1 microsecond')
    const early = await metrics()
    assert.equal(early.contacted_cases, prior.contacted_cases + 1)
    assert.deepEqual(early.outreach_30m, proposal.outreach_30m)

    await ndr('legacy')
    await action(await chat('legacy'), 'reattempt', 'succeeded', 60, null, { legacy: true })
    const legacy = await metrics()
    assert.equal(legacy.resolved_cases, prior.resolved_cases)
    assert.equal(legacy.provisionally_rescued_cases, prior.provisionally_rescued_cases)
    await ndr('unverified-return', 'rto')
    await action(await chat('unverified-return'), 'rto', 'succeeded', 60, null)
    const unverified = await metrics()
    assert.equal(unverified.confirmed_rto_cases, prior.confirmed_rto_cases)
    assert.equal(unverified.resolved_cases, prior.resolved_cases)

    await ndr('reclassified')
    await action(await chat('reclassified', '0 seconds'), 'reattempt', 'succeeded', 0)
    const instant = await metrics()
    assert.deepEqual(instant.median_resolution, { seconds: 3000, sample_size: 2 })
    assert.equal(instant.provisional_rescue_rate.numerator, 2)
    // A later reason change allows a second, independently confirmed return.
    await pool.query("UPDATE ndr_events SET reason_code='CUSTOMER_REFUSED' WHERE tenant_id=$1 AND ndr_id='reclassified'", [tenant])
    await action(await chat('reclassified'), 'rto', 'succeeded', 80)
    const returned = await metrics()
    assert.equal(returned.resolved_cases, instant.resolved_cases)
    assert.equal(returned.confirmed_rto_cases, instant.confirmed_rto_cases + 1)
    assert.equal(returned.provisionally_rescued_cases, instant.provisionally_rescued_cases - 1)
    assert.deepEqual(returned.provisional_rescue_rate, { numerator: 1, denominator: 20, percentage: 5 })
    assert.deepEqual(returned.median_resolution, { seconds: 5400, sample_size: 2 })
    assert.equal(calls, 0)

    stage('metrics_session_expiry_and_revocation')
    await pool.query("UPDATE browser_operator_sessions SET expires_at=now()-interval '1 second' WHERE token_digest=$1", [digest])
    assert.equal((await get()).status, 401)
    await pool.query("UPDATE browser_operator_sessions SET expires_at=now()+interval '1 hour',revoked_at=now() WHERE token_digest=$1", [digest])
    assert.equal((await get()).status, 401)
  } finally {
    globalThis.fetch = original
  }
}
