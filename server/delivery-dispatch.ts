import { remainingMs } from './db.ts'
import { blockUnmarkedDelivery, claimAction, deferUnmarkedWireAction, expiredDeliveryTargets, optOutTargets,
  prepareDeliveryDispatch, recordOutcome, recoverDeliveryAction, type DeliveryWorkerScopes } from './persistence/actions.ts'
import { classifyPreDispatchFailure } from './reattempt.ts'
import type { Ref, Store, Tenant } from './persistence/records.ts'
import { classifyDelivery, deliveryFinalizationMs, deliveryRateLimited, describeDeliveryResponse, type DeliveryAction,
  type DeliveryClient } from './tms/delivery-actions.ts'
import type { MutationResult, OperationOptions, ReliableReadResult } from './tms/reliability.ts'

const noRead: ReliableReadResult = { kind: 'cancelled' }
type DispatchTarget = (Ref & { kind: 'prepaid' | 'rto' }) | (Tenant & { kind: 'opt_out'; id?: never })

export async function dispatchDeliveryAction(store: Store, target: DispatchTarget, action: string,
  transport: DeliveryClient, priority: OperationOptions['priority'] = 'interactive') {
  const budget = store.budget
  if (!budget || budget.signal.aborted) return
  const { kind } = target
  await recoverDeliveryAction(store, target, kind, action)
  const claim = await claimAction(store, target, { ...target, action })
  if (!claim) return
  const defer = (result: MutationResult) => deferUnmarkedWireAction(store, claim,
    deliveryRateLimited(result) ? 'quota_deferred' : classifyPreDispatchFailure(result, budget),
    'retryAfterSeconds' in result ? result.retryAfterSeconds : undefined)
  const prepared = await prepareDeliveryDispatch(store, claim)
  if (!prepared) {
    await defer({ kind: 'not_dispatched' })
    return
  }
  const { key, wire } = prepared
  const options = { priority, signal: budget.signal, deadlineMs: budget.deadlineMs - deliveryFinalizationMs }
  const baseline = kind === 'opt_out' && !transport.evidence?.state && !transport.evidence?.baseline ? noRead :
    await transport.read(key, wire.awb, { ...options, deadlineMs: Math.min(options.deadlineMs, Date.now() + 1500) })
  const isPermanentOptOutHttp = (result: ReliableReadResult) =>
    result.kind === 'http_failure' && (result.redirected || result.status < 500 || result.status > 599)
  if (kind !== 'opt_out') {
    const observed = baseline.kind === 'ok' ? describeDeliveryResponse(baseline.body, wire.awb) : null
    const statusOk = baseline.kind === 'ok' && (baseline.status === undefined || baseline.status === 200)
    const eligibility = statusOk && transport.evidence?.baseline
      ? transport.evidence.baseline(kind, baseline.body, wire.awb) : null
    if (!statusOk || observed?.awb_matches !== true || observed.explicit_rejection || observed.pending || eligibility === 'ineligible') {
      await defer(baseline)
      return
    }
    if (baseline.kind === 'ok' && (eligibility === 'already_applied' ||
      (eligibility === null && ((kind === 'prepaid' && observed.prepaid_matches === true) ||
        transport.evidence?.state?.(kind, baseline.body) === true)))) {
      await blockUnmarkedDelivery(store, claim)
      return
    }
  } else if (transport.evidence?.baseline || transport.evidence?.state) {
    if (baseline.kind !== 'ok') {
      if (deliveryRateLimited(baseline) || !isPermanentOptOutHttp(baseline)) await defer(baseline)
      else await blockUnmarkedDelivery(store, claim)
      return
    }
    if (baseline.status !== undefined && baseline.status !== 200) {
      await blockUnmarkedDelivery(store, claim)
      return
    }
    const observed = describeDeliveryResponse(baseline.body, wire.awb)
    if (observed.awb_matches === false || observed.explicit_rejection || observed.pending) {
      await blockUnmarkedDelivery(store, claim)
      return
    }
    if (transport.evidence.baseline) {
      const eligibility = transport.evidence.baseline(kind, baseline.body, wire.awb)
      if (eligibility !== 'eligible' || observed.awb_matches !== true) {
        await blockUnmarkedDelivery(store, claim,
          eligibility === 'already_applied' && observed.awb_matches === true ? 'action_already_suppressed' : undefined)
        return
      }
    }
  }
  let marked = false
  const result = await transport.write(kind, key, async () => {
    const authorized = await prepareDeliveryDispatch(store, claim, { key, awb: wire.awb })
    marked = authorized !== null
    return authorized?.wire ?? null
  }, options)
  if (!marked) {
    await defer(result)
    return
  }

  const initial = classifyDelivery(kind, wire, result, baseline, noRead, transport.evidence).classification
  // No replay. An independent GET may corroborate documented evidence when a
  // usable response was received and there is time left to persist the outcome.
  const readBack = initial === 'unconfirmed' && result.kind === 'ok' ?
    await transport.read(key, wire.awb, options) : noRead
  const resolved = classifyDelivery(kind, wire, result, baseline, readBack, transport.evidence)
  await recordOutcome(store, claim, resolved.classification, resolved.evidence_source ?? undefined)
}

function targetBudget(store: Store, limit: number) {
  if (!store.budget) return store
  const timeout = Math.max(1, Math.min(limit, remainingMs(store.budget), store.budget.deadlineMs - Date.now()))
  const deadlineMs = Date.now() + timeout
  const signal = AbortSignal.any([store.budget.signal, AbortSignal.timeout(timeout)])
  return { ...store, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } }
}

async function finishBatch(work: Promise<unknown>[]) {
  if ((await Promise.allSettled(work)).some(result => result.status === 'rejected'))
    throw Error('Delivery maintenance incomplete')
}

export async function optOutDispatch(store: Store, client: DeliveryClient, ref?: Ref & { ndr: string },
  scopes?: DeliveryWorkerScopes) {
  const targets = await optOutTargets(store, ref, scopes)
  await finishBatch(targets.map(target => dispatchDeliveryAction(targetBudget(store, 5000),
    { ...target, kind: 'opt_out' }, target.action, client, ref ? 'interactive' : 'background')))
}

async function recoverMarkedDelivery(store: Store, scopes?: DeliveryWorkerScopes) {
  const targets = await expiredDeliveryTargets(store, scopes)
  await finishBatch(targets.map(target => recoverDeliveryAction(targetBudget(store, 2000), target, target.kind, target.action)))
}

export async function deliveryWorkerPass(store: Store, client: DeliveryClient, scopes?: DeliveryWorkerScopes) {
  await finishBatch([recoverMarkedDelivery(store, scopes), optOutDispatch(store, client, undefined, scopes)])
}

export function startOptOutWorker(run: () => Promise<void>, onFailure: () => void) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await run()
    } catch {
      onFailure()
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => { void tick() }, 15_000)
  timer.unref()
  return timer
}
