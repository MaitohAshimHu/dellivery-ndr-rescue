import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { migrate } from '../scripts/db-init.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

let stage = 'configuration'
let category = 'missing_configuration'

async function testDatabase() {
  const input = process.env.TEST_DATABASE_URL
  if (!input) throw Error()
  category = 'unsafe_test_target'
  const url = new URL(input)
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.pathname !== '/rescue_test'
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.search || url.hash || !url.username) throw Error()
  stage = 'connect'
  category = 'database_connection'
  const schema = 'ndr_test_' + randomUUID().replaceAll('-', '')
  // Only the internally generated identifier is interpolated. The search path
  // excludes public, even when the isolated schema has no tables yet.
  const pool = new Pool({
    host: url.hostname === '[::1]' ? '::1' : '127.0.0.1', port: Number(url.port || 5432),
    database: 'rescue_test', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    options: '-c search_path=' + schema, connectionTimeoutMillis: 3000,
  })
  let created = false
  try {
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'rescue_test')
    stage = 'schema'
    category = 'schema_creation'
    await pool.query('CREATE SCHEMA ' + schema)
    created = true
    assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema)
    stage = 'migrations'
    category = 'migration_check'
    await Promise.all([migrate(pool), migrate(pool)])
    await migrate(pool)
    assert.equal((await pool.query('SELECT * FROM schema_migrations')).rowCount, 2)
    // Recreate only this disposable schema's tables in the original 001 state.
    await pool.query(`DROP TABLE ${schema}.ndr_events, ${schema}.ndr_poll_progress, ${schema}.schema_migrations`)
    await pool.query(await readFile(new URL('../db/001.sql', import.meta.url), 'utf8'))
    await pool.query(`INSERT INTO ndr_events VALUES ('a','legacy','001','original','2025-01-01','2025-01-02')`)
    // A conflicting table makes 002 fail after ALTER TABLE. The entire migration must roll back.
    await pool.query('CREATE TABLE ndr_poll_progress (placeholder integer)')
    await assert.rejects(migrate(pool))
    assert.equal((await pool.query('SELECT * FROM schema_migrations')).rowCount, 1)
    assert.equal((await pool.query('SELECT * FROM ndr_events')).fields.length, 6)
    await pool.query(`DROP TABLE ${schema}.ndr_poll_progress`)
    await migrate(pool)
    await migrate(pool)
    stage = 'ingestion'
    category = 'ingestion_check'
    const reliability = createTmsReliability()
    const event = (ndr_id: string) => ({
      ndr_id, awb: '001', status: 'open', attempted_at: '2026-12-21T01:00:00Z',
      brand: 'synthetic', reason_code: 'reason', customer: { name: 'PRIVATE', preferred_language: 'hi' },
    })
    const page = (number: number, next: number | null, ...ids: string[]) =>
      Response.json({ page: number, next_page: next, data: ids.map(event) })
    const scan = (tenant: string, fetch: typeof globalThis.fetch, maxPages = 5, replay = false) =>
      scanOpenNdrs(pool, { tenant, apiKey: 'SYNTHETIC', fetch, maxPages, replay, reliability })
    const cursor = async () => (await pool.query('SELECT next_page FROM ndr_poll_progress WHERE tenant_id=$1', ['a'])).rows[0].next_page
    const count = async () => (await pool.query('SELECT 1 FROM ndr_events')).rowCount
    const first = await scan('a', async () => page(1, 2, 'legacy', 'one', 'one'), 1)
    assert.equal(first.status, 'limited')
    assert.equal(first.existing, 2)
    assert.equal(first.inserted, 1)
    assert.equal(await cursor(), 2)
    const legacy = (await pool.query("SELECT * FROM ndr_events WHERE ndr_id='legacy'")).rows[0]
    assert.equal(legacy.reason_code, 'original')
    assert.equal(legacy.attempted_at.getUTCFullYear(), 2025)
    assert.equal(legacy.received_at.getUTCFullYear(), 2025)
    assert.equal(legacy.preferred_language, 'hi')
    assert.equal(legacy.brand, 'synthetic')
    assert(!JSON.stringify(legacy).includes('PRIVATE'))
    await pool.query("UPDATE ndr_events SET status='owned' WHERE ndr_id='one'")
    assert.equal((await scan('a', async () => page(1, null, 'one'), 1, true)).existing, 1)
    assert.equal(await cursor(), 2)
    assert.equal((await scan('a', async () => new Response(null, { status: 401 }))).status, 'failed')
    assert.equal(await cursor(), 2)
    await pool.query('ALTER TABLE ndr_poll_progress ADD CONSTRAINT fail_checkpoint CHECK (next_page <> 3)')
    assert.equal((await scan('a', async () => page(2, 3, 'two'))).status, 'failed')
    assert.equal(await cursor(), 2)
    assert.equal(await count(), 2)
    await pool.query('ALTER TABLE ndr_poll_progress DROP CONSTRAINT fail_checkpoint')
    let overlap = ''
    const resumed = await scan('a', async url => {
      assert.equal(new URL(String(url)).searchParams.get('page'), '2')
      overlap = (await scan('a', async () => page(1, null))).status
      return page(2, null, 'one', 'two')
    })
    assert.equal(overlap, 'busy')
    assert.equal(resumed.inserted, 1)
    assert.equal(resumed.existing, 1)
    assert.equal(await cursor(), 1)
    assert.equal((await scan('b', async () => page(1, null, 'two'))).inserted, 1)
    // A shifted record missed on page two appears on the next full pass.
    const rescan = () => scan('a', async url => new URL(String(url)).searchParams.get('page') === '1'
      ? page(1, 2, 'shifted', 'two') : page(2, null, 'two'))
    assert.equal((await rescan()).inserted, 1)
    assert.equal((await rescan()).existing, 3)
    assert.equal(await count(), 5)
    await pool.query(`UPDATE ndr_poll_progress SET next_page=3,
      scan_started_at=now()-interval '61 minutes' WHERE tenant_id='a'`)
    const restarted = await scan('a', async url => {
      assert.equal(new URL(String(url)).searchParams.get('page'), '1')
      return page(1, null)
    })
    assert.equal(restarted.status, 'complete')
    assert.equal(await cursor(), 1)
    assert.equal(await count(), 5)
    assert.equal((await pool.query("SELECT status FROM ndr_events WHERE ndr_id='one'")).rows[0].status, 'owned')

    // Use a separate synthetic credential and monotonic clock for the long
    // cooldown. No real-time wait or provider access is required.
    let elapsed = 0
    const clocked = createTmsReliability({ now: () => elapsed })
    const paced = (fetch: typeof globalThis.fetch, replay = false) => scanOpenNdrs(pool, {
      tenant: 'cooldown-check', apiKey: 'SYNTHETIC_COOLDOWN', fetch, maxPages: 2,
      replay, reliability: clocked,
    })
    const cooldownCursor = async () => (await pool.query(
      'SELECT next_page FROM ndr_poll_progress WHERE tenant_id=$1', ['cooldown-check'],
    )).rows[0].next_page
    const cooldownCount = async () => (await pool.query(
      'SELECT 1 FROM ndr_events WHERE tenant_id=$1', ['cooldown-check'],
    )).rowCount
    let attempts = 0
    const deferred = await paced(async url => {
      attempts++
      const current = new URL(String(url)).searchParams.get('page')
      return current === '1' ? page(1, 2, 'first') :
        new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
    })
    assert.equal(deferred.status, 'rate_limit')
    assert.equal(deferred.rate_limit_source, 'upstream')
    assert.equal(deferred.retry_after_seconds, 20)
    assert.equal(deferred.resumable, true)
    assert.equal(deferred.inserted, 1)
    assert.equal(attempts, 2)
    assert.equal(await cooldownCursor(), 2)
    assert.equal(await cooldownCount(), 1)
    // A retry before the page budget can cover the enforced cooldown is local
    // admission only. It cannot advance the checkpoint.
    elapsed += 1000
    const blocked = await paced(async () => { attempts++; return page(2, null, 'second') })
    assert.equal(blocked.rate_limit_source, 'upstream')
    assert.equal(blocked.retry_after_seconds, 19)
    assert.equal(attempts, 2)
    assert.equal(await cooldownCursor(), 2)
    assert.equal(await cooldownCount(), 1)
    elapsed += 19000
    const recovered = await paced(async url => {
      assert.equal(new URL(String(url)).searchParams.get('page'), '2')
      return page(2, null, 'first', 'second')
    })
    assert.equal(recovered.status, 'complete')
    assert.equal(recovered.inserted, 1)
    assert.equal(recovered.existing, 1)
    assert.equal(await cooldownCursor(), 1)
    assert.equal(await cooldownCount(), 2)
    const deduplicated = await paced(async () => page(1, null, 'first', 'second'), true)
    assert.equal(deduplicated.inserted, 0)
    assert.equal(deduplicated.existing, 2)
    assert.equal(await cooldownCount(), 2)
  } finally {
    try {
      if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  }
}

testDatabase().then(() => console.log('PostgreSQL ingestion checks passed.')).catch(() => {
  console.error(JSON.stringify({ stage, error: category, variable: 'TEST_DATABASE_URL' }))
  process.exitCode = 1
})
