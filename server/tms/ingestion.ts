import type { Pool, PoolClient } from 'pg'
import { extractCustomer } from './client.ts'
import { bindTenant } from '../persistence/records.ts'
import { isSandboxDesk, providerExcluded } from '../persistence/demo-binding.ts'
import { applySuppression } from '../persistence/suppressions.ts'
import type { Config } from '../persistence/protection.ts'
import { databaseFailure } from './postgres-rate-limiter.ts'
import { ConfigurationError, persistenceConfig } from '../persistence/protection.ts'
import { transaction } from '../db.ts'
import type { ZodError } from 'zod'
import { openListEnvelope } from './contracts.ts'
import type { NdrRecord } from './contracts.ts'
import { isValidApiKey } from './request-values.ts'
import type { RateLimitSource } from './rate-limiter.ts'
import { sharedTmsReliability, sleepUntilReady } from './reliability.ts'
import type { TmsReliability } from './reliability.ts'

export const pageLimit = 1000
const maxWaitBudgetMs = 60 * 60 * 1000
const pageDeadlineMs = 12_000

export interface SyncOptions {
  maxPages: number
  dryRun?: boolean
  replay?: boolean
  wait?: boolean
  signal?: AbortSignal
  waitBudgetMs?: number
}

interface ScanOptions extends SyncOptions {
  config?: Config
  apiKey: string
  tenant: string
  fetch?: typeof fetch
  reliability?: TmsReliability
}

interface Page {
  records: (NdrRecord & { customer?: Buffer | null })[]
  next: number | null
  total: number | undefined
}

type Stage = 'arguments' | 'configuration' | 'connect' | 'lock' | 'checkpoint' | 'fetch' | 'persist' | 'wait'
type Category = 'missing_configuration' | 'invalid_configuration' | 'invalid_arguments'
  | 'database_unavailable' | 'migration_required' | 'database_operation' | 'quota_coordination_unavailable' | 'busy'
  | 'authentication' | 'upstream_timeout' | 'upstream_failure' | 'malformed_response' | 'rate_limit'
  | 'cancelled' | 'wait_budget_exhausted'

export function counters() {
  return {
    pages_read: 0, records_seen: 0, inserted: 0, existing: 0, rejected: 0,
    status: 'failed' as 'failed' | 'busy' | 'invalid_page' | 'limited' | 'complete' | 'rate_limit',
    duration_ms: 0,
  }
}

interface ValidationCount {
  path: string
  code: string
  count: number
}

export type Summary = ReturnType<typeof counters> & {
  stage?: Stage
  error?: Category
  variables?: string[]
  cooldown_error?: 'quota_coordination_unavailable'
  validation?: ValidationCount[]
  rate_limit_source?: RateLimitSource
  retry_after_seconds?: number
  resumable?: boolean
}

const allowedPaths = new Set([
  'data', 'page', 'next_page', 'per_page', 'total', 'data[]', 'data[].ndr_id',
  'data[].awb', 'data[].brand', 'data[].status', 'data[].reason_code', 'data[].attempted_at',
  'data[].customer', 'data[].customer.preferred_language',
])

function validationCounts(error: ZodError): ValidationCount[] {
  const counts = new Map<string, ValidationCount>()
  for (const issue of error.issues) {
    const normalized = issue.path.map(part => typeof part === 'number' ? '[]' : String(part)).join('.').replace('.[]', '[]')
    const path = allowedPaths.has(normalized) ? normalized : '$'
    const key = path + ':' + issue.code
    const entry = counts.get(key)
    if (entry) entry.count++
    else counts.set(key, { path, code: issue.code, count: 1 })
  }
  return [...counts.values()]
}

export function failure(stage: Stage, error: Category, summary: Summary = counters()) {
  return Object.assign(summary, { stage, error })
}

export async function listOpenNdrs(options: ScanOptions, page: number, signal: AbortSignal, summary: Summary, deadlineMs: number): Promise<Page | undefined> {
  const transport = options.reliability ?? sharedTmsReliability
  const result = await transport.read(options.fetch ?? fetch, options.apiKey, {
    status: 'open', page: String(page), per_page: '50',
  }, { priority: 'background', deadlineMs, signal, deferRateLimit: options.wait })
  if (result.kind !== 'ok') {
    if (signal.aborted) return
    if (result.kind === 'missing_configuration' || result.kind === 'invalid_configuration') {
      summary.variables = result.variables
      failure('configuration', result.kind, summary)
      return
    }
    if (result.kind === 'database_unavailable' || result.kind === 'migration_required'
      || result.kind === 'quota_coordination_unavailable') {
      failure('fetch', result.kind, summary)
      return
    }
    if (result.kind === 'http_failure' && result.cooldownError) summary.cooldown_error = result.cooldownError
    const provider429 = result.kind === 'http_failure' && result.status === 429 && !result.redirected
    if (result.kind === 'rate_limit' || result.rateLimitSource || provider429
      || (result.kind !== 'http_failure' && result.status === 429)) {
      summary.status = 'rate_limit'
      summary.rate_limit_source = result.rateLimitSource ?? (provider429 ? 'upstream' : 'unknown')
      const seconds = result.retryAfterSeconds
      if (seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0) {
        summary.retry_after_seconds = seconds
      }
      summary.resumable = !options.dryRun && !options.replay
      failure('fetch', 'rate_limit', summary)
    } else if (result.kind === 'malformed_response') {
      summary.status = 'invalid_page'
      failure('fetch', 'malformed_response', summary)
    } else if (result.status === 401 || result.status === 403) failure('fetch', 'authentication', summary)
    else if (result.kind === 'timeout') failure('fetch', 'upstream_timeout', summary)
    else failure('fetch', 'upstream_failure', summary)
    return
  }
  summary.pages_read++
  const body = result.body
  const count = body && typeof body === 'object' && 'data' in body && Array.isArray(body.data)
    ? body.data.length : 0
  const parsed = openListEnvelope(page, pageLimit).safeParse(body)
  summary.records_seen += count
  if (!parsed.success) {
    summary.validation = validationCounts(parsed.error)
    summary.status = 'invalid_page'
    failure('fetch', 'malformed_response', summary)
    summary.rejected += count
    return
  }
  const records = parsed.data.data.map((record, index) => ({
    ...record, customer: options.config ? extractCustomer(body, index, options.tenant, options.config) : null,
  }))
  return { records, next: parsed.data.next_page, total: parsed.data.total }
}

// The caller holds the bound tenant lock. Administrative sandbox admission
// shares deduplication, trusted identity enrichment and suppression with polling.
export async function ingestNdrRecords(client: PoolClient, config: Config, tenant: string, records: Page['records']) {
  let inserted = 0
  for (const record of records) {
    const values = [tenant, record.ndrId, record.awb, record.reasonCode, record.attemptedAt,
      record.brand, record.status, record.preferredLanguage]
    const result = await client.query(`INSERT INTO ndr_events
      (tenant_id, ndr_id, awb, reason_code, attempted_at, brand, status, preferred_language)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, ndr_id) DO NOTHING`, values)
    if (result.rowCount) inserted++
    else {
      if (!record.customer) {
        const conflict = await client.query(
          'SELECT 1 FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2 AND awb<>$3',
          [tenant, record.ndrId, record.awb],
        )
        if (conflict.rowCount) throw Error('Shipment identity conflict')
      }
      // Enrich legacy 001 rows once, preserving the original event and any operational state.
      await client.query(`UPDATE ndr_events SET brand=$3, status=$4, preferred_language=$5
        WHERE tenant_id=$1 AND ndr_id=$2 AND awb=$6 AND brand IS NULL AND status IS NULL
        AND preferred_language IS NULL`,
      [tenant, record.ndrId, record.brand, record.status, record.preferredLanguage, record.awb])
    }
    if (record.customer) {
      const update = await client.query(`UPDATE ndr_events SET customer_ref=$3
        WHERE tenant_id=$1 AND ndr_id=$2 AND awb=$4 AND (customer_ref IS NULL OR customer_ref=$3)`,
      [tenant, record.ndrId, record.customer, record.awb])
      if (!update.rowCount) throw Error('Shipment identity conflict')
      await applySuppression(client, config, { tenant, ndr: record.ndrId, customer: record.customer })
    }
  }
  return inserted
}

async function savePage(client: PoolClient, options: ScanOptions, page: Page, first: boolean) {
  const { tenant, replay, apiKey } = options
  const config = options.config ?? persistenceConfig(process.env, 'ingestion')
  return transaction(client, async () => {
    await bindTenant(client, { tenant, scope: 'demo' }, config.digest('tenant', apiKey))
    const inserted = await ingestNdrRecords(client, config, tenant, page.records)
    if (!replay) {
      await client.query(`INSERT INTO ndr_poll_progress (tenant_id, next_page, scan_started_at)
        VALUES ($1, $2, now()) ON CONFLICT (tenant_id) DO UPDATE
        SET next_page=excluded.next_page, scan_started_at=CASE WHEN $3 THEN now()
        ELSE ndr_poll_progress.scan_started_at END`, [tenant, page.next ?? 1, first])
    }
    return inserted
  })
}

export async function scanOpenNdrs(pool: Pool, options: ScanOptions): Promise<Summary> {
  const started = performance.now()
  const summary: Summary = counters()
  const waitBudget = options.waitBudgetMs ?? maxWaitBudgetMs
  const remaining = () => started + waitBudget - performance.now()
  const resumable = !options.dryRun && !options.replay
  let stage: Stage = 'connect'
  const controller = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const lostSession = () => controller.abort()
  let client: PoolClient | undefined

  function release() {
    if (!client) return
    client.removeListener('error', lostSession)
    client.release(true)
    client = undefined
  }

  function cancelled() {
    summary.status = 'failed'
    summary.resumable = resumable
    return failure(stage, 'cancelled', summary)
  }

  function budgetExhausted() {
    summary.resumable = resumable
    return failure('wait', 'wait_budget_exhausted', summary)
  }

  try {
    if (providerExcluded(options.tenant) || isSandboxDesk(options.tenant)) return failure('configuration', 'invalid_configuration', summary)
    if (!isValidApiKey(options.apiKey) || !options.tenant.trim() || options.tenant !== options.tenant.trim() || options.tenant === options.apiKey) return failure('configuration', 'invalid_configuration', summary)
    if (!Number.isInteger(options.maxPages) || options.maxPages < 1 || options.maxPages > pageLimit
      || (options.wait && (!Number.isInteger(waitBudget) || waitBudget < 1 || waitBudget > maxWaitBudgetMs))) {
      return failure('arguments', 'invalid_arguments', summary)
    }

    if (!options.config) {
      try {
        options = { ...options, config: persistenceConfig(process.env, options.dryRun ? 'quota' : 'ingestion') }
      } catch (error) {
        if (error instanceof ConfigurationError) return { ...failure('configuration', error.kind, summary), variables: error.variables }
        return failure('configuration', 'invalid_configuration', summary)
      }
    }
    let page = 1
    let resuming = false
    while (summary.pages_read < options.maxPages) {
      if (options.signal?.aborted) return cancelled()
      if (controller.signal.aborted) return failure('connect', 'database_unavailable', summary)
      if (options.wait && remaining() < 1) return budgetExhausted()
      if (!client) {
        stage = 'connect'
        client = await pool.connect()
        client.on('error', lostSession)
        if (options.signal?.aborted) return cancelled()
        stage = 'lock'
        const lock = await client.query(`SELECT pg_try_advisory_lock(174302, hashtext($1)) AS acquired,
          EXISTS (SELECT 1 FROM tenants WHERE tenant_id=$1 AND (scope<>'demo' OR disabled_at IS NOT NULL
            OR credential_fingerprint<>$2)) AS conflict`, [options.tenant, options.config?.digest('tenant', options.apiKey)])
        if (lock.rows[0].conflict) return failure('configuration', 'invalid_configuration', summary)
        if (!lock.rows[0].acquired) {
          summary.status = 'busy'
          if (resuming) summary.resumable = resumable
          return failure('lock', 'busy', summary)
        }

        if (resumable) {
          stage = 'checkpoint'
          const progress = await client.query(`SELECT next_page FROM ndr_poll_progress
            WHERE tenant_id=$1 AND scan_started_at > now() - interval '1 hour'`, [options.tenant])
          const persistedPage = progress.rows[0]?.next_page
          // Another worker may finish a pass while this invocation is waiting.
          if (resuming && page > 1 && persistedPage === 1) {
            summary.status = 'complete'
            return summary
          }
          page = persistedPage ?? 1
        }
      }
      if (options.signal?.aborted) return cancelled()
      if (controller.signal.aborted) return failure('connect', 'database_unavailable', summary)
      if (page < 1 || page > pageLimit) return failure('checkpoint', 'database_operation', summary)
      const pageBudget = options.wait ? Math.min(pageDeadlineMs, Math.floor(remaining())) : pageDeadlineMs
      if (pageBudget < 1) return budgetExhausted()
      stage = 'fetch'
      const batch = await listOpenNdrs(options, page, signal, summary, Date.now() + pageBudget)
      if (options.signal?.aborted) return cancelled()
      if (controller.signal.aborted) return failure('connect', 'database_unavailable', summary)
      if (options.wait && remaining() < 1) return budgetExhausted()
      if (!batch) {
        if (!options.wait || summary.cooldown_error || summary.status !== 'rate_limit' || summary.retry_after_seconds === undefined) return summary
        stage = 'wait'
        // Rate-limit waiting owns neither a transaction nor a PostgreSQL session.
        release()
        const waitMs = Math.max(1000, summary.retry_after_seconds * 1000)
        if (waitMs >= remaining()) return budgetExhausted()
        if (!await sleepUntilReady(waitMs, signal)) return cancelled()
        if (remaining() < 1) return budgetExhausted()
        // Keep cumulative counts and the dry-run/replay cursor. Persistent scans
        // reload the authoritative checkpoint on the next lock acquisition.
        summary.status = 'failed'
        delete summary.stage
        delete summary.error
        delete summary.rate_limit_source
        delete summary.retry_after_seconds
        delete summary.resumable
        resuming = true
        continue
      }
      if (!options.dryRun) {
        stage = 'persist'
        const inserted = await savePage(client, options, batch, page === 1)
        summary.inserted += inserted
        summary.existing += batch.records.length - inserted
      }
      if (batch.next === null) {
        summary.status = 'complete'
        return summary
      }
      page = batch.next
    }
    summary.status = 'limited'
  } catch (error) {
    if (options.signal?.aborted) return cancelled()
    const category = databaseFailure(error)
    if (stage === 'fetch') return failure(stage, 'upstream_failure', summary)
    if (stage === 'connect' || controller.signal.aborted || category === 'database_unavailable') return failure(stage, 'database_unavailable', summary)
    if (category === 'migration_required') return failure(stage, 'migration_required', summary)
    return failure(stage, 'database_operation', summary)
  } finally {
    release()
    summary.duration_ms = Math.round(performance.now() - started)
  }
  return summary
}
