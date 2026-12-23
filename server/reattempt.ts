import { checkBudget, remainingMs } from './db.ts'
import type { DatabaseBudget } from './db.ts'
import { allowReattemptReplay, authorizeDispatch, blockReattempt, claimAction, deferReattempt, listReattemptRecovery, loadReattempt,
  reconcile, recordOutcome, recordReconciliationPending, recoverReattempt } from './persistence/actions.ts'
import type { PreDispatchDeferral } from './persistence/actions.ts'
import { recoverCredential } from './persistence/conversations.ts'
import { inTransaction } from './persistence/records.ts'
import type { Ref, Store } from './persistence/records.ts'
import { databaseFailure } from './tms/postgres-rate-limiter.ts'
import { decodeReattempt } from './tms/reattempt.ts'
import type { ReattemptClient } from './tms/reattempt.ts'
import type { MutationResult } from './tms/reliability.ts'
import { isValidApiKey } from './tms/request-values.ts'

type Action = NonNullable<Awaited<ReturnType<typeof loadReattempt>>>
const finalizationReserveMs = 2200
const verificationReserveMs = 4300

function reserve(budget: DatabaseBudget, ms: number): DatabaseBudget {
  return { signal: budget.signal, deadlineMs: Date.now() + remainingMs(budget) - ms,
    remainingMs: () => remainingMs(budget) - ms }
}

function credential(store: Store, ref: Ref) {
  return inTransaction(store.pool, client => recoverCredential(ref, client, store.config), store.budget)
}

function isDeadlineError(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'Database deadline exceeded')
}

function isAuthorizationError(error: unknown) {
  return error instanceof Error && error.message === 'Credential unavailable'
}

function classifyPreDispatchFailure(outcome: MutationResult, budget: DatabaseBudget): PreDispatchDeferral {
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

async function verify(store: Store, ref: Ref, action: Action, client: ReattemptClient, allowReplay: boolean) {
  if (!store.budget || remainingMs(store.budget) <= finalizationReserveMs) return 'uncertain'
  const readBudget = reserve(store.budget, finalizationReserveMs)
  const scoped = { ...store, budget: readBudget }
  const key = await credential(scoped, ref)
  if (!key) {
    await recordReconciliationPending(store, ref, action.id, action.attempt)
    return 'uncertain'
  }
  const evidence = await client.read(key, action.target, readBudget, async () => await credential(scoped, ref) === key)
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

  let marked = false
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
  try {
    key = await credential(scoped, ref)
  } catch (error) {
    if (isAuthorizationError(error)) await blockUnauthorized()
    else if (isDeadlineError(error)) await release('deadline_deferred')
    else if (databaseFailure(error) === 'migration_required') await release('configuration_deferred')
    else await release('database_deferred')
    return false
  }
  if (!key || !isValidApiKey(key)) {
    await blockUnauthorized()
    return false
  }

  let outcome: MutationResult
  try {
    outcome = await client.write(key, async () => {
      checkBudget(mutationBudget)
      const authorized = await authorizeDispatch(scoped, claim)
      if (!authorized || authorized.kind !== 'reattempt') return null
      marked = true
      const payload = decodeReattempt(authorized.body)
      return { awb: payload.awb, idempotencyKey: authorized.idempotencyKey, body: payload.body }
    }, mutationBudget)
  } catch (error) {
    if (marked) {
      await recordOutcome(store, claim, 'unconfirmed')
      return true
    }
    if (isAuthorizationError(error)) await blockUnauthorized()
    else if (isDeadlineError(error)) await release('deadline_deferred')
    else if (databaseFailure(error) === 'migration_required') await release('configuration_deferred')
    else if (error instanceof Error && 'code' in error) await release('database_deferred')
    else await release('dispatch_deferred')
    return false
  }

  if (marked) {
    const rejected = outcome.kind === 'http_failure' && !outcome.redirected && client.isDefiniteRejection(outcome.status)
    await recordOutcome(store, claim, rejected ? 'rejected' : 'unconfirmed')
    return true
  }

  const reason = classifyPreDispatchFailure(outcome, mutationBudget)
  await release(reason, outcome.kind === 'rate_limit' ? outcome.retryAfterSeconds : undefined)
  return false
}

export async function advanceReattempt(store: Store, ref: Ref, actionId: string, client: ReattemptClient, budget: DatabaseBudget) {
  const scoped = { ...store, budget, signal: budget.signal }
  await recoverReattempt(scoped, ref, actionId)
  for (let cycle = 0; cycle < 2; cycle++) {
    let action = await loadReattempt(scoped, ref)
    if (!action || action.id !== actionId) return
    if (action.state === 'pending' || action.state === 'processing') {
      if (!await dispatch(scoped, ref, action, client, budget)) return
      action = await loadReattempt(scoped, ref)
    }
    if (!action || action.id !== actionId || action.state !== 'uncertain') return
    if (await verify(scoped, ref, action, client, client.dispatchEnabled) !== 'requeued') return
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
