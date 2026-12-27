import type { Pool, PoolClient } from 'pg'
import { budgetedTransaction, checkBudget, transaction } from '../db.ts'
import type { DatabaseBudget } from '../db.ts'
import { policy } from './protection.ts'
import type { Config } from './protection.ts'
import type { DemoCredentialBinding } from './credentials.ts'

export interface Tenant {
  tenant: string
  scope: 'demo' | 'evaluator'
}
export interface Ref extends Tenant {
  id: string
}
export interface Store {
  pool: Pool
  config: Config
  businessClock?: () => Date
  transactionClient?: PoolClient
  signal?: AbortSignal
  budget?: DatabaseBudget
  demoCredential?: DemoCredentialBinding | null
  // Optional pre-dispatch browser-session recheck (never applied to post-dispatch reconciliation/receipts or opt_out).
  authorizePreDispatch?: (client: PoolClient) => Promise<boolean>
}
export type Actor = 'assistant' | 'human' | 'customer' | 'system'
export interface Conversation extends Ref {
  ndr: string
  brand?: string | null
  reasonCode: string
  ndrStatus: string | null
  language: string | null
  version: string
  actionVersion: string | null
  databaseTime: Date
  state:
    | 'open'
    | 'collecting'
    | 'awaiting_confirmation'
    | 'action_pending'
    | 'needs_review'
    | 'resolved'
    | 'closed'
  owner: 'bot' | 'human'
  ownerRef: string | null
  proposal: number | null
  sequence: string
  authorized: boolean
  closed: boolean
  hasInbound: boolean
  identified: boolean
  suppressed: boolean
  closeReason?: 'stop' | 'resolved' | 'rto' | 'payment_pending' | 'closed' | null
}

export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>, budget?: DatabaseBudget) {
  if (budget) return budgetedTransaction(pool, budget, work)
  const client = await pool.connect()
  try {
    return await transaction(client, () => work(client))
  } finally {
    client.release()
  }
}

// A tenant row serializes short lifecycle transactions, including STOP across multiple NDRs.
// Claims lock only queue rows and commit before any lifecycle authorization.
export async function lockTenant(client: PoolClient, ref: Tenant) {
  const result = await client.query(
    `SELECT 1 FROM tenants WHERE tenant_id=$1 AND scope=$2
    AND disabled_at IS NULL FOR UPDATE`,
    [ref.tenant, ref.scope],
  )
  if (!result.rowCount) throw Error('Tenant unavailable')
}

export async function bindTenant(client: PoolClient, ref: Tenant, fingerprint: Buffer) {
  // Concurrent first starts can conflict on either the tenant or the scoped fingerprint.
  // A second statement sees the winning insert and verifies its binding under lock.
  const values = [ref.tenant, ref.scope, fingerprint]
  const inserted = await client.query(
    `INSERT INTO tenants(tenant_id,scope,credential_fingerprint)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    values,
  )
  if (inserted.rowCount) return
  const result = await client.query(
    `UPDATE tenants SET credential_fingerprint=$3
    WHERE tenant_id=$1 AND scope=$2 AND disabled_at IS NULL
      AND (credential_fingerprint IS NULL OR credential_fingerprint=$3)`,
    values,
  )
  if (result.rowCount === 0) throw Error('Tenant binding unavailable')
}

// Both conversation reads use c for conversations and n for ndr_events.
export const conversationSuppressionSql = (policyParam: string) => `EXISTS (
  SELECT FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.policy_scope=${policyParam} AND
    ((s.target_type='customer' AND s.target_ref=n.customer_ref) OR
     (s.target_type='ndr' AND s.target_ndr_id=c.ndr_id)))`

export async function readConversation(db: Pool | PoolClient, ref: Ref, lock = false) {
  const result = await db.query<Conversation>(
    `SELECT c.tenant_id AS tenant,c.scope,c.conversation_id AS id,
    clock_timestamp() AS "databaseTime",c.ndr_id AS ndr,n.brand,n.reason_code AS "reasonCode",n.status AS "ndrStatus",c.language,c.version,c.action_version AS "actionVersion",c.state,c.owner,c.owner_ref AS "ownerRef",c.current_proposal_version AS proposal,
    c.next_message_seq AS sequence,c.closed_at IS NOT NULL AS closed,c.close_reason AS "closeReason",
    t.disabled_at IS NULL AND c.revoked_at IS NULL AND (c.scope='demo' OR
      (c.credential_expires_at>clock_timestamp() AND c.session_expires_at>clock_timestamp())) AS authorized,
    n.customer_ref IS NOT NULL AS identified,c.last_inbound_at IS NOT NULL AS "hasInbound",
    ${conversationSuppressionSql('$4')} AS suppressed
    FROM conversations c JOIN tenants t USING (tenant_id,scope)
    JOIN ndr_events n USING (tenant_id,ndr_id)
    WHERE c.tenant_id=$1 AND c.scope=$2 AND c.conversation_id=$3
    ${lock ? 'FOR UPDATE OF n,c' : ''}`,
    [ref.tenant, ref.scope, ref.id, policy],
  )
  return result.rows[0] ?? null
}

export async function locked<T>(
  store: Store,
  ref: Ref,
  work: (client: PoolClient, row: Conversation) => Promise<T>,
  beforeRowLock?: (client: PoolClient) => Promise<void>,
) {
  async function run(client: PoolClient) {
    checkBudget(store.budget)
    store.signal?.throwIfAborted()
    await lockTenant(client, ref)
    if (beforeRowLock) await beforeRowLock(client)
    const row = await readConversation(client, ref, true)
    if (!row) throw Error('Conversation unavailable')
    store.signal?.throwIfAborted()
    const result = await work(client, row)
    checkBudget(store.budget)
    store.signal?.throwIfAborted()
    return result
  }
  // Re-read state after each operation, keeping the outer turn's locks through commit.
  return store.transactionClient ? run(store.transactionClient) : inTransaction(store.pool, run, store.budget)
}

export function eligible(row: Conversation) {
  return row.authorized && !row.closed && !row.suppressed && row.owner === 'bot'
}

export async function event(
  client: PoolClient,
  row: { tenant: string; ndr: string; id?: string | null },
  type: string,
  actor: Actor = 'system',
  proposal?: number | null,
  action?: string,
) {
  const inserted = await client.query(
    `INSERT INTO timeline_events
    (tenant_id,ndr_id,conversation_id,event_type,actor,proposal_version,action_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [row.tenant, row.ndr, row.id, type, actor, proposal, action],
  )
  if (inserted.rowCount !== 1) throw Error('Timeline event unavailable')
}

export async function append(
  client: PoolClient,
  config: Config,
  row: Conversation,
  actor: Actor,
  text: string,
  proposal?: number,
  language?: string,
) {
  if (!text.trim() || text.length > 8192) throw Error('Invalid message')
  const content = config.seal('message', [row.tenant, row.id, row.sequence, actor], text)
  const inserted = await client.query(
    `INSERT INTO messages
    (tenant_id,conversation_id,sequence_no,actor,content_ciphertext,proposal_version,language)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [row.tenant, row.id, row.sequence, actor, content, proposal, language],
  )
  if (inserted.rowCount !== 1) throw Error('Message unavailable')
  const updated = await client.query(
    `UPDATE conversations SET next_message_seq=next_message_seq+1,version=version+1,
    updated_at=clock_timestamp(),language=coalesce($3,language),
    last_inbound_at=CASE WHEN $4 THEN clock_timestamp() ELSE last_inbound_at END
    WHERE tenant_id=$1 AND conversation_id=$2`,
    [row.tenant, row.id, language, actor === 'customer'],
  )
  if (updated.rowCount !== 1) throw Error('Message sequence unavailable')
}

export async function cancelJobs(client: PoolClient, row: Conversation, reason: string) {
  const result = await client.query(
    `UPDATE scheduled_jobs SET state='cancelled',cancel_reason=$3,
    lease_token=NULL,lease_expires_at=NULL,completed_at=clock_timestamp()
    WHERE tenant_id=$1 AND conversation_id=$2 AND state IN ('pending','leased','review')`,
    [row.tenant, row.id, reason],
  )
  if (result.rowCount) await event(client, row, 'reminder_cancelled')
}

export async function invalidateProposal(client: PoolClient, row: Conversation) {
  const result = await client.query(
    `UPDATE proposals SET status='superseded'
    WHERE tenant_id=$1 AND conversation_id=$2 AND status IN ('draft','presented')`,
    [row.tenant, row.id],
  )
  if (result.rowCount) await event(client, row, 'proposal_superseded', 'system', row.proposal)
}

export async function cancelUndispatchedDeliveryChanges(client: PoolClient, row: Conversation) {
  // v0 pending rows must enter processing before cancellation under guard_action.
  await client.query(`UPDATE actions SET state='processing',lease_token=gen_random_uuid(),
    lease_expires_at=clock_timestamp()+interval '1 second' WHERE tenant_id=$1 AND conversation_id=$2
    AND (address_wire OR delivery_wire) AND state='pending' AND dispatch_started_at IS NULL`, [row.tenant, row.id])
  const cancelled = await client.query<{ action_id: string; proposal_version: number }>(
    `UPDATE actions SET state='failed',outcome_code='cancelled',lease_token=NULL,lease_expires_at=NULL,
      updated_at=clock_timestamp(),completed_at=clock_timestamp() WHERE tenant_id=$1 AND conversation_id=$2
        AND (payload_version=1 OR address_wire OR delivery_wire) AND state IN ('pending','processing') AND dispatch_started_at IS NULL
      RETURNING action_id,proposal_version`, [row.tenant, row.id],
  )
  for (const action of cancelled.rows) await event(client, row, 'action_cancelled', 'system', action.proposal_version, action.action_id)
}

export async function close(
  client: PoolClient,
  config: Config,
  row: Conversation,
  reason: 'stop' | 'resolved' | 'rto' | 'payment_pending' | 'closed',
) {
  if (row.closed) return
  await invalidateProposal(client, row)
  await cancelJobs(client, row, reason === 'stop' ? 'stop' : 'closed')
  await client.query(
    `UPDATE conversations SET state=$3,closed_at=clock_timestamp(),close_reason=$4,
    action_version=CASE WHEN $4='stop' OR $4='closed' THEN NULL ELSE action_version END,
    updated_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND conversation_id=$2`,
    [row.tenant, row.id, reason === 'resolved' || reason === 'rto' || reason === 'payment_pending' ? 'resolved' : 'closed', reason],
  )
  if (reason === 'stop' || reason === 'closed') await cancelUndispatchedDeliveryChanges(client, row)
  await client.query(
    `UPDATE messages m SET purge_after=c.closed_at+$3 * interval '24 hours'
    FROM conversations c WHERE m.tenant_id=$1 AND m.conversation_id=$2
      AND c.tenant_id=m.tenant_id AND c.conversation_id=m.conversation_id`,
    [row.tenant, row.id, config.retentionDays],
  )
  await event(client, row, 'conversation_closed')
}
