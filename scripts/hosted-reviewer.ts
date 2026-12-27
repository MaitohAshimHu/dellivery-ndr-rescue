import fs from 'node:fs/promises'
import { join } from 'node:path'
import { browserOrigin } from '../server/browser-auth.ts'
import { createPool, poolOptions } from '../server/db.ts'
import { providerExcluded } from '../server/persistence/demo-binding.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import type { Store } from '../server/persistence/records.ts'
import { reviewerAdmin } from './hosted-reviewer-store.ts'

export function reviewerCommand(args: string[], env: NodeJS.ProcessEnv) {
  const [action, allow, selector] = args
  if (env.HOSTED_REVIEWER_ADMIN_ENABLED !== 'true' || allow !== '--allow-hosted-reviewer' ||
      providerExcluded(env.TMS_DEMO_TENANT_ID?.trim()) || !browserOrigin(env)?.secure ||
      !env.DATABASE_URL || !new URL(env.DATABASE_URL).hostname ||
      !poolOptions(env.DATABASE_URL, env.PG_CA_FILE).ssl) throw Error()
  if (args.length === 2 && (action === 'seed' || action === 'status' || action === 'disable')) {
    return { action } as const
  }
  if (args.length === 3 && action === 'grant' && selector && /^--case=00[1-8]$/.test(selector)) {
    return { action, number: selector.slice(7) } as const
  }
  throw Error()
}

export async function reviewerGrantFile(store: Store, number: string) {
  const admin = reviewerAdmin(store)
  const directory = await fs.mkdtemp('/tmp/ndr-reviewer-')
  const path = join(directory, 'grant')
  let grant: string | null = null
  try {
    grant = await admin.issue(number)
    if (!grant) throw Error()
    await fs.writeFile(path, grant + '\n', { mode: 0o600, flag: 'wx' })
    return path
  } catch {
    try {
      if (grant) await admin.revoke(grant)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
    throw Error()
  }
}

async function main() {
  const command = reviewerCommand(process.argv.slice(2), process.env)
  const config = persistenceConfig()
  const pool = createPool({ statement_timeout: 5000, lock_timeout: 2500 })
  pool.on('error', () => { process.exitCode = 1 })
  try {
    const store = { pool, config }
    if (command.action === 'grant') {
      console.log(await reviewerGrantFile(store, command.number))
    } else {
      const result = await reviewerAdmin(store)[command.action]()
      console.log(result ?? 'ok')
    }
  } finally {
    await pool.end()
  }
}

if (import.meta.main) main().catch(() => {
  console.error('Hosted reviewer operation refused.')
  process.exitCode = 1
})
