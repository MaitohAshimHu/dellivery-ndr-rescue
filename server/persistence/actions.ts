import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { recoverCredential } from './conversations.ts'
import { deliveryWindow } from '../window.ts'
import { close, eligible, event, inTransaction, lockTenant, readConversation } from './records.ts'
import type { Conversation, Store, Tenant } from './records.ts'

interface Claim extends Tenant {
  action: string
  lease: string
  credentialConversationId: string | null
}

interface Action {
  action_id: string
  conversation_id: string | null
  ndr_id: string
  proposal_version: number | null
  kind: 'opt_out' | 'reattempt' | 'rto' | 'prepaid' | 'address_update'
  state: 'processing' | 'uncertain'
  expected_version: string | null
  dispatch_started_at: Date | null
  idempotency_key: string
  payload_ciphertext: Buffer
  attempt_count: number
}

type Outcome =
  | 'confirmed'
  | 'rejected'
  | 'unconfirmed'
  | 'cancelled'
  | 'lease_expired'
  | { retry: 'verified_safe'; delayMs: number }

export async function claimAction(store: Store, tenant: Tenant): Promise<Claim | null> {
  const lease = randomUUID()
  // A queue-only statement never waits for the lifecycle locks while holding a queue lock.
  const result = await store.pool.query<{ action_id: string; grant_id: string | null; state: string }>(
    `WITH available AS (
      SELECT conversation_id FROM conversations WHERE tenant_id=$1 AND scope='evaluator'
        AND revoked_at IS NULL AND credential_expires_at>clock_timestamp()
        AND credential_ciphertext IS NOT NULL
      ORDER BY credential_expires_at DESC,conversation_id LIMIT 1
    ), candidate AS (
      SELECT action_id, state='processing' AS expired,
        state='processing' AND lease_recoveries>=2 AS exhausted,
        CASE WHEN kind='opt_out' THEN (SELECT conversation_id FROM available)
             ELSE conversation_id END AS grant_id
      FROM actions JOIN tenants USING (tenant_id)
      WHERE tenant_id=$1 AND scope=$2 AND disabled_at IS NULL AND
        ((state='pending' AND next_retry_at<=clock_timestamp()) OR
         (state='blocked' AND block_reason='authorization_required' AND EXISTS(SELECT FROM available)) OR
         (state='processing' AND lease_expires_at<=clock_timestamp() AND dispatch_started_at IS NULL))
      ORDER BY next_retry_at,action_id LIMIT 1 FOR UPDATE OF actions SKIP LOCKED
    ) UPDATE actions a SET lease_token=CASE WHEN NOT exhausted THEN $3::uuid END,
      lease_expires_at=CASE WHEN NOT exhausted THEN clock_timestamp()+interval '30 seconds' END,
      lease_recoveries=lease_recoveries+CASE WHEN expired AND NOT exhausted THEN 1 ELSE 0 END,
      block_reason=CASE WHEN exhausted THEN 'lease_limit' END,
      updated_at=clock_timestamp(),state=CASE WHEN exhausted THEN 'blocked' ELSE 'processing' END FROM candidate
      WHERE a.action_id=candidate.action_id RETURNING a.action_id,candidate.grant_id,a.state`,
    [tenant.tenant, tenant.scope, lease],
  )
  const row = result.rows[0]
  if (row?.state !== 'processing') return null
  const claim = {
    tenant: tenant.tenant,
    scope: tenant.scope,
    action: row.action_id,
    credentialConversationId: row.grant_id,
    lease,
  }
  if (tenant.scope === 'evaluator' && !row.grant_id) {
    // Park before asking the worker to obtain quota for a missing grant.
    await withAction(store, tenant, claim.action, (client, item) =>
      block(client, claim, item, 'authorization_required'),
    )
    return null
  }
  return claim
}

async function withAction<T>(
  store: Store,
  tenant: Tenant,
  action: string,
  work: (client: PoolClient, item: Action, conversation: Conversation | null) => Promise<T>,
) {
  return inTransaction(store.pool, async client => {
    await lockTenant(client, tenant)
    const parent = await client.query<{ conversation_id: string | null }>(
      `SELECT conversation_id
      FROM actions WHERE tenant_id=$1 AND action_id=$2`,
      [tenant.tenant, action],
    )
    const id = parent.rows[0]?.conversation_id
    const conversation = id ? await readConversation(client, { ...tenant, id }, true) : null
    const result = await client.query<Action>(
      `SELECT * FROM actions WHERE tenant_id=$1 AND action_id=$2
      AND state IN ('processing','uncertain') FOR UPDATE`,
      [tenant.tenant, action],
    )
    const item = result.rows[0]
    return item ? work(client, item, conversation) : null
  })
}

type Source = { lease: string } | 'expired' | 'reconciliation'

async function transition(
  client: PoolClient,
  store: Store,
  tenant: Tenant,
  item: Action,
  conversation: Conversation | null,
  source: Source,
  outcome: Outcome,
) {
  const retry = typeof outcome === 'object'
  if (retry && (outcome.retry !== 'verified_safe' || source === 'reconciliation')) throw Error('Unsafe replay')
  if (retry && (!Number.isSafeInteger(outcome.delayMs) || outcome.delayMs < 0)) throw Error('Invalid retry delay')
  let state = 'failed'
  if (outcome === 'confirmed') state = 'succeeded'
  if (outcome === 'unconfirmed' || outcome === 'lease_expired') state = 'uncertain'
  if (retry) state = 'pending'
  const result = await client.query(
    `UPDATE actions SET state=$3,outcome_code=$4,updated_at=clock_timestamp(),
    next_retry_at=clock_timestamp()+$5 * interval '1 millisecond',
    dispatch_started_at=CASE WHEN $3='pending' THEN NULL ELSE dispatch_started_at END,
    completed_at=CASE WHEN $3 IN ('failed','succeeded') THEN clock_timestamp() END,
    lease_token=NULL,lease_expires_at=NULL
    WHERE tenant_id=$1 AND action_id=$2 AND (
      (state='processing' AND lease_token=$6 AND lease_expires_at>clock_timestamp()) OR
      ($7 AND state='processing' AND lease_expires_at<=clock_timestamp() AND dispatch_started_at IS NOT NULL) OR
      ($8 AND state='uncertain'))`,
    [
      tenant.tenant,
      item.action_id,
      state,
      retry ? 'retry_safe' : outcome,
      retry ? outcome.delayMs : null,
      typeof source === 'object' ? source.lease : null,
      source === 'expired',
      source === 'reconciliation',
    ],
  )
  if (!result.rowCount) return false
  const row = { tenant: tenant.tenant, ndr: item.ndr_id, id: item.conversation_id }
  await event(client, row, 'action_' + state, 'system', item.proposal_version, item.action_id)
  if (!conversation || conversation.closed || item.kind === 'opt_out') return true
  if (conversation.state === 'needs_review' && !conversation.actionVersion) return true
  if (state === 'succeeded') {
    await close(client, store.config, conversation, item.kind === 'rto' ? 'rto' : 'resolved')
  } else if (state !== 'pending') {
    await client.query(
      `UPDATE conversations SET state=$3,updated_at=clock_timestamp(),version=version+1
      WHERE tenant_id=$1 AND conversation_id=$2`,
      [tenant.tenant, conversation.id, state === 'uncertain' ? 'needs_review' : 'collecting'],
    )
  }
  return true
}

async function block(client: PoolClient, claim: Claim, item: Action, reason: 'authorization_required' | 'review') {
  const result = await client.query(
    `UPDATE actions SET state='blocked',block_reason=$4,updated_at=clock_timestamp(),
        lease_token=NULL,lease_expires_at=NULL WHERE tenant_id=$1 AND action_id=$2 AND lease_token=$3
        AND lease_expires_at>clock_timestamp() AND dispatch_started_at IS NULL`,
    [claim.tenant, claim.action, claim.lease, reason],
  )
  if (result.rowCount)
    await event(
      client,
      { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
      'action_blocked',
      'system',
      item.proposal_version,
      item.action_id,
    )
  return null
}

// Obtain quota and resolve the credential before entering this short authorization transaction.
// The returned request may be dispatched only once, after COMMIT.
export function authorizeDispatch(store: Store, claim: Claim) {
  return withAction(store, claim, claim.action, async (client, item, row) => {
    if (item.state !== 'processing' || item.dispatch_started_at) return null
    if (item.kind === 'opt_out' && claim.scope === 'evaluator') {
      // The tenant is the durable grant lookup boundary. The shipment FK never
      // points at a different shipment just to borrow its grant.
      const id = claim.credentialConversationId
      if (
        !id ||
        !(await recoverCredential({ tenant: claim.tenant, scope: claim.scope, id }, client, store.config))
      )
        return block(client, claim, item, 'authorization_required')
    }
    if (
      item.kind !== 'opt_out' &&
      row &&
      eligible(row) &&
      (row.state === 'needs_review' || row.actionVersion !== item.expected_version)
    )
      return block(client, claim, item, 'review')
    if (
      item.kind !== 'opt_out' &&
      (!row || !eligible(row) || row.state !== 'action_pending' || row.proposal !== item.proposal_version)
    ) {
      await transition(client, store, claim, item, row, claim, 'cancelled')
      return null
    }
    const body = store.config.open('action', [claim.tenant, item.action_id, item.kind], item.payload_ciphertext)
    if (item.kind === 'reattempt') {
      const { date } = JSON.parse(body)
      const window = deliveryWindow(store.businessClock?.() ?? row!.databaseTime)
      if (!window.some(day => day.eligible && day.date === date)) {
        await transition(client, store, claim, item, row, claim, 'cancelled')
        return null
      }
    }
    const updated = await client.query(
      `UPDATE actions SET dispatch_started_at=clock_timestamp(),
      attempt_count=attempt_count+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND action_id=$2
      AND lease_token=$3 AND lease_expires_at>clock_timestamp() AND dispatch_started_at IS NULL`,
      [claim.tenant, claim.action, claim.lease],
    )
    if (!updated.rowCount) return null
    await event(
      client,
      { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
      'dispatch_authorized',
      'system',
      item.proposal_version,
      item.action_id,
    )
    return { body, kind: item.kind, idempotencyKey: item.idempotency_key, attempt: item.attempt_count + 1 }
  })
}

export function recordOutcome(
  store: Store,
  claim: Claim,
  outcome: Exclude<Outcome, 'cancelled' | 'lease_expired'>,
) {
  return withAction(store, claim, claim.action, async (client, item, row) => {
    if (!item.dispatch_started_at || item.state !== 'processing') return false
    return transition(client, store, claim, item, row, claim, outcome)
  })
}

export async function recoverActions(store: Store, tenant: Tenant) {
  const result = await store.pool.query<{ action_id: string }>(
    `SELECT action_id FROM actions JOIN tenants USING (tenant_id)
    WHERE tenant_id=$1 AND scope=$2 AND state='processing' AND lease_expires_at<=clock_timestamp()
      AND dispatch_started_at IS NOT NULL ORDER BY lease_expires_at LIMIT 50`,
    [tenant.tenant, tenant.scope],
  )
  for (const item of result.rows) {
    await withAction(store, tenant, item.action_id, (client, action, row) =>
      transition(client, store, tenant, action, row, 'expired', 'lease_expired'),
    )
  }
}

// Only authoritative remote evidence may resolve an uncertain dispatch.
export function reconcile(store: Store, tenant: Tenant, action: string, evidence: 'confirmed' | 'rejected') {
  return withAction(store, tenant, action, (client, item, row) =>
    transition(client, store, tenant, item, row, 'reconciliation', evidence),
  )
}
