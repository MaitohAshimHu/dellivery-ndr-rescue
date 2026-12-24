import { createPool } from '../server/db.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { inspectLatestUncertainReattempt, recoverAbandonedReattempts } from '../server/reattempt.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'

async function recover(inspect: boolean) {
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
    const budget = { signal: controller.signal, deadlineMs: Date.now() + 22_000, remainingMs: () => end - performance.now() }
    const client = createReattemptClient({ evidence: sandboxEvidence, report: inspect
      ? (stage, result, status, details) => console.log(JSON.stringify({ stage, result, http_status: status, details }))
      : undefined })
    return inspect ? await inspectLatestUncertainReattempt({ pool, config }, client, process.env.TMS_API_KEY ?? '', budget)
      : await recoverAbandonedReattempts({ pool, config }, client, budget)
  } finally {
    clearTimeout(timeout)
    process.removeListener('SIGINT', cancel)
    process.removeListener('SIGTERM', cancel)
    await pool.end()
  }
}

try {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== '--inspect-latest')) {
    console.log(JSON.stringify({ status: 'invalid_arguments' }))
    process.exitCode = 1
  } else {
    const summary = await recover(args.length === 1)
    console.log(JSON.stringify(summary))
    if (('unavailable' in summary && summary.unavailable) || ('status' in summary && summary.status !== 'inspected'))
      process.exitCode = 1
  }
} catch {
  console.log(JSON.stringify({ status: 'recovery_unavailable' }))
  process.exitCode = 1
}
