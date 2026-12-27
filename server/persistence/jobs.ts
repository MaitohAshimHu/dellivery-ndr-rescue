import { isSandboxDesk } from './demo-binding.ts'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { deliveryReminder } from '../conversation-copy.ts'
import { supportsOpening } from '../ndr-policy.ts'
import { takeOver } from './conversations.ts'
import { append, eligible, event, inTransaction, locked, readConversation } from './records.ts'
import type { Conversation, Ref, Store, Tenant } from './records.ts'

interface Job extends Ref {
  job: string
  lease: string
}

type JobState = { kind: 'reminder' | 'silence_handoff'; expected_version: string }

// Reuse this fence after the row lock and again on the final write. A wait or a
// slow write can consume the remaining lease even when nobody replaced the token.
const liveClaim = `tenant_id=$1 AND conversation_id=$2 AND job_id=$3 AND lease_token=$4
  AND state='leased' AND lease_expires_at>clock_timestamp() AND due_at<=clock_timestamp()`

const activeSandboxDeskExists = (tenantExpr: string, conversationExpr: string) => `EXISTS (
  SELECT 1 FROM sandbox_cases f JOIN sandbox_desks d USING (tenant_id,batch_id)
  WHERE f.tenant_id=${tenantExpr} AND f.conversation_id=${conversationExpr}
    AND d.token_digest IS NOT NULL AND d.operator_id IS NOT NULL
    AND d.ended_at IS NULL AND d.retired_at IS NULL AND d.expires_at>clock_timestamp()
)`

export type ReminderScheduleOptions = {
  reschedulePending?: boolean
  assignedAt?: string
}

function reminderDelayMs(store: Store, tenant: string) {
  return isSandboxDesk(tenant) ? store.config.sandboxReminderMs : store.config.reminderMs
}

function handoffDelayMs(store: Store, tenant: string) {
  return isSandboxDesk(tenant) ? store.config.sandboxHandoffMs : store.config.handoffMs
}

export function scheduleReminder(store: Store, ref: Ref, version: string, options?: ReminderScheduleOptions) {
  return locked(store, ref, async (client, row) => {
    if (!eligible(row) || !row.identified || row.hasInbound || row.state !== 'open' || version !== row.version) {
      return false
    }
    const delayMs = reminderDelayMs(store, row.tenant)
    const baseExpr = options?.assignedAt ? '$5::timestamptz' : 'clock_timestamp()'
    if (options?.reschedulePending && isSandboxDesk(row.tenant)) {
      // Re-anchor existing pending OR pre-assignment leased reminder rows for an
      // eligible, un-replied open sandbox desk conversation. Invalidate stale lease
      // authority and restore attempt_count for pre-assignment leases. Never revive
      // completed, cancelled, review, suppressed, replied, closed or human-owned rows.
      const params: unknown[] = [row.tenant, row.id, row.version, delayMs]
      if (options.assignedAt) params.push(options.assignedAt)
      const updated = await client.query(
        `UPDATE scheduled_jobs
         SET due_at=${baseExpr}+$4 * interval '1 millisecond',
             state='pending',
             lease_token=NULL,
             lease_expires_at=NULL,
             attempt_count=CASE WHEN state='leased' THEN GREATEST(attempt_count-1,0) ELSE attempt_count END
         WHERE tenant_id=$1 AND conversation_id=$2 AND kind='reminder'
           AND state IN ('pending','leased') AND expected_version=$3
           AND EXISTS (
             SELECT 1 FROM conversations c
             WHERE c.tenant_id=$1 AND c.conversation_id=$2 AND c.last_inbound_at IS NULL
           )`,
        params,
      )
      if (updated.rowCount === 1) return true
    }
    const params: unknown[] = [row.tenant, row.id, randomUUID(), delayMs]
    if (options?.assignedAt) params.push(options.assignedAt)
    const result = await client.query(
      `INSERT INTO scheduled_jobs
      (tenant_id,conversation_id,job_id,kind,expected_version,due_at)
      SELECT tenant_id,conversation_id,$3,'reminder',version,${baseExpr}+$4 * interval '1 millisecond'
      FROM conversations WHERE tenant_id=$1 AND conversation_id=$2 AND last_inbound_at IS NULL
      ON CONFLICT DO NOTHING`,
      params,
    )
    return !!result.rowCount
  })
}

export type JobClaimSource = 'due' | 'expired' | 'any'
export type JobClaimResult =
  | { kind: 'leased'; job: Job }
  | { kind: 'exhausted'; jobId: string }
  | { kind: 'empty' }

const claimWhereBySource: Readonly<Record<JobClaimSource, string>> = {
  due: `j.state='pending' AND j.due_at<=clock_timestamp()`,
  expired: `j.state='leased' AND j.lease_expires_at<=clock_timestamp()`,
  any: `((j.state='pending' AND j.due_at<=clock_timestamp()) OR (j.state='leased' AND j.lease_expires_at<=clock_timestamp()))`,
}

const claimOrderBySource: Readonly<Record<JobClaimSource, string>> = {
  due: 'j.due_at,j.job_id',
  expired: 'j.lease_expires_at,j.job_id',
  any: 'j.due_at,j.job_id',
}

export async function claimNextJob(
  store: Store,
  tenant: Tenant,
  options: { source?: JobClaimSource; credentialFingerprint?: Buffer } = {},
): Promise<JobClaimResult> {
  if (tenant.scope !== 'demo') return { kind: 'empty' }
  store.signal?.throwIfAborted()
  const source = options.source ?? 'any'
  const fingerprint = options.credentialFingerprint ?? null
  if (fingerprint !== null && fingerprint.length !== 32) return { kind: 'empty' }
  const notSandbox = !isSandboxDesk(tenant.tenant)
  const lease = randomUUID()
  const runClaim = async (db: Pool | PoolClient): Promise<JobClaimResult> => {
    const result = await db.query<{ id: string; job: string; state: string }>(
      `WITH candidate AS (
      SELECT j.job_id,j.attempt_count>=3 AS exhausted FROM scheduled_jobs j JOIN tenants t USING (tenant_id)
      WHERE j.tenant_id=$1 AND t.scope=$2 AND t.disabled_at IS NULL
        AND ($4::bytea IS NULL OR t.credential_fingerprint=$4)
        AND ${claimWhereBySource[source]}
        AND ($5::boolean OR ${activeSandboxDeskExists('j.tenant_id', 'j.conversation_id')})
      ORDER BY ${claimOrderBySource[source]} LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    ) UPDATE scheduled_jobs j SET lease_token=CASE WHEN NOT exhausted THEN $3::uuid END,
      lease_expires_at=CASE WHEN NOT exhausted THEN clock_timestamp()+interval '30 seconds' END,
      state=CASE WHEN exhausted THEN 'review' ELSE 'leased' END,
      attempt_count=j.attempt_count+CASE WHEN exhausted THEN 0 ELSE 1 END
      FROM candidate WHERE j.job_id=candidate.job_id
      RETURNING j.conversation_id AS id,j.job_id AS job,j.state`,
      [tenant.tenant, tenant.scope, lease, fingerprint, notSandbox],
    )
    const row = result.rows[0]
    if (!row) return { kind: 'empty' }
    if (row.state === 'review') return { kind: 'exhausted', jobId: row.job }
    return row.state === 'leased'
      ? { kind: 'leased', job: { tenant: tenant.tenant, scope: tenant.scope, id: row.id, job: row.job, lease } }
      : { kind: 'empty' }
  }
  return store.budget ? inTransaction(store.pool, runClaim, store.budget) : runClaim(store.pool)
}

export async function claimJob(
  store: Store,
  tenant: Tenant,
  credentialFingerprint?: Buffer,
): Promise<Job | null> {
  const claimed = await claimNextJob(store, tenant, { source: 'any', credentialFingerprint })
  return claimed.kind === 'leased' ? claimed.job : null
}

async function canProcess(client: PoolClient, row: Conversation, job: JobState) {
  if (!eligible(row) || !row.identified || row.hasInbound || row.version !== job.expected_version ||
      row.ndrStatus?.toLowerCase() !== 'open' || !supportsOpening(row.reasonCode) || row.state !== 'open' ||
      row.proposal !== null || row.actionVersion !== null) return false

  if (isSandboxDesk(row.tenant) && !(await client.query(`SELECT FROM sandbox_cases f
    JOIN sandbox_desks d USING(tenant_id,batch_id) WHERE f.tenant_id=$1 AND f.conversation_id=$2
    AND d.token_digest IS NOT NULL AND d.operator_id IS NOT NULL
    AND d.ended_at IS NULL AND d.retired_at IS NULL AND d.expires_at>clock_timestamp()`, [row.tenant, row.id])).rowCount) return false
  const reminder = job.kind === 'reminder'
  if (row.sequence !== (reminder ? '2' : '3')) return false
  const ready = await client.query(`SELECT 1 FROM tenants t WHERE t.tenant_id=$1 AND t.scope='demo'
    AND t.credential_fingerprint IS NOT NULL
    AND NOT EXISTS (SELECT FROM proposals p WHERE p.tenant_id=t.tenant_id AND p.conversation_id=$2)
    AND NOT EXISTS (SELECT FROM actions a WHERE a.tenant_id=t.tenant_id AND a.ndr_id=$3 AND a.state<>'failed')
    AND EXISTS (SELECT FROM messages m WHERE m.tenant_id=t.tenant_id AND m.conversation_id=$2
      AND m.sequence_no=1 AND m.actor='assistant' AND m.content_ciphertext IS NOT NULL)
    AND ($4 OR (
      EXISTS (SELECT FROM scheduled_jobs j WHERE j.tenant_id=t.tenant_id AND j.conversation_id=$2
        AND j.kind='reminder' AND j.state='completed' AND j.expected_version=$5::bigint-1)
      AND EXISTS (SELECT FROM messages m WHERE m.tenant_id=t.tenant_id AND m.conversation_id=$2
        AND m.sequence_no=2 AND m.actor='assistant' AND m.content_ciphertext IS NOT NULL)))`,
  [row.tenant, row.id, row.ndr, reminder, row.version])
  return ready.rowCount === 1
}

// Execute one trusted demo claim. Browser delivery is the local message commit.
export function completeJob(store: Store, claim: Job, credentialFingerprint?: Buffer) {
  if (claim.scope !== 'demo') return Promise.resolve(false)
  const { pool, config, budget, signal } = store
  return locked({ pool, config, budget, signal }, claim, async (client, row) => {
    // A caller asserting a specific tenant binding must never cancel valid work if rotated mid-flight.
    if (credentialFingerprint) {
      const { rows: [tenantRow] } = await client.query<{ credential_fingerprint: Buffer | null }>(
        `SELECT credential_fingerprint FROM tenants WHERE tenant_id=$1 AND scope='demo' AND disabled_at IS NULL`,
        [row.tenant],
      )
      if (!tenantRow?.credential_fingerprint || tenantRow.credential_fingerprint.length !== 32
          || credentialFingerprint.length !== 32
          || !timingSafeEqual(tenantRow.credential_fingerprint, credentialFingerprint)) {
        return false
      }
    }
    const key = [row.tenant, row.id, claim.job, claim.lease]
    const { rows: [job] } = await client.query<JobState>(
      `SELECT kind,expected_version FROM scheduled_jobs WHERE ${liveClaim} FOR UPDATE`, key,
    )
    if (!job) return false
    // A pre-assignment reminder can target the version after the first opening.
    // This exception only releases a lease. It never authorizes completion.
    const beforeOpening = job.kind === 'reminder' && row.version === '1' &&
      row.sequence === '1' && job.expected_version === '2'
    if (isSandboxDesk(row.tenant) && eligible(row) && !row.hasInbound &&
        (row.version === job.expected_version || beforeOpening) && row.state === 'open') {
      const { rows: [desk] } = await client.query<{ unassigned_live: boolean }>(
        `SELECT (d.token_digest IS NULL AND d.ended_at IS NULL AND d.retired_at IS NULL) AS unassigned_live
         FROM sandbox_cases f JOIN sandbox_desks d USING (tenant_id,batch_id)
         WHERE f.tenant_id=$1 AND f.conversation_id=$2`,
        [row.tenant, row.id],
      )
      // Unassigned live inventory (including previously provisioned rows) must not be
      // permanently cancelled as stale merely because assignment has not occurred yet.
      if (desk?.unassigned_live) {
        await client.query(
          `UPDATE scheduled_jobs SET state='pending',lease_token=NULL,lease_expires_at=NULL,
           attempt_count=GREATEST(attempt_count-1,0) WHERE ${liveClaim}`,
          key,
        )
        return false
      }
    }
    if (!await canProcess(client, row, job)) {
      const cancelled = await client.query(`UPDATE scheduled_jobs SET state='cancelled',cancel_reason='stale',
        completed_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL WHERE ${liveClaim}`, key)
      if (cancelled.rowCount === 1) await event(client, row, 'reminder_cancelled')
      return false
    }

    if (job.kind === 'reminder') {
      const copy = deliveryReminder(row.language)
      await append(client, config, row, 'assistant', copy.text, undefined, copy.language)
      await event(client, row, 'message_saved', 'assistant')
      await event(client, row, 'reminder_recorded')
    }
    const activeDeskFence = isSandboxDesk(row.tenant)
      ? ` AND ${activeSandboxDeskExists('scheduled_jobs.tenant_id', 'scheduled_jobs.conversation_id')}`
      : ''
    const { rows: [done] } = await client.query<{ completed_at: string }>(
      `UPDATE scheduled_jobs SET state='completed',completed_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL
      WHERE ${liveClaim}${activeDeskFence} RETURNING completed_at::text`, key,
    )
    if (!done) throw Error('Job completion unavailable')

    if (job.kind === 'silence_handoff') {
      if (isSandboxDesk(row.tenant)) {
        const { rowCount } = await client.query(
          `SELECT 1 WHERE ${activeSandboxDeskExists('$1', '$2')}`,
          [row.tenant, row.id],
        )
        if (rowCount !== 1) throw Error('Sandbox assignment expired')
      }
      await takeOver(client, row, null)
    } else {
      const updated = await readConversation(client, row)
      if (!updated || BigInt(updated.version) !== BigInt(row.version) + 1n || updated.sequence !== '3') {
        throw Error('Reminder version unavailable')
      }
      // Replay has already been fenced by the completed job. A conflict here
      // is unexpected and must roll back the reminder as well as the handoff.
      const handoff = await client.query(
        `INSERT INTO scheduled_jobs
        (tenant_id,conversation_id,job_id,kind,expected_version,due_at)
        SELECT $1,$2,$3,'silence_handoff',$4,$5::timestamptz+$6 * interval '1 millisecond'
        WHERE $7::boolean OR ${activeSandboxDeskExists('$1', '$2')}`,
        [row.tenant, row.id, randomUUID(), updated.version, done.completed_at,
          handoffDelayMs(store, row.tenant), !isSandboxDesk(row.tenant)],
      )
      if (handoff.rowCount !== 1) throw Error('Silence handoff unavailable')
    }
    return true
  })
}
