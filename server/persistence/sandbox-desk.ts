import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { isValidApiKey } from '../tms/request-values.ts'
import { browserTokenPattern, newBrowserToken } from './browser-operators.ts'
import { scheduleReminder } from './jobs.ts'
import { exerciseCapacity, exerciseSeconds } from './public-demo.ts'
import { close, eligible, inTransaction, lockTenant, readConversation, type Store } from './records.ts'
import { ConfigurationError, maxSandboxReminderBudgetMs, policy, type Config } from './protection.ts'

export function deskCredential(env: NodeJS.ProcessEnv, config: Config) {
  const apiKey = env.SANDBOX_DESK_API_KEY
  if (!isValidApiKey(apiKey) || [env.TMS_API_KEY, env.EVAL_VERIFY_SECOND_TMS_API_KEY,
    env.EVAL_VERIFY_OPTOUT_TMS_API_KEY].includes(apiKey)) return
  const tenant = 'sandbox-desk-' + config.digest('tenant', 'desk-v1', apiKey).toString('hex')
  return { tenant, apiKey }
}

export type DeskStore = Store & { demoCredential: NonNullable<Store['demoCredential']> }

// A batch only becomes visible after all six independently verified shipments
// have been ingested. Never allocate from a previous session, even after expiry.
const inventory = `SELECT d.batch_id, array_agg(f.conversation_id ORDER BY f.position) AS ids
  FROM sandbox_desks d JOIN sandbox_cases f USING(tenant_id,batch_id)
  JOIN conversations c USING(tenant_id,conversation_id,ndr_id)
  JOIN ndr_events n USING(tenant_id,ndr_id)
  JOIN tenants t USING(tenant_id,scope)
  WHERE d.tenant_id=$1 AND d.token_digest IS NULL AND d.ended_at IS NULL
    AND d.created_at>statement_timestamp()-interval '10 minutes' AND d.ready_at IS NOT NULL
    AND c.scope='demo' AND t.disabled_at IS NULL AND t.credential_fingerprint=$2
    AND f.customer_ref=n.customer_ref AND f.awb=n.awb AND lower(n.status)='open'
    AND c.owner=CASE WHEN f.position=6 THEN 'human' ELSE 'bot' END AND c.owner_ref IS NULL
    AND c.closed_at IS NULL AND c.revoked_at IS NULL AND c.last_inbound_at IS NULL
    AND c.state='open' AND c.next_message_seq=2 AND c.current_proposal_version IS NULL
    AND EXISTS (SELECT FROM messages m WHERE m.conversation_id=c.conversation_id AND m.sequence_no=1
      AND m.actor='assistant' AND m.content_ciphertext IS NOT NULL)
    AND NOT EXISTS (SELECT FROM actions a WHERE a.tenant_id=n.tenant_id AND a.ndr_id=n.ndr_id)
    AND NOT EXISTS (SELECT FROM browser_customer_sessions s WHERE s.conversation_id=c.conversation_id)
    AND NOT EXISTS (SELECT FROM browser_customer_grants g WHERE g.conversation_id=c.conversation_id)
    AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=n.tenant_id AND s.policy_scope=$3
      AND (s.target_ndr_id=n.ndr_id OR (s.target_type='customer' AND s.target_ref=n.customer_ref)))
  GROUP BY d.tenant_id,d.batch_id HAVING count(*)=6 ORDER BY d.created_at LIMIT 4`

export function readyDesks(db: PoolClient | Pool, store: DeskStore) {
  return db.query<{ batch_id: string; ids: string[] }>(inventory,
    [store.demoCredential.tenant, store.config.digest('tenant', store.demoCredential.apiKey), policy])
}

// One expired or stranded batch per pass. Preserve evidence, suppressions and
// outstanding reconciliation. Expiry itself is enforced synchronously on use.
export async function retireExpiredDesk(store: DeskStore) {
  const { pool, config, demoCredential: { tenant, apiKey } } = store
  return inTransaction(pool, async db => {
    const found = await db.query(`SELECT d.batch_id FROM sandbox_desks d JOIN tenants t USING(tenant_id)
      WHERE d.tenant_id=$1 AND d.retired_at IS NULL AND t.disabled_at IS NULL AND t.credential_fingerprint=$2
        AND (d.ended_at IS NOT NULL OR d.expires_at<=statement_timestamp()
          OR (d.token_digest IS NULL AND d.created_at<=statement_timestamp()-interval '10 minutes'))
      ORDER BY d.created_at LIMIT 1`, [tenant, config.digest('tenant', apiKey)])
    const batch = found.rows[0]?.batch_id
    if (!batch) return false
    await lockTenant(db, { tenant, scope: 'demo' })
    const retired = await db.query(`UPDATE sandbox_desks d SET ended_at=coalesce(ended_at,clock_timestamp()),
        retired_at=clock_timestamp()
      WHERE tenant_id=$1 AND batch_id=$2 AND retired_at IS NULL
      AND (ended_at IS NOT NULL OR expires_at<=statement_timestamp() OR token_digest IS NULL)
      AND EXISTS (SELECT FROM tenants t WHERE t.tenant_id=d.tenant_id AND t.credential_fingerprint=$3)`,
    [tenant, batch, config.digest('tenant', apiKey)])
    if (!retired.rowCount) return false
    const cases = await db.query('SELECT conversation_id FROM sandbox_cases WHERE tenant_id=$1 AND batch_id=$2 ORDER BY position',
      [tenant, batch])
    for (const item of cases.rows) {
      store.signal?.throwIfAborted()
      const row = await readConversation(db, { tenant, scope: 'demo', id: item.conversation_id }, true)
      if (row?.authorized && !row.closed && row.state !== 'action_pending' && row.state !== 'needs_review')
        await close(db, config, row, 'closed')
    }
    return true
  }, store.budget)
}

export function createSandboxDesk(store: DeskStore) {
  const { pool, config, demoCredential: { tenant, apiKey } } = store
  if (!Number.isSafeInteger(config.sandboxReminderMs) || !Number.isSafeInteger(config.sandboxHandoffMs) ||
      config.sandboxReminderMs < 1 || config.sandboxHandoffMs < 1 ||
      config.sandboxReminderMs + config.sandboxHandoffMs > maxSandboxReminderBudgetMs) {
    throw new ConfigurationError(['SANDBOX_DESK_REMINDER_DELAY_MS', 'SANDBOX_DESK_HANDOFF_DELAY_MS'])
  }
  const fingerprint = config.digest('tenant', apiKey)
  const digest = (token: string) => config.digest('browser-operator', 'sandbox-desk', token)
  const caseToken = (token: string, id: string) =>
    config.digest('browser-customer', 'sandbox-case', token, id).toString('base64url')

  async function resolve(token?: string, db: Pool | PoolClient = pool, caseId?: string) {
    if (!token) return null
    const { rows } = await db.query<{ id: string; operator: string; expires: Date; remaining: number }>(
      `SELECT f.conversation_id AS id,d.operator_id AS operator,d.expires_at AS expires,
        ceil(extract(epoch FROM d.expires_at-clock_timestamp())*1000)::int AS remaining
       FROM sandbox_desks d JOIN sandbox_cases f USING(tenant_id,batch_id)
       JOIN conversations c USING(tenant_id,conversation_id,ndr_id)
       JOIN ndr_events n USING(tenant_id,ndr_id) JOIN tenants t USING(tenant_id,scope)
       WHERE d.tenant_id=$1 AND d.token_digest=$2 AND d.ended_at IS NULL AND d.expires_at>clock_timestamp()
         AND t.credential_fingerprint=$3 AND t.disabled_at IS NULL AND c.revoked_at IS NULL AND c.scope='demo'
         AND n.awb=f.awb AND n.customer_ref=f.customer_ref
       ORDER BY f.position`, [tenant, digest(token), fingerprint])
    const first = rows[0]
    const caseIds = rows.map(row => row.id)
    if (!first || rows.length !== 6 || (caseId && !caseIds.includes(caseId))) return null
    return { tenant, id: first.id, operatorId: first.operator, expires: first.expires, remaining: first.remaining,
      caseIds, fingerprint }
  }

  const maxAllocationsPerMinute = 24
  const maxUnmatchedPerMinute = 24
  const maxSaturatedResumeChecksPerMinute = 12
  const maxInFlightResumes = 24
  let allocations: number[] = []
  let unmatchedAttempts: number[] = []
  let saturatedResumeChecks: number[] = []
  let inFlightUnmatched = 0
  let inFlightResumes = 0
  const pruneWindows = (now = performance.now()) => {
    allocations = allocations.filter(at => now - at < 60_000)
    unmatchedAttempts = unmatchedAttempts.filter(at => now - at < 60_000)
    saturatedResumeChecks = saturatedResumeChecks.filter(at => now - at < 60_000)
  }
  const recordUnmatched = () => {
    const now = performance.now()
    pruneWindows(now)
    if (unmatchedAttempts.length < maxUnmatchedPerMinute) unmatchedAttempts.push(now)
  }

  // Trade-off: without an in-memory credential cache, verifying an arbitrary
  // syntactically valid token requires a database lookup. We keep the read-only
  // resume check outside lockTenant, reserve failed-start capacity synchronously
  // before awaiting DB work, and bound post-saturation resume lookups separately
  // (max 12/min, 0 tenant locks) so invalid cookie floods cannot starve PostgreSQL.
  async function start(previous?: string) {
    pruneWindows()
    const validFormatPrevious = previous !== undefined && browserTokenPattern.test(previous) ? previous : undefined
    if (previous !== undefined && !validFormatPrevious) {
      recordUnmatched()
      return { kind: 'limited' } as const
    }

    if (validFormatPrevious) {
      const failedSaturated = unmatchedAttempts.length + inFlightUnmatched >= maxUnmatchedPerMinute
      if (inFlightResumes >= maxInFlightResumes) return { kind: 'limited' } as const
      if (failedSaturated) {
        if (saturatedResumeChecks.length >= maxSaturatedResumeChecksPerMinute) {
          return { kind: 'limited' } as const
        }
        saturatedResumeChecks.push(performance.now())
      }
      inFlightResumes++
      let prior: Awaited<ReturnType<typeof resolve>>
      try {
        // Read-only lookup outside lockTenant so invalid cookies never acquire the tenant lock.
        prior = await resolve(validFormatPrevious, pool)
      } catch (error) {
        recordUnmatched()
        throw error
      } finally {
        inFlightResumes--
      }
      // Valid workspace restoration never consumes allocation or unmatched-attempt capacity.
      if (prior) return { kind: 'ready', exercise: prior, token: undefined } as const
      pruneWindows()
      if (failedSaturated || allocations.length >= maxAllocationsPerMinute ||
          unmatchedAttempts.length + inFlightUnmatched >= maxUnmatchedPerMinute) {
        if (!failedSaturated) recordUnmatched()
        return { kind: 'limited' } as const
      }
    }

    pruneWindows()
    if (allocations.length >= maxAllocationsPerMinute ||
        unmatchedAttempts.length + inFlightUnmatched >= maxUnmatchedPerMinute) {
      return { kind: 'limited' } as const
    }
    inFlightUnmatched++
    let allocated = false
    try {
      return await inTransaction(pool, async db => {
        await lockTenant(db, { tenant, scope: 'demo' })
        pruneWindows()
        if (allocations.length >= maxAllocationsPerMinute ||
            unmatchedAttempts.length >= maxUnmatchedPerMinute) {
          return { kind: 'limited' } as const
        }
        const active = await db.query(`SELECT FROM sandbox_desks WHERE tenant_id=$1 AND ended_at IS NULL
          AND expires_at>clock_timestamp() LIMIT $2`, [tenant, exerciseCapacity])
        if (active.rowCount === exerciseCapacity) {
          recordUnmatched()
          return { kind: 'busy' } as const
        }
        const batch = (await readyDesks(db, store)).rows[0]
        if (!batch) {
          recordUnmatched()
          return { kind: 'busy' } as const
        }
        const now = performance.now()
        pruneWindows(now)
        if (allocations.length >= maxAllocationsPerMinute) return { kind: 'limited' } as const
        allocations.push(now)
        allocated = true
        const token = newBrowserToken()
        const assigned = await db.query<{ expires_at: Date; assigned_at: string }>(
          `UPDATE sandbox_desks SET token_digest=$3,operator_id=$4,
            expires_at=statement_timestamp()+$5*interval '1 second',reset_at=statement_timestamp()+interval '60 seconds'
          WHERE tenant_id=$1 AND batch_id=$2 AND token_digest IS NULL AND ended_at IS NULL
            AND created_at>clock_timestamp()-interval '10 minutes'
          RETURNING expires_at,(expires_at-$5*interval '1 second')::text AS assigned_at`,
          [tenant, batch.batch_id, digest(token), randomUUID(), exerciseSeconds],
        )
        if (assigned.rowCount !== 1) throw Error('Assignment conflict')
        const { expires_at: expiresAt, assigned_at: assignedAt } = assigned.rows[0]!
        const digests = batch.ids.map(id => config.digest('browser-customer', caseToken(token, id)))
        await db.query(`INSERT INTO browser_customer_sessions(token_digest,tenant_id,conversation_id,expires_at)
          SELECT d,$1,c,$2 FROM unnest($3::uuid[],$4::bytea[]) AS cases(c,d)`,
        [tenant, expiresAt, batch.ids, digests])
        // Anchor eligible bot-owned reminders atomically to assignment time, clearing
        // any pre-assignment pending or leased state. Human-owned cases (position 6)
        // and any legitimately completed/cancelled/review rows are untouched.
        for (const id of batch.ids) {
          const ref = { tenant, scope: 'demo' as const, id }
          const row = await readConversation(db, ref)
          if (row && eligible(row)) {
            await scheduleReminder({ ...store, transactionClient: db }, ref, row.version, {
              reschedulePending: true,
              assignedAt,
            })
          }
        }
        const exercise = await resolve(token, db)
        if (!exercise) throw Error('Assignment unavailable')
        return { kind: 'ready', exercise, token } as const
      })
    } catch (error) {
      if (!allocated) recordUnmatched()
      throw error
    } finally {
      inFlightUnmatched--
    }
  }

  async function spend(token: string) {
    const result = await pool.query(`UPDATE sandbox_desks SET writes=writes+1,
      recent=CASE WHEN reset_at<=now() THEN 1 ELSE recent+1 END,
      reset_at=CASE WHEN reset_at<=now() THEN now()+interval '60 seconds' ELSE reset_at END
      WHERE tenant_id=$1 AND token_digest=$2 AND ended_at IS NULL AND expires_at>clock_timestamp()
        AND writes<120 AND (reset_at<=now() OR recent<20)`, [tenant, digest(token)])
    return result.rowCount === 1
  }

  async function end(token: string, id: string) {
    return inTransaction(pool, async db => {
      await lockTenant(db, { tenant, scope: 'demo' })
      const exercise = await resolve(token, db)
      if (exercise?.id !== id) return false
      await db.query(`UPDATE sandbox_desks SET ended_at=clock_timestamp() WHERE tenant_id=$1 AND token_digest=$2`,
        [tenant, digest(token)])
      await db.query(`UPDATE browser_customer_sessions SET revoked_at=clock_timestamp()
        WHERE tenant_id=$1 AND conversation_id=ANY($2::uuid[]) AND revoked_at IS NULL`, [tenant, exercise.caseIds])
      return true
    })
  }

  return { store, resolve, caseToken, start, spend, end, async close() { /* shared browser pool */ } }
}
