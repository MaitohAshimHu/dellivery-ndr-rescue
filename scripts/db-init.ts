import { readFile } from 'node:fs/promises'
import { createPool } from '../server/db.ts'

async function init() {
  const pool = createPool()
  try {
    await pool.query(await readFile(new URL('../db/001.sql', import.meta.url), 'utf8'))
    console.log('Initialized the NDR table and AWB index.')
  } finally {
    await pool.end()
  }
}
init().catch(() => {
  console.error('Database setup failed. Check DATABASE_URL, server readiness, permissions and PG_CA_FILE.')
  process.exitCode = 1
})
