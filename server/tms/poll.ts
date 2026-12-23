import { ConfigurationError, persistenceConfig } from '../persistence/protection.ts'
import { createPool } from '../db.ts'
import { failure, scanOpenNdrs } from './ingestion.ts'
import type { Summary, SyncOptions } from './ingestion.ts'
import { isValidApiKey } from './request-values.ts'

export async function syncDemo(options: SyncOptions): Promise<Summary & { variables?: string[] }> {
  const apiKey = process.env.TMS_API_KEY
  const tenant = process.env.TMS_DEMO_TENANT_ID
  const missing = (['DATABASE_URL', 'TMS_DEMO_TENANT_ID', 'TMS_API_KEY'] as const)
    .filter(name => !process.env[name]?.trim())
  if (missing.length) return { ...failure('configuration', 'missing_configuration'), variables: missing }
  if (!tenant || tenant !== tenant.trim()) {
    return { ...failure('configuration', 'invalid_configuration'), variables: ['TMS_DEMO_TENANT_ID'] }
  }
  if (!isValidApiKey(apiKey)) {
    return { ...failure('configuration', 'invalid_configuration'), variables: ['TMS_API_KEY'] }
  }
  let config
  try {
    config = persistenceConfig(process.env, options.dryRun ? 'quota' : 'ingestion')
  } catch (error) {
    if (error instanceof ConfigurationError) return { ...failure('configuration', error.kind), variables: error.variables }
    return failure('configuration', 'invalid_configuration')
  }
  let pool
  try {
    pool = createPool()
  } catch {
    return { ...failure('configuration', 'invalid_configuration'), variables: ['DATABASE_URL', 'PG_CA_FILE'] }
  }
  try {
    try {
      return await scanOpenNdrs(pool, { ...options, apiKey, tenant, config })
    } finally {
      await pool.end()
    }
  } catch {
    return failure('connect', 'database_unavailable')
  }
}

export function startPolling(run = syncDemo) {
  if (process.env.TMS_POLL_ENABLED !== 'true') return
  const interval = Number(process.env.TMS_POLL_INTERVAL_MS ?? 60000)
  if (!Number.isInteger(interval) || interval < 1000 || interval > 2_147_483_647) {
    console.log(JSON.stringify({ ...failure('configuration', 'invalid_configuration'), variables: ['TMS_POLL_INTERVAL_MS'] }))
    return
  }
  let running = false
  let nextEligibleAt = 0
  const timer = setInterval(async () => {
    if (running || performance.now() < nextEligibleAt) return
    running = true
    try {
      const summary = await run({ maxPages: 10 })
      const seconds = summary.retry_after_seconds
      if (summary.status === 'rate_limit' && seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0) {
        nextEligibleAt = performance.now() + seconds * 1000
      }
      console.log(JSON.stringify(summary))
    } finally {
      running = false
    }
  }, interval)
  timer.unref()
  return timer
}
