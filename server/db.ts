import { readFileSync } from 'node:fs'
import type { PoolClient } from 'pg'
import { Pool } from 'pg'

export function poolOptions(connectionString: string, caFile?: string) {
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid database protocol')
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  // Prevent pg connection-string options from overriding the TLS configuration.
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith('ssl') || name === 'uselibpqcompat') url.searchParams.delete(name)
    else if (!['application_name', 'channel_binding'].includes(name)) throw Error('Unsupported database URL option')
  }
  return {
    connectionString: url.toString(),
    max: 5,
    connectionTimeoutMillis: 5000,
    ssl: local && !caFile ? false : {
      rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}),
    },
  }
}

export function createPool(timeouts: { statement_timeout?: number; lock_timeout?: number } = {}) {
  if (!process.env.DATABASE_URL) throw Error('Missing DATABASE_URL')
  return new Pool({ ...poolOptions(process.env.DATABASE_URL, process.env.PG_CA_FILE), ...timeouts })
}

export async function transaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    const result = await work()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export interface DatabaseBudget { signal: AbortSignal; deadlineMs: number; remainingMs?: () => number }

export function remainingMs(budget: DatabaseBudget) {
  return Math.floor(budget.remainingMs?.() ?? budget.deadlineMs - Date.now())
}

export function checkBudget(budget?: DatabaseBudget) {
  if (budget && (budget.signal.aborted || remainingMs(budget) < 1)) throw Error('Database deadline exceeded')
}

export async function budgetedTransaction<T>(pool: Pool, budget: DatabaseBudget, work: (client: PoolClient) => Promise<T>) {
  checkBudget(budget)
  let client: PoolClient | undefined
  let stopped = false
  const release = (discard = false) => {
    const connection = client
    client = undefined
    connection?.release(discard)
  }
  let stop: () => void = () => {}
  const cutoff = new Promise<never>((_, reject) => {
    stop = () => {
      stopped = true
      reject(Error('Database deadline exceeded'))
      release(true)
    }
  })
  const timer = setTimeout(stop, Math.min(2_147_483_647, Math.max(1, remainingMs(budget))))
  budget.signal.addEventListener('abort', stop, { once: true })
  const run = async () => {
    const connection = await pool.connect()
    if (stopped) {
      connection.release()
      throw Error('Database deadline exceeded')
    }
    client = connection
    checkBudget(budget)
    return transaction(connection, async () => {
      checkBudget(budget)
      const remaining = remainingMs(budget)
      // Never pass '0' to PostgreSQL timeout settings (0 disables timeouts).
      if (remaining < 1) throw Error('Database deadline exceeded')
      await connection.query(`SELECT CASE WHEN current_setting('transaction_timeout',true) IS NOT NULL
          THEN set_config('transaction_timeout',$1,true) END,
        set_config('statement_timeout',$2,true),set_config('lock_timeout',$3,true)`,
      [String(remaining), String(Math.min(2500, remaining)), String(Math.min(1500, remaining))])
      checkBudget(budget)
      const result = await work(connection)
      checkBudget(budget)
      return result
    })
  }
  const task = run()
  // Absorb late rejections after cutoff wins so destroyed in-flight queries never crash the process.
  task.catch(() => {})
  try {
    return await Promise.race([task, cutoff])
  } finally {
    clearTimeout(timer)
    budget.signal.removeEventListener('abort', stop)
    release()
  }
}
