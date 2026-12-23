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
