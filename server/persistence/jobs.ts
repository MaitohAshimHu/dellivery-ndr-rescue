import { randomUUID } from 'node:crypto'
import { takeOver } from './conversations.ts'
import { cancelJobs, eligible, event, locked } from './records.ts'
import type { Ref, Store, Tenant } from './records.ts'

interface Job extends Ref {
  job: string
  lease: string
}

export function scheduleReminder(store: Store, ref: Ref, version: string) {
  return locked(store, ref, async (client, row) => {
    if (!eligible(row) || !row.identified || version !== row.version) return false
    const result = await client.query(
      `INSERT INTO scheduled_jobs
      (tenant_id,conversation_id,job_id,kind,expected_version,due_at)
      SELECT tenant_id,conversation_id,$3,'reminder',version,clock_timestamp()+$4 * interval '1 millisecond'
      FROM conversations WHERE tenant_id=$1 AND conversation_id=$2 AND last_inbound_at IS NULL
      ON CONFLICT DO NOTHING`,
      [row.tenant, row.id, randomUUID(), store.config.reminderMs],
    )
    return !!result.rowCount
  })
}

export async function claimJob(store: Store, tenant: Tenant): Promise<Job | null> {
  const lease = randomUUID()
  const result = await store.pool.query<{ id: string; job: string; state: string }>(
    `WITH candidate AS (
    SELECT job_id,attempt_count>=3 AS exhausted FROM scheduled_jobs JOIN tenants USING (tenant_id)
    WHERE tenant_id=$1 AND scope=$2 AND disabled_at IS NULL AND
      ((state='pending' AND due_at<=clock_timestamp()) OR (state='leased' AND lease_expires_at<=clock_timestamp()))
    ORDER BY due_at,job_id LIMIT 1 FOR UPDATE OF scheduled_jobs SKIP LOCKED
  ) UPDATE scheduled_jobs j SET lease_token=CASE WHEN NOT exhausted THEN $3::uuid END,
    lease_expires_at=CASE WHEN NOT exhausted THEN clock_timestamp()+interval '30 seconds' END,
    state=CASE WHEN exhausted THEN 'review' ELSE 'leased' END,
    attempt_count=attempt_count+CASE WHEN exhausted THEN 0 ELSE 1 END
    FROM candidate WHERE j.job_id=candidate.job_id
    RETURNING j.conversation_id AS id,j.job_id AS job,j.state`,
    [tenant.tenant, tenant.scope, lease],
  )
  const row = result.rows[0]
  return row?.state === 'leased'
    ? { tenant: tenant.tenant, scope: tenant.scope, id: row.id, job: row.job, lease }
    : null
}

// Record the local scheduling decision only. This milestone has no delivery transport.
export function completeJob(store: Store, claim: Job) {
  return locked(store, claim, async (client, row) => {
    const result = await client.query<{ kind: 'reminder' | 'silence_handoff'; expected_version: string }>(
      `SELECT kind,expected_version FROM scheduled_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND job_id=$3
       AND state='leased' AND lease_token=$4 AND lease_expires_at>clock_timestamp() FOR UPDATE`,
      [row.tenant, row.id, claim.job, claim.lease],
    )
    const job = result.rows[0]
    if (!job) return false
    if (!eligible(row) || !row.identified || row.version !== job.expected_version) {
      await cancelJobs(client, row, 'stale')
      return false
    }
    const update = await client.query(
      `UPDATE scheduled_jobs SET state='completed',completed_at=clock_timestamp(),
      lease_token=NULL,lease_expires_at=NULL WHERE tenant_id=$1 AND job_id=$2 AND lease_token=$3
      AND lease_expires_at>clock_timestamp()`,
      [row.tenant, claim.job, claim.lease],
    )
    if (!update.rowCount) return false
    if (job.kind === 'silence_handoff') {
      await takeOver(client, row, null)
    } else {
      await event(client, row, 'reminder_recorded')
      await client.query(
        `INSERT INTO scheduled_jobs
        (tenant_id,conversation_id,job_id,kind,expected_version,due_at)
        VALUES ($1,$2,$3,'silence_handoff',$4,clock_timestamp()+$5 * interval '1 millisecond')
        ON CONFLICT DO NOTHING`,
        [row.tenant, row.id, randomUUID(), row.version, store.config.handoffMs],
      )
    }
    return true
  })
}
