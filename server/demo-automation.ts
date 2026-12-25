import { timingSafeEqual } from 'node:crypto'
import { Pool } from 'pg'
import { browserOrigin } from './browser-auth.ts'
import { poolOptions, remainingMs } from './db.ts'
import { configuredDemoCredential } from './persistence/credentials.ts'
import {
  localSyntheticTenant,
  syntheticDemoFingerprint,
  validateSyntheticDatabaseUrl,
} from './persistence/demo-binding.ts'
import {
  listEligibleDemoNdrs,
  openDemoConversation,
  type DemoTenantBinding,
  type OpeningCursor,
} from './persistence/demo-opening.ts'
import { claimNextJob, completeJob } from './persistence/jobs.ts'
import { ConfigurationError, persistenceConfig, type Config } from './persistence/protection.ts'
import type { Store } from './persistence/records.ts'
import { databaseFailure } from './tms/postgres-rate-limiter.ts'

export type { OpeningCursor }

export const defaultAutomationIntervalMs = 15_000
export const minAutomationIntervalMs = 1_000
export const maxAutomationIntervalMs = 300_000
export const defaultOpeningBatchLimit = 4
export const defaultExpiredLeaseBatchLimit = 2
export const defaultDueJobBatchLimit = 4
const defaultTickBudgetMs = 12_000
const defaultCandidateBudgetMs = 3_000
const maxOutageBackoffMs = 60_000
const minRemainingMs = 300
const productionDefaultDelayMs = 900_000

export type DemoAutomationMode = 'configured' | 'synthetic'

export type DemoAutomationPlan =
  | { enabled: false }
  | {
    enabled: false
    error: 'missing_configuration' | 'invalid_configuration' | 'demo_chat_disabled'
    variables: string[]
  }
  | {
    enabled: true
    mode: DemoAutomationMode
    binding: DemoTenantBinding
    config: Config
    intervalMs: number
    acceleratedTiming: boolean
    databaseUrl: string
    caFile?: string
  }

export interface DemoAutomationTickSummary {
  worker: 'demo_automation'
  mode: DemoAutomationMode
  status: 'ok' | 'degraded' | 'unavailable' | 'migration_required' | 'tenant_unavailable' | 'aborted'
  opened: number
  open_existing: number
  open_ineligible: number
  open_failed: number
  jobs_expired_completed: number
  jobs_due_completed: number
  jobs_skipped: number
  jobs_review: number
  jobs_failed: number
  duration_ms: number
  error?: 'database_unavailable' | 'migration_required' | 'database_operation' | 'deadline_exceeded' | 'tenant_mismatch'
}

export interface DemoAutomationController {
  stop: () => Promise<void>
  isRunning: () => boolean
}

type FatalTickError = 'database_unavailable' | 'migration_required'

function parseTriStateBoolean(value: string | undefined): boolean | 'invalid' {
  if (value === undefined || value === '' || value === 'false') return false
  if (value === 'true') return true
  return 'invalid'
}

function parseIntervalMs(raw: string | undefined): number | null {
  if (raw === undefined) return defaultAutomationIntervalMs
  if (!/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minAutomationIntervalMs || value > maxAutomationIntervalMs) return null
  return value
}

function hasAnyValue(value: string | undefined) {
  return value !== undefined && value !== ''
}

export function resolveDemoAutomationPlan(
  env: Record<string, string | undefined> = process.env,
): DemoAutomationPlan {
  const enabled = parseTriStateBoolean(env.DEMO_AUTOMATION_ENABLED)
  if (enabled === false) return { enabled: false }
  if (enabled === 'invalid') {
    return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_AUTOMATION_ENABLED'] }
  }

  const chatEnabled = parseTriStateBoolean(env.DEMO_CHAT_ENABLED)
  if (chatEnabled === 'invalid') {
    return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_CHAT_ENABLED'] }
  }
  if (!chatEnabled) {
    return { enabled: false, error: 'demo_chat_disabled', variables: ['DEMO_CHAT_ENABLED'] }
  }

  const synthetic = parseTriStateBoolean(env.DEMO_AUTOMATION_SYNTHETIC)
  if (synthetic === 'invalid') {
    return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_AUTOMATION_SYNTHETIC'] }
  }

  const intervalMs = parseIntervalMs(env.DEMO_AUTOMATION_INTERVAL_MS)
  if (intervalMs === null) {
    return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_AUTOMATION_INTERVAL_MS'] }
  }

  if (!env.DATABASE_URL?.trim()) {
    return { enabled: false, error: 'missing_configuration', variables: ['DATABASE_URL'] }
  }
  try {
    poolOptions(env.DATABASE_URL, env.PG_CA_FILE)
  } catch {
    return { enabled: false, error: 'invalid_configuration', variables: ['DATABASE_URL', 'PG_CA_FILE'] }
  }

  let config: Config
  try {
    config = persistenceConfig(env)
  } catch (error) {
    if (error instanceof ConfigurationError) {
      return { enabled: false, error: error.kind, variables: error.variables }
    }
    return { enabled: false, error: 'invalid_configuration', variables: ['IDENTITY_HMAC_KEY', 'DATA_ENCRYPTION_KEY'] }
  }

  const hasTenant = hasAnyValue(env.TMS_DEMO_TENANT_ID)
  const hasKey = hasAnyValue(env.TMS_API_KEY)
  const acceleratedTiming = config.reminderMs < productionDefaultDelayMs || config.handoffMs < productionDefaultDelayMs

  if (synthetic) {
    if (hasTenant || hasKey) {
      return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_AUTOMATION_SYNTHETIC', 'TMS_DEMO_TENANT_ID', 'TMS_API_KEY'] }
    }
    if (env.DEMO_SEED_ALLOW_SYNTHETIC !== 'true') {
      return { enabled: false, error: 'invalid_configuration', variables: ['DEMO_SEED_ALLOW_SYNTHETIC'] }
    }
    if (env.NODE_ENV && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
      return { enabled: false, error: 'invalid_configuration', variables: ['NODE_ENV'] }
    }
    if (env.EVAL_ENABLED === 'true' || env.DEMO_TMS_ENABLED === 'true' || env.TMS_POLL_ENABLED === 'true') {
      return { enabled: false, error: 'invalid_configuration', variables: ['EVAL_ENABLED', 'DEMO_TMS_ENABLED', 'TMS_POLL_ENABLED'] }
    }
    if (env.HOST !== '127.0.0.1') {
      return { enabled: false, error: 'invalid_configuration', variables: ['HOST'] }
    }
    if (env.BROWSER_AUTH_ORIGIN && browserOrigin(env)?.secure !== false) {
      return { enabled: false, error: 'invalid_configuration', variables: ['BROWSER_AUTH_ORIGIN', 'BROWSER_AUTH_ALLOW_LOOPBACK_HTTP'] }
    }
    if (env.PG_CA_FILE?.trim()) {
      return { enabled: false, error: 'invalid_configuration', variables: ['PG_CA_FILE'] }
    }
    try {
      validateSyntheticDatabaseUrl(env.DATABASE_URL, true)
    } catch {
      return { enabled: false, error: 'invalid_configuration', variables: ['DATABASE_URL'] }
    }
    return {
      enabled: true,
      mode: 'synthetic',
      binding: {
        tenant: localSyntheticTenant,
        credentialFingerprint: syntheticDemoFingerprint(config, localSyntheticTenant),
      },
      config,
      intervalMs,
      acceleratedTiming,
      databaseUrl: env.DATABASE_URL,
    }
  }

  if (!hasTenant || !hasKey || !env.TMS_DEMO_TENANT_ID?.trim() || !env.TMS_API_KEY?.trim()) {
    const missing = [
      ...(!env.TMS_DEMO_TENANT_ID?.trim() ? ['TMS_DEMO_TENANT_ID'] : []),
      ...(!env.TMS_API_KEY?.trim() ? ['TMS_API_KEY'] : []),
    ]
    return { enabled: false, error: 'missing_configuration', variables: missing }
  }
  const configured = configuredDemoCredential(env)
  if (!configured) {
    return { enabled: false, error: 'invalid_configuration', variables: ['TMS_DEMO_TENANT_ID', 'TMS_API_KEY'] }
  }
  return {
    enabled: true,
    mode: 'configured',
    binding: {
      tenant: configured.tenant,
      credentialFingerprint: config.digest('tenant', configured.apiKey),
    },
    config,
    intervalMs,
    acceleratedTiming,
    databaseUrl: env.DATABASE_URL,
    caFile: env.PG_CA_FILE,
  }
}

function itemStore(store: Store, limitMs: number): Store | null {
  const budget = store.budget
  if (!budget) return store
  if (budget.signal.aborted) return null
  const left = Math.min(remainingMs(budget), budget.deadlineMs - Date.now())
  if (left < minRemainingMs) return null
  const timeout = Math.min(limitMs, left)
  const deadlineMs = Date.now() + timeout
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(timeout)])
  return { ...store, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } }
}

function classifyFatalError(error: unknown): FatalTickError | null {
  const category = databaseFailure(error)
  if (category === 'database_unavailable' || category === 'migration_required') return category
  return null
}

async function verifyTenantBinding(store: Store, binding: DemoTenantBinding): Promise<boolean> {
  const { rows: [row] } = await store.pool.query<{ credential_fingerprint: Buffer | null }>(
    `SELECT credential_fingerprint FROM tenants
     WHERE tenant_id=$1 AND scope='demo' AND disabled_at IS NULL`,
    [binding.tenant],
  )
  if (!row?.credential_fingerprint || row.credential_fingerprint.length !== 32
      || binding.credentialFingerprint.length !== 32) {
    return false
  }
  return timingSafeEqual(row.credential_fingerprint, binding.credentialFingerprint)
}

function hasActivity(summary: DemoAutomationTickSummary): boolean {
  return (summary.opened + summary.open_existing + summary.open_ineligible + summary.open_failed
    + summary.jobs_expired_completed + summary.jobs_due_completed
    + summary.jobs_skipped + summary.jobs_review + summary.jobs_failed) > 0
}

export async function runDemoAutomationTick(
  store: Store,
  binding: DemoTenantBinding,
  options: {
    mode: DemoAutomationMode
    cursor?: OpeningCursor | null
    openingLimit?: number
    expiredLeaseLimit?: number
    dueJobLimit?: number
    candidateBudgetMs?: number
  },
): Promise<{ summary: DemoAutomationTickSummary; nextCursor: OpeningCursor | null }> {
  const started = performance.now()
  const openingLimit = options.openingLimit ?? defaultOpeningBatchLimit
  const expiredLeaseLimit = options.expiredLeaseLimit ?? defaultExpiredLeaseBatchLimit
  const dueJobLimit = options.dueJobLimit ?? defaultDueJobBatchLimit
  const candidateBudgetMs = options.candidateBudgetMs ?? defaultCandidateBudgetMs
  const initialCursor = options.cursor ?? null
  let nextCursor: OpeningCursor | null = initialCursor

  const summary: DemoAutomationTickSummary = {
    worker: 'demo_automation',
    mode: options.mode,
    status: 'ok',
    opened: 0,
    open_existing: 0,
    open_ineligible: 0,
    open_failed: 0,
    jobs_expired_completed: 0,
    jobs_due_completed: 0,
    jobs_skipped: 0,
    jobs_review: 0,
    jobs_failed: 0,
    duration_ms: 0,
  }

  const finish = (
    status: DemoAutomationTickSummary['status'],
    error?: DemoAutomationTickSummary['error'],
  ) => {
    summary.status = status
    if (error) summary.error = error
    summary.duration_ms = Math.round(performance.now() - started)
    return { summary, nextCursor }
  }

  if (store.signal?.aborted) return finish('aborted')

  try {
    if (!await verifyTenantBinding(store, binding)) {
      return finish('tenant_unavailable', 'tenant_mismatch')
    }
  } catch (error) {
    if (store.signal?.aborted) return finish('aborted')
    const fatal = classifyFatalError(error)
    if (fatal) return finish(fatal === 'migration_required' ? 'migration_required' : 'unavailable', fatal)
    return finish('degraded', 'database_operation')
  }

  const tenantRef = { tenant: binding.tenant, scope: 'demo' as const }

  async function processJobBatch(source: 'expired' | 'due', limit: number): Promise<FatalTickError | 'aborted' | 'deadline' | null> {
    for (let i = 0; i < limit; i++) {
      if (store.signal?.aborted) return 'aborted'
      const scoped = itemStore(store, candidateBudgetMs)
      if (!scoped) return 'deadline'
      try {
        const claimed = await claimNextJob(scoped, tenantRef, {
          source,
          credentialFingerprint: binding.credentialFingerprint,
        })
        if (claimed.kind === 'empty') return null
        if (claimed.kind === 'exhausted') {
          summary.jobs_review++
          continue
        }
        const ok = await completeJob(scoped, claimed.job, binding.credentialFingerprint)
        if (!ok) summary.jobs_skipped++
        else if (source === 'expired') summary.jobs_expired_completed++
        else summary.jobs_due_completed++
      } catch (error) {
        if (store.signal?.aborted) return 'aborted'
        const fatal = classifyFatalError(error)
        if (fatal) return fatal
        summary.jobs_failed++
      }
    }
    return null
  }

  // Fixed processing order: expired leases (2) -> due pending jobs (4) -> opening catch-up (4).
  // Separate sub-batches prevent any single backlog from starving the other two.
  for (const [source, limit] of [['expired', expiredLeaseLimit], ['due', dueJobLimit]] as const) {
    const outcome = await processJobBatch(source, limit)
    if (outcome === 'aborted') return finish('aborted')
    if (outcome === 'deadline') return finish('degraded', 'deadline_exceeded')
    if (outcome !== null) return finish(outcome === 'migration_required' ? 'migration_required' : 'unavailable', outcome)
  }

  if (store.signal?.aborted) return finish('aborted')
  const scanScope = itemStore(store, candidateBudgetMs)
  if (!scanScope) return finish('degraded', 'deadline_exceeded')

  let candidates: Awaited<ReturnType<typeof listEligibleDemoNdrs>>
  try {
    candidates = await listEligibleDemoNdrs(scanScope, binding, { limit: openingLimit, after: initialCursor })
  } catch (error) {
    if (store.signal?.aborted) return finish('aborted')
    const fatal = classifyFatalError(error)
    if (fatal) return finish(fatal === 'migration_required' ? 'migration_required' : 'unavailable', fatal)
    return finish('degraded', 'database_operation')
  }

  if (candidates.length === 0) {
    nextCursor = null
    return finish(summary.jobs_failed > 0 ? 'degraded' : 'ok')
  }

  let completedAll = true
  for (const candidate of candidates) {
    if (store.signal?.aborted) return finish('aborted')
    const openScope = itemStore(store, candidateBudgetMs)
    if (!openScope) {
      completedAll = false
      return finish('degraded', 'deadline_exceeded')
    }
    try {
      const outcome = await openDemoConversation(openScope, binding, candidate.ndrId)
      if (outcome === 'created') summary.opened++
      else if (outcome === 'already_exists') summary.open_existing++
      else summary.open_ineligible++
      nextCursor = { receivedAt: candidate.receivedAt, ndrId: candidate.ndrId }
    } catch (error) {
      if (store.signal?.aborted) return finish('aborted')
      const fatal = classifyFatalError(error)
      if (fatal) return finish(fatal === 'migration_required' ? 'migration_required' : 'unavailable', fatal)
      // Advance past an individual failing candidate so eligible rows behind it are not starved.
      summary.open_failed++
      nextCursor = { receivedAt: candidate.receivedAt, ndrId: candidate.ndrId }
    }
  }

  // Wrap back to the front after reaching the tail so late-committed MVCC rows
  // and previously failed candidates are revisited on the next tick.
  if (completedAll && candidates.length < openingLimit) {
    nextCursor = null
  }
  return finish(summary.open_failed > 0 || summary.jobs_failed > 0 ? 'degraded' : 'ok')
}

export function createDemoAutomation(options: {
  mode: DemoAutomationMode
  intervalMs: number
  initialDelayMs?: number
  tickBudgetMs?: number
  runTick: (signal: AbortSignal) => Promise<DemoAutomationTickSummary>
  close?: () => Promise<void>
}): DemoAutomationController & { start: () => void } {
  const tickBudgetMs = options.tickBudgetMs ?? defaultTickBudgetMs
  const initialDelayMs = options.initialDelayMs ?? Math.min(1_000, options.intervalMs)
  let started = false
  let stopped = false
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let activeAbort: AbortController | undefined
  let inflight: Promise<void> | undefined
  let outageStreak = 0
  let lastStatus: DemoAutomationTickSummary['status'] | null = null
  let stopPromise: Promise<void> | undefined

  function schedule(delayMs: number) {
    if (stopped) return
    timer = setTimeout(() => {
      timer = undefined
      inflight = executeTick()
    }, delayMs)
    timer.unref()
  }

  async function executeTick() {
    if (stopped || running) return
    running = true
    const controller = new AbortController()
    activeAbort = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(tickBudgetMs)])
    let nextDelay = options.intervalMs
    try {
      const summary = await options.runTick(signal)
      if (summary.status === 'unavailable' || summary.status === 'migration_required') {
        outageStreak = Math.min(outageStreak + 1, 5)
        nextDelay = Math.min(Math.max(options.intervalMs, maxOutageBackoffMs), options.intervalMs * (2 ** outageStreak))
      } else {
        outageStreak = 0
      }
      if (summary.status !== 'aborted' && (hasActivity(summary) || summary.status !== 'ok' || summary.status !== lastStatus)) {
        const line = JSON.stringify(summary)
        if (summary.status === 'ok') console.log(line)
        else console.warn(line)
      }
      lastStatus = summary.status
    } catch {
      if (!controller.signal.aborted) {
        outageStreak = Math.min(outageStreak + 1, 5)
        nextDelay = Math.min(Math.max(options.intervalMs, maxOutageBackoffMs), options.intervalMs * (2 ** outageStreak))
        console.warn(JSON.stringify({ worker: 'demo_automation', mode: options.mode, status: 'unavailable', error: 'tick_failed' }))
      }
    } finally {
      activeAbort = undefined
      running = false
      if (!stopped) schedule(nextDelay)
    }
  }

  return {
    start() {
      if (started || stopped) return
      started = true
      schedule(initialDelayMs)
    },
    isRunning: () => running,
    stop() {
      if (stopPromise) return stopPromise
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      activeAbort?.abort()
      stopPromise = (async () => {
        if (inflight) await inflight.catch(() => {})
        if (options.close) await options.close().catch(() => {})
      })()
      return stopPromise
    },
  }
}

let activeWorker: DemoAutomationController | undefined

export function startDemoAutomation(
  env: Record<string, string | undefined> = process.env,
): DemoAutomationController | undefined {
  if (activeWorker) return activeWorker
  const plan = resolveDemoAutomationPlan(env)
  if (!plan.enabled) {
    if ('error' in plan) {
      console.warn(JSON.stringify({
        worker: 'demo_automation',
        status: 'disabled',
        error: plan.error,
        variables: plan.variables,
      }))
    }
    return undefined
  }

  let pool: Pool
  try {
    pool = new Pool({
      ...poolOptions(plan.databaseUrl, plan.caFile),
      max: 3,
      statement_timeout: 2500,
      lock_timeout: 1500,
    })
  } catch {
    console.warn(JSON.stringify({
      worker: 'demo_automation',
      status: 'disabled',
      error: 'invalid_configuration',
      variables: ['DATABASE_URL', 'PG_CA_FILE'],
    }))
    return undefined
  }
  pool.on('error', () => console.warn(JSON.stringify({ worker: 'demo_automation', status: 'unavailable', error: 'pool_error' })))

  let cursor: OpeningCursor | null = null
  const controller = createDemoAutomation({
    mode: plan.mode,
    intervalMs: plan.intervalMs,
    runTick: async signal => {
      const deadlineMs = Date.now() + defaultTickBudgetMs
      const { summary, nextCursor } = await runDemoAutomationTick(
        { pool, config: plan.config, signal, budget: { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() } },
        plan.binding,
        { mode: plan.mode, cursor },
      )
      cursor = nextCursor
      return summary
    },
    close: () => pool.end(),
  })

  console.log(JSON.stringify({
    worker: 'demo_automation',
    status: 'started',
    mode: plan.mode,
    interval_ms: plan.intervalMs,
    reminder_delay_ms: plan.config.reminderMs,
    handoff_delay_ms: plan.config.handoffMs,
    accelerated_timing: plan.acceleratedTiming,
  }))

  const wrapped: DemoAutomationController = {
    isRunning: controller.isRunning,
    async stop() {
      await controller.stop()
      if (activeWorker === wrapped) activeWorker = undefined
    },
  }
  activeWorker = wrapped
  controller.start()
  return wrapped
}

export async function stopDemoAutomation() {
  const current = activeWorker
  if (!current) return
  await current.stop()
}
