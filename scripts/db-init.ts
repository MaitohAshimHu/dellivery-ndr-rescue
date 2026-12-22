import { readFile, readdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { Pool } from 'pg'
import { createPool, transaction } from '../server/db.ts'

export async function migrate(pool: Pool) {
  const directory = new URL('../db/', import.meta.url)
  const files = (await readdir(directory)).filter(name => /^[0-9]{3}\.sql$/.test(name)).sort()
  const client = await pool.connect()
  try {
    // Destroying this dedicated session releases the lock even on rollback.
    await client.query('SELECT pg_advisory_lock(174301, 0)')
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    for (const file of files) {
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file])
      if (applied.rowCount) continue
      const sql = await readFile(new URL(file, directory), 'utf8')
      await transaction(client, async () => {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file])
      })
    }
  } finally {
    client.release(true)
  }
}

async function init() {
  const pool = createPool()
  try {
    await migrate(pool)
    console.log('Database migrations complete.')
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  init().catch(() => {
    console.error('Database setup failed. Check configuration and database permissions.')
    process.exitCode = 1
  })
}
