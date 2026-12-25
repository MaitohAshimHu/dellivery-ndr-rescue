import { checkBudget, remainingMs } from './db.ts'
import type { DatabaseBudget } from './db.ts'
import { allowReattemptReplay, authorizeDispatch, authorizeImmediateReattemptRetry, blockReattempt, claimAction, deferReattempt,
  listReattemptRecovery, loadReattempt, reconcile, recordOutcome, recordReconciliationPending, recoverReattempt } from './persistence/actions.ts'
import type { PreDispatchDeferral } from './persistence/actions.ts'
import { evaluatorTenant, recoverCredential } from './persistence/conversations.ts'
import { resolveConversationCredential } from './persistence/credentials.ts'
import { inTransaction } from './persistence/records.ts'
import type { Ref, Store } from './persistence/records.ts'
import { databaseFailure } from './tms/postgres-rate-limiter.ts'
import { decodeReattempt } from './tms/reattempt.ts'
import type { ReattemptClient } from './tms/reattempt.ts'
import { sleepUntilReady } from './tms/reliability.ts'
import type { MutationResult } from './tms/reliability.ts'
import { isValidApiKey } from './tms/request-values.ts'

type Action = NonNullable<Awaited<ReturnType<typeof loadReattempt>>>
const finalizationReserveMs = 2200
const verificationReserveMs = 4300

function reserve(budget: DatabaseBudget, ms: number): DatabaseBudget {
  return { signal: budget.signal, deadlineMs: Date.now() + remainingMs(budget) - ms,
    remainingMs: () => remainingMs(budget) - ms }
}

async function credential(store: Store, ref: Ref) {
  const result = await inTransaction(store.pool,
    client => resolveConversationCredential(ref, client, store.config, store.demoCredential), store.budget)
  if (result.kind === 'resolved') return result.key
  if (result.kind === 'missing') return null
  throw Error('Credential unavailable')
}

function isDeadlineError(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'Database deadline exceeded')
}

function isAuthorizationError(error: unknown) {
  return error instanceof Error && error.message === 'Credential unavailable'
}

export function classifyPreDispatchFailure(outcome: MutationResult, budget: DatabaseBudget): PreDispatchDeferral {
  switch (outcome.kind) {
    case 'rate_limit': return 'quota_deferred'
    case 'database_unavailable':
    case 'quota_coordination_unavailable': return 'database_deferred'
    case 'missing_configuration':
    case 'invalid_configuration':
    case 'migration_required':
    case 'invalid_input': return 'configuration_deferred'
    case 'timeout':
    case 'cancelled': return 'deadline_deferred'
    case 'not_dispatched':
      return budget.signal.aborted || remainingMs(budget) < 1 ? 'deadline_deferred' : 'dispatch_deferred'
    default: return 'dispatch_deferred'
  }
}

async function markRecoveryAttempted(store: Store, ref: Ref, action: string, attempt?: number) {
  if (store.budget && (store.budget.signal.aborted || remainingMs(store.budget) < 1)) return
  try {
    await recordReconciliationPending(store, ref, action, attempt)
  } catch {
    // Recovery rotation is best-effort and must not abort the maintenance pass.
  }
}

async function verify(store: Store, ref: Ref, action: Action, client: ReattemptClient, allowReplay: boolean,
  receipt?: { attempt: number; baseline: number }) {
  if (!store.budget || remainingMs(store.budget) <= finalizationReserveMs) return 'uncertain'
  const readBudget = reserve(store.budget, finalizationReserveMs)
  const scoped = { ...store, budget: readBudget }
  const key = await credential(scoped, ref)
  if (!key) {
    await recordReconciliationPending(store, ref, action.id, action.attempt)
    return 'uncertain'
  }
  const baseline = receipt?.attempt === action.attempt ? receipt.baseline : undefined
  const read = () => client.read(key, action.target, readBudget, async () => await credential(scoped, ref) === key, baseline)
  let evidence = await read()
  // Allow a short visibility delay only after a validated synchronous receipt.
  if (baseline === 0 && evidence.kind === 'unknown' && remainingMs(readBudget) > 800 &&
    await sleepUntilReady(400, readBudget.signal)) evidence = await read()
  if (evidence.kind === 'confirmed' || evidence.kind === 'rejected') {
    const settled = await reconcile(store, ref, action.id, evidence.kind, action.attempt)
    if (settled) return 'settled'
  } else if (evidence.kind === 'retry_not_applied' && allowReplay) {
    if (await allowReattemptReplay(store, ref, action.id, action.attempt, evidence.retentionMs)) return 'requeued'
  }
  await recordReconciliationPending(store, ref, action.id, action.attempt)
  return 'uncertain'
}

async function dispatch(store: Store, ref: Ref, action: Action, client: ReattemptClient, budget: DatabaseBudget) {
  const mutationBudget = reserve(budget, finalizationReserveMs + verificationReserveMs)
  if (!client.dispatchEnabled || !action.mayDispatch || remainingMs(mutationBudget) < 1) return false
  const scoped = { ...store, budget: mutationBudget }
  const claim = await claimAction(scoped, ref, { id: ref.id, action: action.id })
  if (!claim) return false

  let markedAttempt: number | undefined
  const release = async (reason: PreDispatchDeferral, retryAfterSeconds?: number) => {
    try {
      await deferReattempt(store, claim, reason, reason === 'quota_deferred' ? retryAfterSeconds : undefined)
    } catch {
      // Lease cleanup failure must not turn an undispatched action into an attempted dispatch.
    }
  }
  const blockUnauthorized = async () => {
    try {
      await blockReattempt(store, claim, 'authorization_required')
    } catch {
      // Keep the action fail-closed if the database is unavailable during cleanup.
    }
  }

  let key: string | null
  let sessionAllowed = true
  try {
    const check = await inTransaction(store.pool, async client => {
      const resolved = await resolveConversationCredential(ref, client, store.config, store.demoCredential)
      if (resolved.kind !== 'resolved') return { resolved, sessionAllowed: true }
      const allowed = store.authorizePreDispatch ? await store.authorizePreDispatch(client) : true
      return { resolved, sessionAllowed: allowed }
    }, scoped.budget)
    sessionAllowed = check.sessionAllowed
    key = check.resolved.kind === 'resolved' ? check.resolved.key : null
    if (check.resolved.kind === 'invalid') throw Error('Credential unavailable')
  } catch (error) {
    if (isAuthorizationError(error)) await blockUnauthorized()
    else if (isDeadlineError(error)) await release('deadline_deferred')
    else if (databaseFailure(error) === 'migration_required') await release('configuration_deferred')
    else await release('database_deferred')
    return false
  }
  if (!sessionAllowed || !key || !isValidApiKey(key)) {
    await blockUnauthorized()
    return false
  }

  let outcome: MutationResult
  let baseline: number | undefined
  let immediatelyRetried = false
  try {
    const before = await client.readBaseline?.(key, action.target, mutationBudget)
    if (before && !('count' in before)) {
      await release(classifyPreDispatchFailure(before, mutationBudget), before.retryAfterSeconds)
      return false
    }
    baseline = before?.count
    outcome = await client.write(key, async () => {
      checkBudget(mutationBudget)
      const authorized = await authorizeDispatch(scoped, claim)
      if (!authorized || authorized.kind !== 'reattempt') return null
      markedAttempt = authorized.attempt
      const payload = decodeReattempt(authorized.body)
      return { awb: payload.awb, idempotencyKey: authorized.idempotencyKey, body: payload.body }
    }, mutationBudget)

    if (markedAttempt === 1 && client.canRetryImmediately?.(outcome) && !mutationBudget.signal.aborted &&
        remainingMs(mutationBudget) > 2000) {
      // Give action-specific evidence a chance to settle the first attempt before
      // resending, while leaving time for a new quota reservation and authorization.
      const probeBudget = reserve(mutationBudget, Math.max(1500, remainingMs(mutationBudget) - 1500))
      const found = await client.read(key, action.target, probeBudget,
        async () => await credential({ ...store, budget: probeBudget }, ref) === key)
      if (found.kind === 'confirmed' || found.kind === 'rejected') {
        await recordOutcome(store, claim, 'unconfirmed')
        await reconcile(store, ref, action.id, found.kind, 1)
        return {}
      }
      outcome = await client.write(key, async () => {
        const authorized = await authorizeImmediateReattemptRetry(scoped, claim, key)
        if (!authorized) return null
        immediatelyRetried = true
        markedAttempt = authorized.attempt
        const payload = decodeReattempt(authorized.body)
        return { awb: payload.awb, idempotencyKey: authorized.idempotencyKey, body: payload.body }
      }, mutationBudget)
    }
  } catch (error) {
    if (markedAttempt !== undefined) {
      await recordOutcome(store, claim, 'unconfirmed')
      return {}
    }
    if (isAuthorizationError(error)) await blockUnauthorized()
    else if (isDeadlineError(error)) await release('deadline_deferred')
    else if (databaseFailure(error) === 'migration_required') await release('configuration_deferred')
    else if (error instanceof Error && 'code' in error) await release('database_deferred')
    else await release('dispatch_deferred')
    return false
  }

  if (markedAttempt !== undefined) {
    const rejected = !immediatelyRetried && outcome.kind === 'http_failure' &&
      !outcome.redirected && client.isDefiniteRejection(outcome.status)
    const confirmedReceipt = client.confirmsWrite?.(outcome, action.target)
    await recordOutcome(store, claim, rejected ? 'rejected' : 'unconfirmed')
    return { receipt: confirmedReceipt && baseline !== undefined ? { attempt: markedAttempt, baseline } : undefined }
  }

  const reason = classifyPreDispatchFailure(outcome, mutationBudget)
  await release(reason, outcome.kind === 'rate_limit' ? outcome.retryAfterSeconds : undefined)
  return false
}

export async function advanceReattempt(store: Store, ref: Ref, actionId: string, client: ReattemptClient, budget: DatabaseBudget) {
  const scoped = { ...store, budget, signal: budget.signal }
  await recoverReattempt(scoped, ref, actionId)
  for (let cycle = 0; cycle < 2; cycle++) {
    let receipt: { attempt: number; baseline: number } | undefined
    let action = await loadReattempt(scoped, ref)
    if (!action || action.id !== actionId) return
    if (action.state === 'pending' || action.state === 'processing') {
      const sent = await dispatch(scoped, ref, action, client, budget)
      if (!sent) return
      receipt = sent.receipt
      action = await loadReattempt(scoped, ref)
    }
    if (!action || action.id !== actionId || action.state !== 'uncertain') return
    if (await verify(scoped, ref, action, client, client.dispatchEnabled, receipt) !== 'requeued') return
  }
}

// A bounded manual maintenance pass. It cannot claim, requeue or POST an action.
export async function recoverAbandonedReattempts(store: Store, client: ReattemptClient, budget: DatabaseBudget) {
  const scoped = { ...store, budget, signal: budget.signal }
  const summary = { inspected: 0, settled: 0, uncertain: 0, unavailable: 0 }
  for (const { action: id, ...ref } of await listReattemptRecovery(scoped)) {
    if (budget.signal.aborted || remainingMs(budget) <= finalizationReserveMs) break
    summary.inspected++
    let attempt: number | undefined
    try {
      await recoverReattempt(scoped, ref, id)
      const action = await loadReattempt(scoped, ref)
      attempt = action?.id === id ? action.attempt : undefined
      if (action?.id === id && action.state === 'uncertain' && await verify(scoped, ref, action, client, false) === 'settled') {
        summary.settled++
      } else {
        summary.uncertain++
        if (attempt === undefined) await markRecoveryAttempted(scoped, ref, id)
      }
    } catch {
      summary.unavailable++
      await markRecoveryAttempted(scoped, ref, id, attempt)
    }
  }
  return summary
}

export async function inspectLatestUncertainReattempt(store: Store, client: ReattemptClient, key: string, budget: DatabaseBudget) {
  if (!isValidApiKey(key)) return { status: 'invalid_credential' }
  const tenant = evaluatorTenant(store.config, key)
  const scoped = { ...store, budget }
  const latest = await inTransaction(store.pool, async db => {
    await db.query('SET TRANSACTION READ ONLY')
    const result = await db.query<{ id: string; action_id: string; payload_ciphertext: Buffer; idempotency_key: string;
      attempt_count: number }>(`SELECT a.conversation_id AS id, a.action_id, a.payload_ciphertext, a.idempotency_key, a.attempt_count
      FROM actions a JOIN conversations c USING (tenant_id, conversation_id)
      WHERE a.tenant_id=$1 AND c.scope='evaluator' AND a.kind='reattempt' AND a.payload_version=1
        AND a.state='uncertain' AND a.dispatch_started_at IS NOT NULL AND c.revoked_at IS NULL
        AND c.credential_expires_at>clock_timestamp()
      ORDER BY a.dispatch_started_at DESC, a.action_id DESC LIMIT 1`, [tenant])
    const row = result.rows[0]
    if (!row) return null
    const ref: Ref = { tenant, scope: 'evaluator', id: row.id }
    if (await recoverCredential(ref, db, store.config) !== key) return null
    const target = decodeReattempt(store.config.open('action', [tenant, row.action_id, 'reattempt'], row.payload_ciphertext))
    return { ref, target: { ...target, idempotencyKey: row.idempotency_key }, attempt: row.attempt_count }
  }, budget)
  if (!latest) return { status: 'no_authorized_uncertain_action' }
  const evidence = await client.read(key, latest.target, budget, async () => await credential(scoped, latest.ref) === key)
  return { status: 'inspected', attempt_count: latest.attempt, evidence: evidence.kind }
}
