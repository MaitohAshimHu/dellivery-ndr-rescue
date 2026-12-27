import { brandAllows } from '../brand-config.ts'
import { describeAddressShipment } from '../tms/address.ts'
import { classifyShipment } from '../tms/reattempt.ts'
import { sandboxEvidence } from '../tms/sandbox.ts'
import type { ReliableReadResult } from '../tms/reliability.ts'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { addressCopy } from '../address.ts'
import { addressDispatchMarginMs } from '../tms/reliability.ts'
import { addressFinalizationMs, decodeAddress } from '../tms/address.ts'
import { deliveryCompletion, deliveryCopy } from '../delivery-copy.ts'
import { decodeDeliveryAction, deliveryDispatchMarginMs, deliveryFinalizationMs, type ConfirmedDeliveryAction,
  type DeliveryAction, type DeliveryEvidenceSource } from '../tms/delivery-actions.ts'
import { isValidApiKey, isValidShipmentAwb } from '../tms/request-values.ts'
import { responseCopy } from '../conversation-copy.ts'
import { checkBudget, remainingMs } from '../db.ts'
import { recoverCredential } from './conversations.ts'
import { resolveConversationCredential, resolveDemoCredential, validDemoBinding } from './credentials.ts'
import { decodeReattempt } from '../tms/reattempt.ts'
import { deliveryWindow } from '../window.ts'
import { append, close, eligible, event, inTransaction, lockTenant, locked, readConversation } from './records.ts'
import type { Conversation, Ref, Store, Tenant } from './records.ts'

interface Claim extends Tenant {
  action: string
  lease: string
  credentialConversationId: string | null
  deliveryKind?: DeliveryAction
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
  lease_expires_at: Date | null
  created_at: Date
  idempotency_key: string
  payload_ciphertext: Buffer
  attempt_count: number
  address_wire: boolean
  delivery_wire: boolean
  shipment_ref: Buffer | null
  suppression_id: string | null
  payload_version: number
}

type Outcome =
  | 'confirmed'
  | 'rejected'
  | 'unconfirmed'
  | 'cancelled'
  | 'lease_expired'
  | { retry: 'verified_safe'; delayMs: number }

type ClaimTarget = { id: string; action: string; kind?: 'address_update' | ConfirmedDeliveryAction }
  | { action: string; kind: 'opt_out'; id?: never }

export async function claimAction(store: Store, tenant: Tenant, target?: ClaimTarget): Promise<Claim | null> {
  const isDemoTargeted = tenant.scope === 'demo' && target !== undefined
  const demoBinding = isDemoTargeted ? validDemoBinding(store.demoCredential) : null
  // Never claim or alter another demo tenant's targeted action or run without configured demo credentials.
  if (isDemoTargeted && (!demoBinding || demoBinding.tenant !== tenant.tenant)) return null
  const demoFingerprint = demoBinding ? store.config.digest('tenant', demoBinding.apiKey) : null
  const lease = randomUUID()
  // A queue-only statement never waits for the lifecycle locks while holding a queue lock.
  const result = await inTransaction(store.pool, client => client.query<{ action_id: string; grant_id: string | null; state: string }>(
    `WITH available AS (
      SELECT conversation_id FROM conversations WHERE tenant_id=$1 AND scope='evaluator'
        AND revoked_at IS NULL AND credential_expires_at>clock_timestamp()
        AND credential_ciphertext IS NOT NULL AND ($6<>'opt_out' OR NOT opt_out_grant_invalid)
      ORDER BY credential_expires_at DESC,conversation_id LIMIT 1
    ), candidate AS (
      SELECT action_id, state='processing' AS expired,
        state='processing' AND lease_recoveries>=2 AS exhausted,
        CASE WHEN kind='opt_out' AND scope='evaluator' THEN (SELECT conversation_id FROM available)
             WHEN scope='demo' THEN NULL
             ELSE conversation_id END AS grant_id
      FROM actions JOIN tenants USING (tenant_id)
      WHERE tenant_id=$1 AND scope=$2 AND disabled_at IS NULL AND
        (scope<>'demo' OR $4::uuid IS NULL OR kind='opt_out' OR ($7::text IS NOT NULL AND tenant_id=$7 AND credential_fingerprint=$8)) AND
        (($4::uuid IS NULL AND payload_version=0 AND NOT address_wire AND NOT delivery_wire) OR
         (action_id=$4 AND kind=$6 AND (
           (kind='opt_out' AND attempt_count=0 AND scope IN ('evaluator','demo')) OR
           (scope IN ('evaluator','demo') AND conversation_id=$5 AND (
            (kind='address_update' AND address_wire) OR (kind='reattempt' AND payload_version=1) OR
            (kind IN ('prepaid','rto') AND delivery_wire AND attempt_count=0)))))) AND
        ((state='pending' AND next_retry_at<=clock_timestamp()) OR
         (state='blocked' AND block_reason='authorization_required' AND kind='opt_out' AND (
           (scope='evaluator' AND EXISTS(SELECT FROM available)) OR
           (scope='demo' AND $7::text IS NOT NULL AND tenant_id=$7 AND credential_fingerprint=$8))) OR
         (state='processing' AND lease_expires_at<=clock_timestamp() AND dispatch_started_at IS NULL))
      ORDER BY next_retry_at,action_id LIMIT 1 FOR UPDATE OF actions SKIP LOCKED
    ) UPDATE actions a SET lease_token=CASE WHEN NOT exhausted THEN $3::uuid END,
      lease_expires_at=CASE WHEN NOT exhausted THEN clock_timestamp()+interval '30 seconds' END,
      lease_recoveries=lease_recoveries+CASE WHEN expired AND NOT exhausted THEN 1 ELSE 0 END,
      block_reason=CASE WHEN exhausted THEN 'lease_limit' END,
      updated_at=clock_timestamp(),state=CASE WHEN exhausted THEN 'blocked' ELSE 'processing' END FROM candidate
      WHERE a.action_id=candidate.action_id RETURNING a.action_id,candidate.grant_id,a.state`,
    [tenant.tenant, tenant.scope, lease, target?.action ?? null, target?.id ?? null, target?.kind ?? 'reattempt',
      demoBinding?.tenant ?? null, demoFingerprint],
  ), store.budget)
  const row = result.rows[0]
  if (row?.state !== 'processing') return null
  const claim = {
    tenant: tenant.tenant,
    scope: tenant.scope,
    action: row.action_id,
    credentialConversationId: row.grant_id,
    lease,
    ...(target?.kind && target.kind !== 'address_update' ? { deliveryKind: target.kind } : {}),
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
    checkBudget(store.budget)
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
    checkBudget(store.budget)
    return item ? work(client, item, conversation) : null
  }, store.budget)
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
  evidenceSource?: DeliveryEvidenceSource,
) {
  const retry = typeof outcome === 'object'
  if (retry && (outcome.retry !== 'verified_safe' || source === 'reconciliation')) throw Error('Unsafe replay')
  if (retry && (!Number.isSafeInteger(outcome.delayMs) || outcome.delayMs < 0)) throw Error('Invalid retry delay')
  let state = 'failed'
  if (outcome === 'confirmed') state = 'succeeded'
  if (outcome === 'unconfirmed' || outcome === 'lease_expired') state = 'uncertain'
  if (retry) state = 'pending'
  const versioned = item.payload_version === 1
  let mayReply = !!conversation && eligible(conversation) && conversation.actionVersion === item.expected_version
    && conversation.proposal === item.proposal_version
  if (item.address_wire && conversation && mayReply) {
    mayReply = await addressMatches(client, store, conversation, item)
  }
  if (item.delivery_wire && conversation && mayReply && state === 'succeeded') {
    mayReply = !!await deliveryTarget(client, store, tenant, item, conversation, 'receipt')
  }
  let resultSequence: string | null = null
  if (versioned && state === 'succeeded' && conversation && mayReply && item.proposal_version !== null) {
    const { date, slot } = decodeReattempt(store.config.open('action', [tenant.tenant, item.action_id, item.kind], item.payload_ciphertext))
    resultSequence = conversation.sequence
    await append(client, store.config, conversation, 'assistant', responseCopy(conversation.language).booked(date, slot), item.proposal_version)
    await event(client, conversation, 'message_saved', 'assistant', item.proposal_version, item.action_id)
  }
  let addressSequence: string | null = null
  if (item.address_wire && state === 'succeeded' && conversation && mayReply && item.proposal_version !== null) {
    addressSequence = conversation.sequence
    await append(client, store.config, conversation, 'assistant', addressCopy(conversation.language).confirmed, item.proposal_version)
    await event(client, conversation, 'message_saved', 'assistant', item.proposal_version, item.action_id)
  }
  let deliverySequence: string | null = null
  if (item.delivery_wire && state === 'succeeded' && conversation && mayReply && item.proposal_version !== null &&
    (item.kind === 'prepaid' || item.kind === 'rto')) {
    deliverySequence = conversation.sequence
    await append(client, store.config, conversation, 'assistant', deliveryCompletion(conversation.language, item.kind), item.proposal_version)
    await event(client, conversation, 'message_saved', 'assistant', item.proposal_version, item.action_id)
  }
  const storedEvidence = state === 'succeeded' ? evidenceSource ?? null : null
  const result = await client.query(
    `UPDATE actions SET state=$3,outcome_code=$4,updated_at=clock_timestamp(),
    next_retry_at=clock_timestamp()+$5 * interval '1 millisecond',
    dispatch_started_at=CASE WHEN $3='pending' THEN NULL ELSE dispatch_started_at END,
    completed_at=CASE WHEN $3 IN ('failed','succeeded') THEN clock_timestamp() END,
    lease_token=NULL,lease_expires_at=NULL,result_message_seq=$9,address_receipt=$10,delivery_receipt=$11,
    evidence_source=$12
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
      resultSequence, addressSequence, deliverySequence, storedEvidence,
    ],
  )
  if (!result.rowCount) {
    if (resultSequence || addressSequence || deliverySequence) throw Error('Action outcome changed')
    return false
  }
  const row = { tenant: tenant.tenant, ndr: item.ndr_id, id: item.conversation_id }
  await event(client, row, versioned && outcome === 'cancelled' ? 'action_cancelled' : 'action_' + state,
    'system', item.proposal_version, item.action_id)
  if (storedEvidence) {
    await event(client, row, storedEvidence === 'sync_corroborated' ? 'action_evidence_corroborated' : 'action_evidence_keyed',
      'system', item.proposal_version, item.action_id)
  }
  if (state === 'succeeded' && item.kind === 'prepaid') {
    await event(client, row, 'payment_link_initiated', 'system', item.proposal_version, item.action_id)
  }
  if (versioned && (outcome === 'confirmed' || outcome === 'rejected')) {
    const receipt = source === 'reconciliation' ? 'action_evidence_' + outcome : 'action_rejection_received'
    await event(client, row, receipt, 'system', item.proposal_version, item.action_id)
  }
  if (!conversation || conversation.closed || item.kind === 'opt_out') return true
  if (conversation.state === 'needs_review' && !conversation.actionVersion) return true
  if ((item.address_wire || item.delivery_wire) && !mayReply) {
    if (conversation.owner === 'bot' && conversation.state === 'action_pending')
      await client.query(`UPDATE conversations SET state='needs_review',action_version=NULL,version=version+1
        WHERE tenant_id=$1 AND conversation_id=$2`, [tenant.tenant, conversation.id])
    return true
  }
  if (versioned && (conversation.owner !== 'bot' || (state === 'succeeded' && !resultSequence))) return true
  if (state === 'succeeded') {
    const closeReason = item.kind === 'rto' ? 'rto' : item.kind === 'prepaid' ? 'payment_pending' : 'resolved'
    await close(client, store.config, conversation, closeReason)
  } else if (state !== 'pending') {
    await client.query(
      `UPDATE conversations SET state=$3,updated_at=clock_timestamp(),version=version+1,
        action_version=CASE WHEN $4 THEN NULL ELSE action_version END
      WHERE tenant_id=$1 AND conversation_id=$2`,
      [tenant.tenant, conversation.id, state === 'uncertain' ? 'needs_review' : 'collecting', (item.address_wire || item.delivery_wire) && state === 'failed'],
    )
  }
  return true
}

async function blockRow(client: PoolClient, claim: Claim, item: Action, reason: 'authorization_required' | 'review') {
  const result = await client.query(
    `UPDATE actions SET state='blocked',block_reason=$4,updated_at=clock_timestamp(),
        lease_token=NULL,lease_expires_at=NULL WHERE tenant_id=$1 AND action_id=$2 AND lease_token=$3
        AND state='processing' AND lease_expires_at>clock_timestamp() AND dispatch_started_at IS NULL`,
    [claim.tenant, claim.action, claim.lease, reason],
  )
  if (result.rowCount) {
    await event(
      client,
      { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
      'action_blocked',
      'system',
      item.proposal_version,
      item.action_id,
    )
    return true
  }
  return false
}

async function block(client: PoolClient, claim: Claim, item: Action, reason: 'authorization_required' | 'review') {
  await blockRow(client, claim, item, reason)
  return null
}

export function blockReattempt(store: Store, claim: Claim, reason: 'authorization_required' | 'review') {
  return withAction(store, claim, claim.action, async (client, item) => {
    if (item.payload_version !== 1 || item.state !== 'processing' || item.dispatch_started_at) return false
    return blockRow(client, claim, item, reason)
  })
}

// Obtain quota and resolve the credential before entering this short authorization transaction.
// The returned request may be dispatched only once, after COMMIT.
export function authorizeDispatch(store: Store, claim: Claim, addressKey?: string) {
  return withAction(store, claim, claim.action, async (client, item, row) => {
    if (item.state !== 'processing' || item.dispatch_started_at || claim.deliveryKind || item.delivery_wire) return null
    if (row && !brandAllows(row.brand, item.kind)) return block(client, claim, item, 'review')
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
    const versioned = item.payload_version === 1
    const grantMatches = claim.scope === 'evaluator'
      ? (!!row && claim.credentialConversationId === row.id)
      : claim.credentialConversationId === null
    if (
      item.kind !== 'opt_out' &&
      versioned &&
      row &&
      !row.closed &&
      !row.suppressed &&
      row.owner === 'bot' &&
      (!store.budget || !row.authorized || !grantMatches ||
        (await resolveConversationCredential(row, client, store.config, store.demoCredential)).kind !== 'resolved')
    )
      return block(client, claim, item, 'authorization_required')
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
    if (item.address_wire) {
      const resolved = row ? await resolveConversationCredential(row, client, store.config, store.demoCredential) : { kind: 'missing' as const }
      if (!row || !store.budget || !addressKey || !grantMatches || resolved.kind !== 'resolved' || resolved.key !== addressKey)
        return block(client, claim, item, 'authorization_required')
      if (item.attempt_count || !await addressMatches(client, store, row, item))
        return block(client, claim, item, 'review')
    }
    if (item.kind !== 'opt_out' && store.authorizePreDispatch && !await store.authorizePreDispatch(client)) {
      return block(client, claim, item, 'authorization_required')
    }
    if (versioned && item.attempt_count > 0) {
      const proof = await client.query(`SELECT 1 FROM reattempt_replays WHERE tenant_id=$1 AND ndr_id=$2
        AND action_id=$3 AND attempt_no=$4 AND expires_at>clock_timestamp()`,
      [claim.tenant, item.ndr_id, item.action_id, item.attempt_count])
      if (!proof.rowCount) return block(client, claim, item, 'review')
    }
    const clock = versioned ? (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now : row?.databaseTime
    let dispatchDate: string | null = null
    if (item.kind === 'reattempt') {
      const { date } = versioned ? decodeReattempt(body) : JSON.parse(body)
      const window = deliveryWindow(store.businessClock?.() ?? clock!)
      if (!window.some(day => day.eligible && day.date === date)) {
        await transition(client, store, claim, item, row, claim, 'cancelled')
        return null
      }
      if (versioned && !store.businessClock) dispatchDate = date
    }
    checkBudget(store.budget)
    let remaining = store.budget ? remainingMs(store.budget) : 0
    if (item.address_wire && store.budget) {
      remaining = Math.min(remaining, store.budget.deadlineMs - Date.now()) - addressFinalizationMs - addressDispatchMarginMs
      if (remaining < 1) return null
    }
    const cutoff = store.budget && clock ? new Date(clock.getTime() + remaining) : null
    if (!await markDispatch(client, claim, item, cutoff, dispatchDate)) return null
    return { body, kind: item.kind, idempotencyKey: item.idempotency_key, attempt: item.attempt_count + 1 }
  })
}

async function markDispatch(client: PoolClient, claim: Claim, item: Action, cutoff: Date | null, dispatchDate: string | null) {
  const updated = await client.query(
    `UPDATE actions SET dispatch_started_at=clock_timestamp(),
    attempt_count=attempt_count+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND action_id=$2
    AND lease_token=$3 AND lease_expires_at>clock_timestamp() AND dispatch_started_at IS NULL
    AND ($4::timestamptz IS NULL OR clock_timestamp()<$4)
    AND ($5::date IS NULL OR ($5 BETWEEN (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
      AND (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date+3 AND extract(isodow FROM $5::date)<>7))
    AND (payload_version=0 OR attempt_count=0 OR EXISTS (SELECT FROM reattempt_replays r
      WHERE r.tenant_id=actions.tenant_id AND r.ndr_id=actions.ndr_id AND r.action_id=actions.action_id
      AND r.attempt_no=actions.attempt_count AND r.expires_at>clock_timestamp()))`,
    [claim.tenant, claim.action, claim.lease, cutoff, dispatchDate],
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
  return true
}

export function recordOutcome(
  store: Store,
  claim: Claim,
  outcome: Exclude<Outcome, 'cancelled' | 'lease_expired'>,
  evidenceSource?: DeliveryEvidenceSource,
) {
  return withAction(store, claim, claim.action, async (client, item, row) => {
    if (!item.dispatch_started_at || item.state !== 'processing') return false
    if ((item.address_wire || item.delivery_wire || claim.deliveryKind) && typeof outcome === 'object') return false
    if (item.delivery_wire && item.kind !== claim.deliveryKind) return false
    if (item.payload_version === 1 && (outcome === 'confirmed' || typeof outcome === 'object')) return false
    return transition(client, store, claim, item, row, claim, outcome, evidenceSource)
  })
}

export async function recoverActions(store: Store, tenant: Tenant) {
  const result = await store.pool.query<{ action_id: string }>(
    `SELECT action_id FROM actions JOIN tenants USING (tenant_id)
    WHERE tenant_id=$1 AND scope=$2 AND payload_version=0 AND state='processing' AND lease_expires_at<=clock_timestamp()
      AND dispatch_started_at IS NOT NULL ORDER BY lease_expires_at LIMIT 50`,
    [tenant.tenant, tenant.scope],
  )
  for (const item of result.rows) await expireMarkedAction(store, tenant, item.action_id)
}

function expireMarkedAction(store: Store, tenant: Tenant, action: string, kind?: DeliveryAction) {
  return withAction(store, tenant, action, (client, item, row) => {
    if (item.state !== 'processing' || !item.dispatch_started_at || !item.lease_expires_at ||
      (kind !== undefined && (item.kind !== kind || (kind !== 'opt_out' && !item.delivery_wire))))
      return Promise.resolve(false)
    return transition(client, store, tenant, item, row, 'expired', 'lease_expired')
  })
}

export function recoverReattempt(store: Store, ref: Ref, action: string) {
  return withAction(store, ref, action, async (client, item, row) => {
    if ((ref.scope !== 'evaluator' && ref.scope !== 'demo') || item.payload_version !== 1 ||
      item.conversation_id !== ref.id || item.state !== 'processing')
      return false
    return transition(client, store, ref, item, row, 'expired', 'lease_expired')
  })
}

export type PreDispatchDeferral =
  | 'quota_deferred'
  | 'database_deferred'
  | 'configuration_deferred'
  | 'deadline_deferred'
  | 'dispatch_deferred'

const preDispatchEvents: Record<PreDispatchDeferral, string> = {
  quota_deferred: 'action_quota_deferred',
  database_deferred: 'action_database_deferred',
  configuration_deferred: 'action_configuration_deferred',
  deadline_deferred: 'action_deadline_deferred',
  dispatch_deferred: 'action_dispatch_deferred',
}

function deferralDelayMs(reason: PreDispatchDeferral, retryAfterSeconds?: number) {
  if (reason === 'configuration_deferred') return 60_000
  if (retryAfterSeconds === undefined || Number.isNaN(retryAfterSeconds)) return 1000
  if (retryAfterSeconds === Infinity) return 60_000
  if (retryAfterSeconds <= 0) return 1000
  return Math.max(1000, Math.ceil(Math.min(60, retryAfterSeconds) * 1000))
}

export function deferReattempt(
  store: Store,
  claim: Claim,
  reason: PreDispatchDeferral = 'dispatch_deferred',
  retryAfterSeconds?: number,
) {
  if (!Object.hasOwn(preDispatchEvents, reason)) throw Error('Invalid deferral reason')
  // Queue scheduling is a bounded recheck. Provider embargoes remain in the quota coordinator.
  const delay = deferralDelayMs(reason, retryAfterSeconds)
  return withAction(store, claim, claim.action, async (client, item) => {
    const result = await client.query(`UPDATE actions SET state='pending',lease_token=NULL,lease_expires_at=NULL,
      outcome_code=$4,next_retry_at=clock_timestamp()+$5 * interval '1 millisecond',updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND action_id=$2 AND lease_token=$3 AND state='processing' AND lease_expires_at>clock_timestamp()
        AND payload_version=1 AND dispatch_started_at IS NULL`, [claim.tenant, claim.action, claim.lease, reason, delay])
    if (result.rowCount) await event(client, { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
      preDispatchEvents[reason], 'system', item.proposal_version, item.action_id)
    return !!result.rowCount
  })
}

export function allowReattemptReplay(store: Store, ref: Ref, action: string, attempt: number, retentionMs: number) {
  const scopeAllowed = ref.scope === 'evaluator' ||
    (ref.scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === ref.tenant)
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 1 || attempt !== 1 || !scopeAllowed) return Promise.resolve(false)
  return withAction(store, ref, action, async (client, item, row) => {
    if (!row || !eligible(row) || row.actionVersion !== item.expected_version || row.proposal !== item.proposal_version ||
      row.state !== 'needs_review' || item.payload_version !== 1 || item.conversation_id !== ref.id || item.state !== 'uncertain' ||
      item.attempt_count !== attempt) return false
    const { date } = decodeReattempt(store.config.open('action', [ref.tenant, action, item.kind], item.payload_ciphertext))
    if (!deliveryWindow(store.businessClock?.() ?? row.databaseTime).some(day => day.eligible && day.date === date)) return false
    return queueVerifiedReplay(client, row, item, new Date(item.created_at.getTime() + Math.min(retentionMs, 86_400_000)))
  })
}

async function queueVerifiedReplay(client: PoolClient, row: Conversation, item: Action, cutoff: Date) {
  const proof = await client.query(`INSERT INTO reattempt_replays (tenant_id,ndr_id,action_id,attempt_no,expires_at)
    SELECT tenant_id,ndr_id,action_id,attempt_count,$3::timestamptz
    FROM actions WHERE tenant_id=$1 AND action_id=$2 AND $3::timestamptz>clock_timestamp()
    ON CONFLICT DO NOTHING`, [row.tenant, item.action_id, cutoff])
  if (!proof.rowCount) return false
  await client.query(`UPDATE actions SET state='pending',outcome_code='retry_safe',dispatch_started_at=NULL,
    next_retry_at=clock_timestamp(),updated_at=clock_timestamp() WHERE tenant_id=$1 AND action_id=$2`, [row.tenant, item.action_id])
  await client.query(`UPDATE conversations SET state='action_pending',version=version+1,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND conversation_id=$2`, [row.tenant, row.id])
  await event(client, row, 'action_replay_verified', 'system', item.proposal_version, item.action_id)
  return true
}

type ReattemptRow = Omit<Action, 'state'> & { state: 'pending' | 'processing' | 'uncertain' | 'blocked' | 'failed' | 'succeeded';
  outcome_code: string | null; result_message_seq: string | null }

async function currentReattempt(client: PoolClient, row: Conversation) {
  return (await client.query<ReattemptRow>(
    `SELECT action_id,kind,state,attempt_count,outcome_code,proposal_version,
      expected_version,idempotency_key,payload_ciphertext,result_message_seq
     FROM actions WHERE tenant_id=$1 AND conversation_id=$2 AND proposal_version=$3
       AND kind='reattempt' AND payload_version=1`, [row.tenant, row.id, row.proposal],
  )).rows[0]
}

export function loadReattempt(store: Store, ref: Ref) {
  if (ref.scope !== 'evaluator' && ref.scope !== 'demo') return Promise.resolve(null)
  return locked(store, ref, async (client, row) => {
    const item = await currentReattempt(client, row)
    if (!item) return null
    const payload = decodeReattempt(store.config.open('action', [row.tenant, item.action_id, item.kind], item.payload_ciphertext))
    return { id: item.action_id, state: item.state, attempt: item.attempt_count, outcome: item.outcome_code,
      version: item.proposal_version, mayDispatch: eligible(row) && row.actionVersion === item.expected_version && row.state === 'action_pending',
      target: { ...payload, idempotencyKey: item.idempotency_key } }
  })
}

export function reattemptResult(store: Store, ref: Ref, action: string) {
  if (ref.scope !== 'evaluator' && ref.scope !== 'demo') return Promise.resolve(null)
  return locked(store, ref, async (client, row) => {
    if (!row.authorized || row.suppressed || row.owner !== 'bot') return null
    const item = await currentReattempt(client, row)
    if (!item || item.action_id !== action) return null
    if (row.closed) {
      if (row.closeReason !== 'resolved' || item.state !== 'succeeded' || !item.result_message_seq) return null
      const result = await client.query<{ content_ciphertext: Buffer }>(
        `SELECT content_ciphertext FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=$3
          AND actor='assistant' AND content_ciphertext IS NOT NULL AND purge_after>clock_timestamp()`,
        [ref.tenant, ref.id, item.result_message_seq],
      )
      const message = result.rows[0]
      return message ? store.config.open('message', [ref.tenant, ref.id, item.result_message_seq, 'assistant'], message.content_ciphertext) : null
    }
    const copy = responseCopy(row.language)
    if (item.state === 'failed' && item.outcome_code === 'rejected') return row.actionVersion === item.expected_version
      ? copy.rejected : null
    if (item.state === 'failed' && item.outcome_code === 'cancelled') return item.attempt_count === 0
      ? copy.cancelled : copy.noReplay
    if (!row.actionVersion) return null
    if (item.state === 'blocked') return copy.review
    return copy.verifying
  })
}

export function recordReconciliationPending(store: Store, ref: Ref, action: string, attempt?: number) {
  return withAction(store, ref, action, async (client, item, row) => {
    if (!row || item.conversation_id !== ref.id || item.payload_version !== 1) return
    if (attempt !== undefined ? (item.state !== 'uncertain' || item.attempt_count !== attempt)
      : (item.state !== 'uncertain' && !(item.state === 'processing' && item.dispatch_started_at !== null))) return
    await event(client, row, 'action_reconciliation_pending', 'system', item.proposal_version, action)
  })
}

export function listReattemptRecovery(store: Store, scopes?: DeliveryWorkerScopes) {
  const includeEvaluator = scopes?.evaluator ?? true
  const allowDemo = scopes?.demo ?? !!store.demoCredential
  const demoBinding = allowDemo ? validDemoBinding(store.demoCredential) : null
  const demoTenant = demoBinding?.tenant ?? null
  const demoFingerprint = demoBinding ? store.config.digest('tenant', demoBinding.apiKey) : null
  if (!includeEvaluator && !demoTenant) return Promise.resolve([])
  const params: unknown[] = [includeEvaluator && demoTenant !== null ? 5 : 10]
  const branches: string[] = []
  const orderExpr = `greatest(a.updated_at,(SELECT max(e.created_at) FROM timeline_events e
      WHERE e.tenant_id=a.tenant_id AND e.ndr_id=a.ndr_id AND e.action_id=a.action_id
        AND e.event_type='action_reconciliation_pending'))`
  if (includeEvaluator) {
    branches.push(`(SELECT a.tenant_id AS tenant,a.conversation_id AS id,t.scope,a.action_id AS action,
      ${orderExpr} AS sort_at
    FROM actions a JOIN tenants t USING (tenant_id) JOIN conversations c USING (tenant_id,conversation_id)
    WHERE a.payload_version=1 AND t.scope='evaluator' AND t.disabled_at IS NULL AND c.revoked_at IS NULL
      AND c.credential_expires_at>clock_timestamp() AND a.dispatch_started_at IS NOT NULL
      AND (a.state='uncertain' OR (a.state='processing' AND a.lease_expires_at<=clock_timestamp()))
    ORDER BY sort_at,a.action_id LIMIT $1)`)
  }
  if (demoTenant !== null) {
    const tenantParam = params.push(demoTenant)
    const fpParam = params.push(demoFingerprint)
    branches.push(`(SELECT a.tenant_id AS tenant,a.conversation_id AS id,t.scope,a.action_id AS action,
      ${orderExpr} AS sort_at
    FROM actions a JOIN tenants t USING (tenant_id) JOIN conversations c USING (tenant_id,conversation_id)
    WHERE a.payload_version=1 AND t.scope='demo' AND t.tenant_id=$${tenantParam}
      AND t.credential_fingerprint=$${fpParam} AND t.disabled_at IS NULL AND c.revoked_at IS NULL
      AND a.dispatch_started_at IS NOT NULL
      AND (a.state='uncertain' OR (a.state='processing' AND a.lease_expires_at<=clock_timestamp()))
    ORDER BY sort_at,a.action_id LIMIT $1)`)
  }
  return inTransaction(store.pool, async client => (await client.query<Ref & { action: string }>(
    `SELECT tenant,id,scope,action FROM (${branches.join(' UNION ALL ')}) selected
      ORDER BY sort_at,action`,
    params,
  )).rows, store.budget)
}

// Only authoritative remote evidence may resolve an uncertain dispatch.
export function reconcile(store: Store, tenant: Tenant, action: string, evidence: 'confirmed' | 'rejected', attempt?: number) {
  return withAction(store, tenant, action, async (client, item, row) => {
    if (item.address_wire || item.delivery_wire) return false
    if (item.payload_version === 1 && item.attempt_count !== attempt) return false
    return transition(client, store, tenant, item, row, 'reconciliation', evidence)
  })
}

async function addressMatches(client: PoolClient, store: Store, row: Conversation, item: Action) {
  if (row.reasonCode !== 'ADDRESS_ISSUE' || row.ndrStatus?.toLowerCase() !== 'open' ||
    (await resolveConversationCredential(row, client, store.config, store.demoCredential)).kind !== 'resolved') return false
  const target = decodeAddress(store.config.open('action', [row.tenant, item.action_id, item.kind], item.payload_ciphertext))
  const identity = await addressIdentity(client, row, store)
  return identity?.awb === target.awb && identity.customer === target.identity
}

export async function addressIdentity(client: PoolClient, row: Conversation, store: Store) {
  const result = await client.query<{ awb: string; customer: string }>(
    `SELECT awb,encode(customer_ref,'hex') AS customer FROM ndr_events
       WHERE tenant_id=$1 AND ndr_id=$2 AND customer_ref IS NOT NULL`, [row.tenant, row.ndr])
  const target = result.rows[0]
  if (!target) return
  const customer = store.config.digest('shipment', row.tenant, row.ndr, row.id, target.awb, target.customer).toString('hex')
  return { awb: target.awb, customer }
}

export async function currentAddress(client: PoolClient, row: Conversation) {
  const result = await client.query<{ id: string; state: string; receipt: string | null; outcome: string; expected: string; payload: Buffer }>(
    `SELECT action_id AS id,state,address_receipt AS receipt,outcome_code AS outcome,expected_version AS expected,payload_ciphertext AS payload
     FROM actions WHERE tenant_id=$1 AND conversation_id=$2 AND proposal_version=$3 AND address_wire`,
    [row.tenant, row.id, row.proposal])
  return result.rows[0]
}

export function addressResult(store: Store, ref: Ref, action: string) {
  return locked(store, ref, async (client, row) => {
    const item = await currentAddress(client, row)
    if (!row.authorized || row.suppressed || row.owner !== 'bot' || item?.id !== action) return null
    const rejected = item.state === 'failed' && item.outcome === 'rejected' && row.state === 'collecting' &&
      row.actionVersion === null
    if (!rejected && item.expected !== row.actionVersion) return null
    const identity = await addressIdentity(client, row, store)
    const payload = store.config.open('action', [row.tenant, action, 'address_update'], item.payload)
    if (!identity || decodeAddress(payload).identity !== identity.customer) return null
    if (row.closeReason === 'resolved' && item.receipt && item.state === 'succeeded') {
      const message = await client.query<{ content_ciphertext: Buffer }>(
        `SELECT content_ciphertext FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=$3
         AND proposal_version=$4 AND actor='assistant' AND content_ciphertext IS NOT NULL AND purge_after>clock_timestamp()`,
        [ref.tenant, ref.id, item.receipt, row.proposal])
      return message.rows[0] ? store.config.open('message', [ref.tenant, ref.id, item.receipt, 'assistant'],
        message.rows[0].content_ciphertext) : null
    }
    if (row.closed) return null
    const copy = addressCopy(row.language)
    return rejected ? copy.rejected : copy.review
  })
}

export function recoverAddress(store: Store, ref: Ref, action: string) {
  return withAction(store, ref, action, async (client, item, row) => {
    if (!item.address_wire || item.conversation_id !== ref.id || !item.dispatch_started_at ||
      item.state !== 'processing' || !row || !item.lease_expires_at || item.lease_expires_at > row.databaseTime) return false
    return transition(client, store, ref, item, row, 'expired', 'lease_expired')
  })
}

export function deferUnmarkedWireAction(store: Store, claim: Claim, reason: PreDispatchDeferral = 'dispatch_deferred',
  retryAfterSeconds?: number) {
  if (!Object.hasOwn(preDispatchEvents, reason)) throw Error('Invalid deferral reason')
  const delay = deferralDelayMs(reason, retryAfterSeconds)
  return withAction(store, claim, claim.action, async (client, item) => {
    if (!(item.address_wire || (claim.deliveryKind && item.kind === claim.deliveryKind &&
      (item.delivery_wire || item.kind === 'opt_out'))) || item.dispatch_started_at) return
    // v0 guard_action requires retry_safe. The timeline records the actual pre-dispatch cause.
    const result = await client.query(`UPDATE actions SET state='pending',outcome_code='retry_safe',lease_token=NULL,
      lease_expires_at=NULL,next_retry_at=statement_timestamp()+$4 * interval '1 millisecond',updated_at=statement_timestamp()
      WHERE tenant_id=$1 AND action_id=$2 AND lease_token=$3 AND lease_expires_at>clock_timestamp()
        AND state='processing' AND attempt_count=0`, [claim.tenant, claim.action, claim.lease, delay])
    if (result.rowCount) await event(client, { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
      preDispatchEvents[reason], 'system', item.proposal_version, item.action_id)
  })
}


export const deferAddress = deferUnmarkedWireAction

export function blockUnmarkedAddress(store: Store, claim: Claim) {
  return withAction(store, claim, claim.action, (client, item) => {
    if (!item.address_wire || item.state !== 'processing' || item.dispatch_started_at)
      return Promise.resolve(false)
    return blockRow(client, claim, item, 'review')
  })
}

export function blockUnmarkedDelivery(store: Store, claim: Claim, reasonEvent?: 'action_already_suppressed') {
  return withAction(store, claim, claim.action, async (client, item) => {
    if (!((item.delivery_wire || item.kind === 'opt_out') &&
      item.kind === claim.deliveryKind && item.state === 'processing' && !item.dispatch_started_at))
      return false
    const blocked = await blockRow(client, claim, item, 'review')
    if (blocked && reasonEvent) {
      await event(client, { tenant: claim.tenant, ndr: item.ndr_id, id: item.conversation_id },
        reasonEvent, 'system', item.proposal_version, item.action_id)
    }
    return blocked
  })
}

async function deliveryTarget(client: PoolClient, store: Store, tenant: Tenant, item: Action,
  row: Conversation | null, stage: 'action_pending' | 'receipt' = 'action_pending') {
  const scopeAllowed = tenant.scope === 'evaluator' ||
    (tenant.scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === tenant.tenant)
  if ((item.kind !== 'opt_out' && !scopeAllowed) ||
    (item.kind !== 'prepaid' && item.kind !== 'rto' && item.kind !== 'opt_out')) return null
  const shipment = (await client.query<{ awb: string }>(
    `SELECT n.awb FROM ndr_events n WHERE n.tenant_id=$1 AND n.ndr_id=$2 AND
      ($3<>'opt_out' OR EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=n.tenant_id
        AND s.suppression_id=$4 AND s.policy_scope='delivery-chat' AND
        (s.target_ndr_id=n.ndr_id OR (s.target_type='customer' AND s.target_ref=n.customer_ref)))) FOR UPDATE OF n`,
    [tenant.tenant, item.ndr_id, item.kind, item.suppression_id],
  )).rows[0]
  if (!shipment || !isValidShipmentAwb(shipment.awb)) return null
  if (item.kind === 'opt_out') {
    if (!item.shipment_ref?.equals(store.config.digest('shipment', tenant.tenant, shipment.awb))) return null
  } else {
    if (!item.delivery_wire || !row || row.ndr !== item.ndr_id || !eligible(row) || row.state !== 'action_pending' ||
      row.actionVersion !== item.expected_version || row.proposal !== item.proposal_version) return null
    const allowed = await client.query<{ allowed: boolean }>(
      `SELECT delivery_action_authorized($1,$2,$3,$4,$5,$6,$7) AS allowed`,
      [row.tenant, row.ndr, row.id, item.proposal_version, item.expected_version, item.kind, stage])
    if (!allowed.rows[0]?.allowed) return null
  }
  try {
    const payload = store.config.open('action', [tenant.tenant, item.action_id, item.kind], item.payload_ciphertext)
    const wire = decodeDeliveryAction(item.kind, payload)
    return wire.awb === shipment.awb ? { ...wire, idempotencyKey: item.idempotency_key } : null
  } catch {
    return null
  }
}

function unusableCredential(error: unknown) {
  return error instanceof Error && ['Protected record unavailable', 'Credential unavailable'].includes(error.message)
}

async function optOutCredential(client: PoolClient, store: Store, claim: Claim) {
  const batchSize = 8
  const result = await client.query<{ id: string }>(
    `SELECT conversation_id AS id FROM conversations
      WHERE tenant_id=$1 AND scope='evaluator' AND revoked_at IS NULL AND NOT opt_out_grant_invalid
        AND credential_expires_at>clock_timestamp() AND credential_ciphertext IS NOT NULL
      ORDER BY credential_expires_at DESC,conversation_id LIMIT $2`, [claim.tenant, batchSize + 1])
  for (const { id } of result.rows.slice(0, batchSize)) {
    try {
      const key = await recoverCredential({ tenant: claim.tenant, scope: 'evaluator', id }, client, store.config)
      if (isValidApiKey(key)) return { key, more: false }
      if (key === null) continue
    } catch (error) {
      if (!unusableCredential(error)) throw error
    }
    // Keep the unusable grant out of later batches without changing session or shipment identity.
    await client.query(`UPDATE conversations SET opt_out_grant_invalid=true
      WHERE tenant_id=$1 AND conversation_id=$2`, [claim.tenant, id])
  }
  return { key: null, more: result.rows.length > batchSize }
}

export function prepareDeliveryDispatch(store: Store, claim: Claim, mark?: { key: string; awb: string }) {
  return withAction(store, claim, claim.action, async (client, item, row) => {
    const isDemo = claim.scope === 'demo'
    if (!store.budget || !claim.deliveryKind || claim.deliveryKind !== item.kind || item.state !== 'processing' ||
      item.dispatch_started_at || item.attempt_count || !item.lease_expires_at ||
      (isDemo ? claim.credentialConversationId !== null : !claim.credentialConversationId) ||
      (!isDemo && item.kind !== 'opt_out' && claim.credentialConversationId !== row?.id) ||
      (isDemo && item.kind !== 'opt_out' && !row)) return null
    const lease = await client.query(`SELECT FROM actions WHERE tenant_id=$1 AND action_id=$2 AND lease_token=$3
      AND lease_expires_at>clock_timestamp()`, [claim.tenant, claim.action, claim.lease])
    if (!lease.rowCount) return null
    if (row && !brandAllows(row.brand, item.kind)) return block(client, claim, item, 'review')
    let key: string | null
    if (item.kind === 'opt_out') {
      if (isDemo) {
        const resolved = await resolveDemoCredential(claim, client, store.config, store.demoCredential)
        if (resolved.kind === 'missing') return null
        if (resolved.kind === 'invalid') return block(client, claim, item, 'authorization_required')
        key = resolved.key
      } else {
        const credential = await optOutCredential(client, store, claim)
        if (!credential.key && credential.more) return null
        key = credential.key
      }
    } else {
      if (store.authorizePreDispatch && !await store.authorizePreDispatch(client)) {
        return block(client, claim, item, 'authorization_required')
      }
      if (isDemo) {
        const resolved = await resolveConversationCredential(row!, client, store.config, store.demoCredential)
        if (resolved.kind !== 'resolved') return block(client, claim, item, 'authorization_required')
        key = resolved.key
      } else {
        try {
          key = await recoverCredential({ ...claim, id: claim.credentialConversationId! }, client, store.config)
        } catch (error) {
          if (!unusableCredential(error)) throw error
          return block(client, claim, item, 'review')
        }
      }
    }
    if (!isValidApiKey(key) || (mark && mark.key !== key)) return block(client, claim, item, 'authorization_required')
    const wire = await deliveryTarget(client, store, claim, item, row)
    if (!wire || (mark && wire.awb !== mark.awb)) return block(client, claim, item, 'review')
    if (mark) {
      const clock = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now
      const remaining = Math.min(remainingMs(store.budget), store.budget.deadlineMs - Date.now()) -
        deliveryFinalizationMs - deliveryDispatchMarginMs
      if (remaining < 1 || !await markDispatch(client, claim, item, new Date(clock.getTime() + remaining), null)) return null
    }
    return { key, wire }
  })
}

type DeliveryRow = { id: string; kind: ConfirmedDeliveryAction; state: string; outcome: string | null; receipt: string | null }

export async function currentDeliveryAction(client: PoolClient, row: Conversation) {
  return (await client.query<DeliveryRow>(`SELECT action_id AS id,kind,state,outcome_code AS outcome,delivery_receipt AS receipt
    FROM actions WHERE tenant_id=$1 AND conversation_id=$2 AND proposal_version=$3 AND delivery_wire`,
  [row.tenant, row.id, row.proposal])).rows[0]
}

export function deliveryActionResult(store: Store, ref: Ref, action: string) {
  return locked(store, ref, async (client, row) => {
    const item = await currentDeliveryAction(client, row)
    if (!row.authorized || row.suppressed || row.owner !== 'bot' || item?.id !== action) return null
    if (row.closed) {
      const expectedClose = item.kind === 'rto' ? 'rto' : item.kind === 'prepaid' ? 'payment_pending' : 'resolved'
      if (!item.receipt || item.state !== 'succeeded' || row.closeReason !== expectedClose) return null
      const result = await client.query<{ content_ciphertext: Buffer }>(
        `SELECT content_ciphertext FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=$3
         AND proposal_version=$4 AND actor='assistant' AND content_ciphertext IS NOT NULL AND purge_after>clock_timestamp()`,
        [ref.tenant, ref.id, item.receipt, row.proposal])
      return result.rows[0] ? store.config.open('message', [ref.tenant, ref.id, item.receipt, 'assistant'],
        result.rows[0].content_ciphertext) : null
    }
    const copy = deliveryCopy(row.language)
    if (item.outcome === 'rejected') return copy.rejected
    if (item.outcome === 'cancelled') return null
    return row.state === 'action_pending' && (item.state === 'pending' || item.state === 'processing')
      ? copy.processing : copy.review
  })
}

export function recoverDeliveryAction(store: Store, tenant: Tenant, kind: DeliveryAction, action: string) {
  return expireMarkedAction(store, tenant, action, kind)
}

export type DeliveryWorkerScopes = { evaluator?: boolean; demo?: boolean }

type ExpiredDeliveryTarget = Tenant & { action: string; kind: DeliveryAction }
export function expiredDeliveryTargets(
  store: Store,
  scopes?: DeliveryWorkerScopes,
): Promise<ExpiredDeliveryTarget[]> {
  const includeEvaluator = scopes?.evaluator ?? true
  const demoTenant = (scopes?.demo ?? !!store.demoCredential)
    ? (validDemoBinding(store.demoCredential)?.tenant ?? null)
    : null
  if (!includeEvaluator && !demoTenant) return Promise.resolve([])
  const params: unknown[] = [includeEvaluator && demoTenant !== null ? 2 : 4]
  const branches: string[] = []
  if (includeEvaluator) {
    branches.push(`(SELECT a.tenant_id AS tenant,t.scope,a.action_id AS action,a.kind,a.lease_expires_at AS sort_at
      FROM actions a JOIN tenants t USING (tenant_id)
      WHERE t.scope='evaluator' AND t.disabled_at IS NULL AND a.state='processing'
        AND a.dispatch_started_at IS NOT NULL AND a.lease_expires_at<=clock_timestamp()
        AND (a.delivery_wire OR a.kind='opt_out')
      ORDER BY a.lease_expires_at,a.action_id LIMIT $1)`)
  }
  if (demoTenant !== null) {
    const tenantParam = params.push(demoTenant)
    branches.push(`(SELECT a.tenant_id AS tenant,t.scope,a.action_id AS action,a.kind,a.lease_expires_at AS sort_at
      FROM actions a JOIN tenants t USING (tenant_id)
      WHERE t.scope='demo' AND t.tenant_id=$${tenantParam} AND t.disabled_at IS NULL AND a.state='processing'
        AND a.dispatch_started_at IS NOT NULL AND a.lease_expires_at<=clock_timestamp()
        AND (a.delivery_wire OR a.kind='opt_out')
      ORDER BY a.lease_expires_at,a.action_id LIMIT $1)`)
  }
  return inTransaction(store.pool, async client => (await client.query<ExpiredDeliveryTarget>(
    `SELECT tenant,scope,action,kind FROM (${branches.join(' UNION ALL ')}) selected
      ORDER BY sort_at,action`,
    params)).rows, store.budget)
}

export type OptOutTarget = Tenant & { action: string }

export function optOutTargets(
  store: Store,
  ref?: Ref & { ndr: string },
  scopes?: DeliveryWorkerScopes,
): Promise<OptOutTarget[]> {
  const includeEvaluator = ref ? ref.scope === 'evaluator' : (scopes?.evaluator ?? true)
  const allowDemo = ref ? ref.scope === 'demo' : (scopes?.demo ?? !!store.demoCredential)
  const demoBinding = allowDemo ? validDemoBinding(store.demoCredential) : null
  const demoMatchesRef = !ref || (ref.scope === 'demo' && demoBinding?.tenant === ref.tenant)
  const demoTenant = demoBinding && demoMatchesRef ? demoBinding.tenant : null
  const demoFingerprint = demoTenant && demoBinding ? store.config.digest('tenant', demoBinding.apiKey) : null
  if (!includeEvaluator && !demoTenant) return Promise.resolve([])
  if (ref) {
    return inTransaction(store.pool, async client => (await client.query<OptOutTarget>(
      `SELECT a.tenant_id AS tenant,t.scope,a.action_id AS action FROM actions a JOIN tenants t USING (tenant_id)
       WHERE kind='opt_out' AND t.disabled_at IS NULL
         AND (($5::boolean AND t.scope='evaluator')
           OR ($6::text IS NOT NULL AND t.scope='demo' AND t.tenant_id=$6 AND t.credential_fingerprint=$7))
         AND a.tenant_id=$1 AND t.scope=$3 AND EXISTS (
           SELECT FROM ndr_events requested JOIN ndr_events queued USING (tenant_id,awb)
            WHERE requested.tenant_id=$1 AND requested.ndr_id=$2 AND queued.ndr_id=a.ndr_id)
         AND ((state='pending' AND attempt_count=0 AND next_retry_at<=clock_timestamp()) OR
              (state='processing' AND lease_expires_at<=clock_timestamp() AND
                dispatch_started_at IS NULL AND attempt_count=0) OR
              (state='blocked' AND block_reason='authorization_required' AND attempt_count=0 AND (
                t.scope='demo' OR EXISTS (
                 SELECT FROM conversations c WHERE c.tenant_id=a.tenant_id AND c.scope=t.scope
                   AND c.revoked_at IS NULL AND c.credential_ciphertext IS NOT NULL AND NOT c.opt_out_grant_invalid
                   AND c.credential_expires_at>clock_timestamp()))))
       ORDER BY a.updated_at,a.action_id LIMIT $4`,
      [ref.tenant, ref.ndr, ref.scope, 1, includeEvaluator, demoTenant, demoFingerprint])).rows, store.budget)
  }
  const params: unknown[] = [includeEvaluator && demoTenant !== null ? 2 : 4]
  const branches: string[] = []
  if (includeEvaluator) {
    branches.push(`(SELECT a.tenant_id AS tenant,t.scope,a.action_id AS action,a.updated_at AS sort_at
      FROM actions a JOIN tenants t USING (tenant_id)
      WHERE a.kind='opt_out' AND t.scope='evaluator' AND t.disabled_at IS NULL
        AND ((a.state='pending' AND a.attempt_count=0 AND a.next_retry_at<=clock_timestamp()) OR
             (a.state='processing' AND a.lease_expires_at<=clock_timestamp() AND
               a.dispatch_started_at IS NULL AND a.attempt_count=0) OR
             (a.state='blocked' AND a.block_reason='authorization_required' AND a.attempt_count=0 AND EXISTS (
               SELECT FROM conversations c WHERE c.tenant_id=a.tenant_id AND c.scope=t.scope
                 AND c.revoked_at IS NULL AND c.credential_ciphertext IS NOT NULL AND NOT c.opt_out_grant_invalid
                 AND c.credential_expires_at>clock_timestamp())))
      ORDER BY a.updated_at,a.action_id LIMIT $1)`)
  }
  if (demoTenant !== null) {
    const tenantParam = params.push(demoTenant)
    const fpParam = params.push(demoFingerprint)
    branches.push(`(SELECT a.tenant_id AS tenant,t.scope,a.action_id AS action,a.updated_at AS sort_at
      FROM actions a JOIN tenants t USING (tenant_id)
      WHERE a.kind='opt_out' AND t.scope='demo' AND t.tenant_id=$${tenantParam}
        AND t.credential_fingerprint=$${fpParam} AND t.disabled_at IS NULL
        AND ((a.state='pending' AND a.attempt_count=0 AND a.next_retry_at<=clock_timestamp()) OR
             (a.state='processing' AND a.lease_expires_at<=clock_timestamp() AND
               a.dispatch_started_at IS NULL AND a.attempt_count=0) OR
             (a.state='blocked' AND a.block_reason='authorization_required' AND a.attempt_count=0))
      ORDER BY a.updated_at,a.action_id LIMIT $1)`)
  }
  return inTransaction(store.pool, async client => (await client.query<OptOutTarget>(
    `SELECT tenant,scope,action FROM (${branches.join(' UNION ALL ')}) selected
      ORDER BY sort_at,action`,
    params)).rows, store.budget)
}

// Called with the tenant, operator and conversation locked again after a single GET.
// An unmarked action cannot be attributed to anything in a shipment snapshot.
export async function applyOperatorReadback(client: PoolClient, store: Store, row: Conversation,
  awb: string, read: ReliableReadResult, snapshot: string) {
  const { rows } = await client.query<Omit<Action, 'state'> & { state: 'pending' | 'blocked' | 'uncertain' }>(
    `SELECT * FROM actions WHERE tenant_id=$1 AND ndr_id=$2
      AND (conversation_id=$3 OR (kind='opt_out' AND conversation_id IS NULL))
      AND state IN ('uncertain','blocked','pending') ORDER BY action_id FOR UPDATE`, [row.tenant, row.ndr, row.id])
  if (rows.map(a => [a.action_id, a.state, a.attempt_count].join(':')).join(',') !== snapshot) return null
  const results = []
  for (const item of rows) {
    let reason = read.kind === 'ok' ? 'insufficient_evidence' : 'read_unavailable'
    let outcome: 'confirmed' | 'rejected' | undefined
    if (item.state !== 'uncertain' || !item.dispatch_started_at) reason = 'undispatched'
    else if (read.kind === 'ok' && item.conversation_id === row.id) {
      const payload = store.config.open('action', [row.tenant, item.action_id, item.kind], item.payload_ciphertext)
      const idempotencyKey = item.idempotency_key
      if (item.kind === 'reattempt' && item.payload_version === 1) {
        const target = { ...decodeReattempt(payload), idempotencyKey }
        const evidence = target.awb === awb && classifyShipment(read.body, target, sandboxEvidence)
        if (evidence && (evidence.kind === 'confirmed' || evidence.kind === 'rejected')) outcome = evidence.kind
      } else if (item.kind === 'address_update' && item.address_wire) {
        const target = { ...decodeAddress(payload), idempotencyKey }
        if (target.awb === awb && describeAddressShipment(read.body, target).keyed_update_matches) outcome = 'confirmed'
      } else {
        // Prepaid, RTO and STOP require the original acknowledgement and baseline.
        reason = 'receipt_required'
      }
    }
    if (outcome && await transition(client, store, row, { ...item, state: 'uncertain' }, row,
      'reconciliation', outcome, 'keyed_readback')) reason = outcome
    else await event(client, row, 'action_reconciliation_pending', 'human', item.proposal_version, item.action_id)
    results.push({ action_id: item.action_id, reason })
  }
  return results
}
