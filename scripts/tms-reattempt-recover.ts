import { createPool } from '../server/db.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { recoverAbandonedReattempts } from '../server/reattempt.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'

async function recover() {
  const config = persistenceConfig()
  const pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
  pool.on('error', () => console.error('database_unavailable'))
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const timeout = setTimeout(cancel, 22_000)
  const end = performance.now() + 22_000
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    return await recoverAbandonedReattempts({ pool, config }, createReattemptClient(), {
      signal: controller.signal, deadlineMs: Date.now() + 22_000, remainingMs: () => end - performance.now(),
    })
  } finally {
    clearTimeout(timeout)
    process.removeListener('SIGINT', cancel)
    process.removeListener('SIGTERM', cancel)
    await pool.end()
  }
}

try {
  const summary = await recover()
  console.log(JSON.stringify(summary))
  if (summary.unavailable) process.exitCode = 1
} catch {
  console.log(JSON.stringify({ status: 'recovery_unavailable' }))
  process.exitCode = 1
}
