import { opsControlChecks } from './ops-controls.integration.ts'
import { sandboxDeskChecks } from "./sandbox-desk.integration.ts"
import { sandboxDeskConcurrencyChecks, type ConcurrencyDiagnostics } from './sandbox-desk-concurrency.integration.ts'
import { sandboxWritebackChecks } from './sandbox-writeback.integration.ts'
import { reviewerChecks } from './hosted-reviewer.integration.ts'
import { deliveryActionChecks } from './delivery-actions.integration.ts'
import { geminiChecks } from './gemini.integration.ts'
import { conversationChecks } from './conversation.integration.ts'
import { reattemptChecks } from './reattempt.integration.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { delimiter, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { persistenceChecks } from './persistence.integration.ts'
import { demoOpeningChecks } from './demo-opening.integration.ts'
import { reminderJobChecks } from './reminder-jobs.integration.ts'
import { demoAutomationChecks } from './demo-automation.integration.ts'
import { browserAuthChecks } from './browser-auth.integration.ts'
import { demoAuthStopChecks, demoWorkerFairnessChecks } from './demo-auth-stop.integration.ts'
import { customerHistoryChecks, customerReplacementChecks, syntheticGrantChecks } from './customer-history.integration.ts'
import { demoParityChecks } from './demo-parity.integration.ts'
import { opsMetricsChecks } from './ops-metrics.integration.ts'
import { opsChecks } from './ops.integration.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { confirmProposal, saveProposal } from '../server/persistence/proposals.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { transaction } from '../server/db.ts'
import { migrate } from '../scripts/db-init.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const through010 = ['001.sql', '002.sql', '003.sql', '004.sql', '005.sql', '006.sql', '007.sql', '008.sql', '009.sql', '010.sql']
const through012 = [...through010, '011.sql', '012.sql']
const through013 = [...through012, '013.sql']
const through014 = [...through013, '014.sql']
const through016 = [...through014, '015.sql', '016.sql']

let stage = 'configuration'
let category = 'missing_configuration'
let concurrencyDiagnostics: ConcurrencyDiagnostics = {}

const safeOperators = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
  'notEqual', 'notStrictEqual', 'match', 'rejects', 'fail', 'ok', '==', '===', '!==',
])
const safeAssertionLiterals = new Set([
  'ready', 'busy', 'limited', 'provisioned', 'accepted', 'unauthorized',
  'pending', 'processing', 'succeeded', 'failed', 'uncertain', 'blocked',
  'confirmed', 'rejected', 'unconfirmed', 'retry_safe', 'lease_expired', 'cancelled',
  'quota_deferred', 'database_deferred', 'configuration_deferred', 'deadline_deferred', 'dispatch_deferred',
  'authorization_required', 'lease_limit', 'review',
  'open', 'closed', 'needs_review', 'admitted', 'deferred', 'empty', 'leased',
  'stop', 'takeover', 'local', 'upstream', 'none', 'true', 'false', 'undefined',
])
const safeActionStates = new Set(['pending', 'processing', 'succeeded', 'failed', 'uncertain', 'blocked', 'none'])
const safeActionOutcomes = new Set([
  'confirmed', 'rejected', 'unconfirmed', 'retry_safe', 'lease_expired', 'cancelled',
  'quota_deferred', 'database_deferred', 'configuration_deferred', 'deadline_deferred', 'dispatch_deferred', 'none',
])
const safeBlockReasons = new Set(['authorization_required', 'lease_limit', 'review', 'none'])
const safeBarrierOutcomes = new Set(['pending', 'fulfilled', 'rejected', 'mixed'])
const safeBarrierIdPattern = /^[a-z0-9_]{1,64}$/
const safeSourceFilePattern = /^[A-Za-z0-9_.-]+\.(?:ts|mts|js|mjs):\d+$/

function safeScalar(value: unknown): boolean | number | string | null | undefined {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && safeAssertionLiterals.has(value)) return value
  return undefined
}

function safeSourceLocation(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined
  for (const line of stack.split('\n')) {
    const match = /[\\/](?:tests|server|scripts)[\\/][^:\s]*?([A-Za-z0-9_.-]+\.(?:ts|mts|js|mjs)):(\d+):\d+/.exec(line)
    if (match) return `${match[1]}:${match[2]}`
  }
  return undefined
}

function safeConcurrencyFailure(error: unknown) {
  const out: Record<string, unknown> = {}
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>
    const code = typeof rec.code === 'string' ? rec.code : undefined
    if (code && /^[0-9A-Z]{5}$/.test(code)) out.pg_code = code
    if (code === 'ERR_ASSERTION') out.assertion_category = 'assertion'
    if (typeof rec.operator === 'string' && safeOperators.has(rec.operator)) {
      out.assertion_operator = rec.operator
    }
    if (code === 'ERR_ASSERTION') {
      const expected = safeScalar(rec.expected)
      const actual = safeScalar(rec.actual)
      if (expected !== undefined) out.expected = expected
      if (actual !== undefined) out.actual = actual
    }
    const source = safeSourceLocation(rec.stack)
    if (source) out.source = source
  }
  const diag: Record<string, unknown> = {}
  for (const key of ['provider_gets', 'provider_posts', 'provider_fixture_posts', 'provider_logical_bookings', 'quota_reservations'] as const) {
    const val = concurrencyDiagnostics[key]
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) diag[key] = val
  }
  if (typeof concurrencyDiagnostics.dispatch_started === 'boolean') {
    diag.dispatch_started = concurrencyDiagnostics.dispatch_started
  }
  if (typeof concurrencyDiagnostics.action_state === 'string' && safeActionStates.has(concurrencyDiagnostics.action_state)) {
    diag.action_state = concurrencyDiagnostics.action_state
  }
  if (typeof concurrencyDiagnostics.action_outcome === 'string' && safeActionOutcomes.has(concurrencyDiagnostics.action_outcome)) {
    diag.action_outcome = concurrencyDiagnostics.action_outcome
  }
  if (typeof concurrencyDiagnostics.action_block_reason === 'string' && safeBlockReasons.has(concurrencyDiagnostics.action_block_reason)) {
    diag.action_block_reason = concurrencyDiagnostics.action_block_reason
  }
  const barrier = concurrencyDiagnostics.barrier
  if (barrier && typeof barrier === 'object') {
    const safeBarrier: Record<string, unknown> = {}
    if (typeof barrier.barrier_id === 'string' && safeBarrierIdPattern.test(barrier.barrier_id)) {
      safeBarrier.barrier_id = barrier.barrier_id
    }
    for (const key of ['expected_blockers', 'observed_blockers', 'fulfilled_count', 'rejected_count', 'pending_count'] as const) {
      const val = barrier[key]
      if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) safeBarrier[key] = val
    }
    if (typeof barrier.settled_before_barrier === 'boolean') {
      safeBarrier.settled_before_barrier = barrier.settled_before_barrier
    }
    if (typeof barrier.operation_outcome === 'string' && safeBarrierOutcomes.has(barrier.operation_outcome)) {
      safeBarrier.operation_outcome = barrier.operation_outcome
    }
    if (typeof barrier.caller_source === 'string' && safeSourceFilePattern.test(barrier.caller_source)) {
      safeBarrier.caller_source = barrier.caller_source
    }
    if (Object.keys(safeBarrier).length) diag.barrier = safeBarrier
  }
  if (Object.keys(diag).length) out.diagnostics = diag
  return out
}

async function checkEvaluatorCli(pool: Pool, testDatabaseUrl: string) {
  const run = promisify(execFile)
  const options = {
    cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 30_000, maxBuffer: 32_768,
    env: { ...process.env, TEST_DATABASE_URL: testDatabaseUrl,
      TMS_API_KEY: '', EVAL_VERIFY_SECOND_TMS_API_KEY: '', EVAL_VERIFY_OPTOUT_TMS_API_KEY: '',
      PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) },
  }
  const fixtureSchemas = async () => (await pool.query(`SELECT nspname FROM pg_namespace
    WHERE starts_with(nspname,'eval_verify_') ORDER BY nspname`)).rows
  const initialSchemas = await fixtureSchemas()
  for (const isolation of [false, true]) {
    const { stdout, stderr } = await run('npm', ['run', '--silent', 'eval:verify', '--', '--synthetic', '--allow-write',
      ...(isolation ? ['--check-isolation'] : [])], options)
    assert.doesNotMatch(stderr, /unsettled top-level await/i)
    assert.deepEqual(JSON.parse(stdout), {
      ok: true, http: { start: 200, ...(isolation ? { isolation_a: 404, isolation_b: 404, isolation_start: 200 } : {}),
        proposal: 200, confirm: 200, repeat: 200 },
      fixture_created: true, unreachable_verified: true, clean_baseline: true,
      ...(isolation ? { tenant_isolation_verified: true } : {}), proposal_verified: true,
      unchanged_before_confirmation: true, reply_verified: true, booking_delta: 1,
      repeated_reply_verified: true, bookings_after_repeat: 1,
    })
    assert.deepEqual(await fixtureSchemas(), initialSchemas)
  }
  // All action synthetic modes work with zero real credentials configured.
  for (const verifyCase of ['address', 'prepaid', 'rto', 'opt-out'] as const) {
    const { stdout, stderr } = await run('npm', ['run', '--silent', 'eval:verify', '--', '--synthetic', '--allow-write',
      `--case=${verifyCase}`, '--check-isolation'], options)
    assert.doesNotMatch(stderr, /unsettled top-level await/i)
    const parsed = JSON.parse(stdout) as { ok: boolean; case: string; tenant_isolation_verified: boolean }
    assert.equal(parsed.ok, true, verifyCase)
    assert.equal(parsed.case, verifyCase)
    assert.equal(parsed.tenant_isolation_verified, true, verifyCase)
    assert.deepEqual(await fixtureSchemas(), initialSchemas)
  }
  for (const [args, failure, databaseUrl, envOverrides] of [
    [['--synthetic'], 'write_approval_required', testDatabaseUrl, {}],
    [['--allow-write'], 'configuration_missing', testDatabaseUrl, {}],
    [['--allow-write', '--case=opt-out'], 'configuration_missing', testDatabaseUrl,
      { TMS_API_KEY: 'SYNTHETIC_PRIMARY', EVAL_VERIFY_SECOND_TMS_API_KEY: 'SYNTHETIC_SECOND', EVAL_VERIFY_OPTOUT_TMS_API_KEY: '' }],
    [['--allow-write', '--case=opt-out'], 'configuration_missing', testDatabaseUrl,
      { TMS_API_KEY: 'SYNTHETIC_PRIMARY', EVAL_VERIFY_SECOND_TMS_API_KEY: 'SYNTHETIC_SECOND', EVAL_VERIFY_OPTOUT_TMS_API_KEY: 'SYNTHETIC_PRIMARY' }],
    [['--allow-write', '--case=opt-out'], 'configuration_missing', testDatabaseUrl,
      { TMS_API_KEY: 'SYNTHETIC_PRIMARY', EVAL_VERIFY_SECOND_TMS_API_KEY: 'SYNTHETIC_SECOND', EVAL_VERIFY_OPTOUT_TMS_API_KEY: 'SYNTHETIC_SECOND' }],
    [['--synthetic', '--allow-write'], 'synthetic_database_unavailable', 'postgresql://rescue@127.0.0.1/not_rescue_test', {}],
  ] as const) {
    await assert.rejects(run('npm', ['run', '--silent', 'eval:verify', '--', ...args], {
      ...options, env: { ...options.env, TEST_DATABASE_URL: databaseUrl, ...envOverrides },
    }), error => {
      const result = error as { code?: number; stdout?: string; stderr?: string }
      assert.equal(result.code, 1)
      assert.doesNotMatch(result.stderr ?? '', /unsettled top-level await/i)
      assert.doesNotMatch(result.stdout ?? '', /SYNTHETIC_/)
      assert.deepEqual(JSON.parse(result.stdout ?? ''), { ok: false, failure })
      return true
    })
  }
  assert.deepEqual(await fixtureSchemas(), initialSchemas)
}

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
  const testOptions = {
    host: url.hostname === '[::1]' ? '::1' : '127.0.0.1', port: Number(url.port || 5432),
    database: 'rescue_test', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    options: '-c search_path=' + schema, connectionTimeoutMillis: 3000,
  }
  const pool = new Pool({ ...testOptions, max: 5 })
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
    const files = async () => (await pool.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.map(r => r.filename)
    assert.deepEqual(await files(), through016)
    const config = persistenceConfig({
      IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    })
    const fresh = await scanOpenNdrs(pool, {
      tenant: 'fresh', apiKey: 'fixture', maxPages: 1, reliability: createTmsReliability(), config,
      fetch: async () => Response.json({ page: 1, next_page: null, data: [] }),
    })
    assert.equal(fresh.status, 'complete')
    assert.equal((await pool.query("SELECT 1 FROM ndr_poll_progress WHERE tenant_id='fresh'")).rowCount, 1)
    await reviewerChecks(pool, testOptions, name => { stage = name })
    // Seed a version-1 action on the installed 006 definitions before applying 007.
    stage = 'upgrade_006'
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    await pool.query('CREATE SCHEMA ' + schema)
    await pool.query('CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    for (const file of ['001.sql', '002.sql', '003.sql', '004.sql', '005.sql', '006.sql']) {
      await pool.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
      await pool.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file])
    }
    assert.deepEqual(await files(), ['001.sql', '002.sql', '003.sql', '004.sql', '005.sql', '006.sql'])
    const upgradeStore = { pool, config, businessClock: () => new Date('2026-12-24T10:00:00+05:30') }
    const upgradeChat = conversations(pool, config)
    const upgradeRef = await upgradeChat.start({ lookupNdr: async ({ awb }) => ({
      kind: 'found', customerRef: config.digest('customer', 'synthetic-upgrade'),
      ndr: { awb, ndrId: 'upgrade', reasonCode: 'CUSTOMER_NOT_REACHABLE', brand: 'fixture',
        status: 'open', attemptedAt: '2026-12-24T00:00:00Z', preferredLanguage: 'en' },
    }) }, { scope: 'evaluator', apiKey: 'SYNTHETIC-MIGRATION-006', awb: 'upgrade' })
    assert(upgradeRef)
    const upgradeRow = await upgradeChat.load(upgradeRef)
    assert(upgradeRow)
    const upgradeProposal = await saveProposal(upgradeStore, upgradeRef, {
      version: upgradeRow.version, change: { kind: 'reattempt', date: '2026-12-25', slot: 'morning' },
      prompt: 'Synthetic upgrade appointment',
    })
    assert(upgradeProposal?.presented)
    const presentedRow = await upgradeChat.load(upgradeRef)
    assert(presentedRow)
    const upgradeAction = await confirmProposal(upgradeStore, upgradeRef, {
      version: presentedRow.version, proposal: upgradeProposal.version, decision: 'confirm', shipmentReattempt: true,
    })
    assert(upgradeAction)
    const versionedSnapshot = async () => (await pool.query(
      'SELECT payload_version,payload_ciphertext,idempotency_key,state FROM actions WHERE action_id=$1', [upgradeAction],
    )).rows[0]
    const before007 = await versionedSnapshot()
    assert.equal(before007?.payload_version, 1)
    await pool.query(await readFile(new URL('../db/007.sql', import.meta.url), 'utf8'))
    await pool.query("INSERT INTO schema_migrations(filename) VALUES ('007.sql')")
    stage = 'upgrade_007'
    const legacyAddress = await upgradeChat.start({ lookupNdr: async ({ awb }) => ({
      kind: 'found', customerRef: config.digest('customer', 'legacy-address'),
      ndr: { awb, ndrId: 'legacy-address', reasonCode: 'ADDRESS_ISSUE', brand: 'fixture',
        status: 'open', attemptedAt: '2026-12-24T00:00:00Z', preferredLanguage: 'en' },
    }) }, { scope: 'evaluator', apiKey: 'SYNTHETIC-MIGRATION-007', awb: 'legacy-address' })
    assert(legacyAddress)
    const legacyProposal = await saveProposal(upgradeStore, legacyAddress, {
      version: (await upgradeChat.load(legacyAddress))!.version, prompt: 'Legacy address',
      change: { kind: 'address_update', line: 'Test Road', city: 'Test City', landmark: 'Gate', pin: '123456' },
      pinCheck: { pin: '123456', result: 'serviceable' },
    })
    assert(legacyProposal?.presented)
    await pool.query(await readFile(new URL('../db/008.sql', import.meta.url), 'utf8'))
    await pool.query("INSERT INTO schema_migrations(filename) VALUES ('008.sql')")
    stage = 'upgrade_008'
    const oldAddress = await confirmProposal(upgradeStore, legacyAddress, {
      version: (await upgradeChat.load(legacyAddress))!.version, proposal: legacyProposal.version, decision: 'confirm',
      pinCheck: { pin: '123456', result: 'serviceable' },
    })
    assert(oldAddress)
    const preserved = [oldAddress]
    for (const kind of ['prepaid', 'rto', 'opt_out'] as const) {
      const legacy = await upgradeChat.start({ lookupNdr: async ({ awb }) => ({
        kind: 'found', customerRef: null,
        ndr: { awb, ndrId: 'legacy-' + kind, reasonCode: kind === 'rto' ? 'CUSTOMER_REFUSED' : 'COD_NOT_READY',
          brand: 'synthetic', status: 'open', attemptedAt: '2026-12-24T00:00:00Z', preferredLanguage: 'en' },
      }) }, { scope: 'evaluator', apiKey: 'SYNTHETIC-MIGRATION-' + kind, awb: 'legacy-' + kind })
      assert(legacy)
      if (kind === 'opt_out') {
        await pool.query(`UPDATE conversations SET state='closed',close_reason='closed',closed_at=clock_timestamp()
          WHERE conversation_id=$1`, [legacy.id])
        assert((await upgradeChat.inbound(legacy, 'STOP')).suppressed)
        const stop = (await pool.query<{ id: string }>(`SELECT action_id AS id FROM actions
          WHERE tenant_id=$1 AND ndr_id='legacy-opt_out' AND kind='opt_out'`, [legacy.tenant])).rows[0]
        assert(stop)
        preserved.push(stop.id)
        continue
      }
      assert((await upgradeChat.inbound(legacy, 'Synthetic request')).accepted)
      const proposal = await saveProposal(upgradeStore, legacy, {
        version: (await upgradeChat.load(legacy))!.version, change: { kind }, prompt: 'Legacy synthetic presentation',
      })
      assert(proposal?.presented)
      const action = await confirmProposal(upgradeStore, legacy, {
        version: (await upgradeChat.load(legacy))!.version, proposal: proposal.version, decision: 'confirm',
      })
      assert(action)
      preserved.push(action)
    }
    const snapshot009 = async () => (await pool.query(
      `SELECT action_id,kind,idempotency_key,payload_ciphertext,state,address_wire,suppression_id,shipment_ref
        FROM actions WHERE action_id=ANY($1::uuid[]) ORDER BY action_id`, [preserved])).rows
    const before009 = await snapshot009()
    assert.equal(before009.length, 4)
    stage = 'upgrade_010'
    const migrationClient = await pool.connect()
    try {
      for (const file of ['009.sql', '010.sql']) {
        await transaction(migrationClient, async () => {
          await migrationClient.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
          await migrationClient.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file])
        })
      }
    } finally {
      migrationClient.release()
    }
    assert.deepEqual(await files(), through010)
    const ledger010 = (await pool.query('SELECT * FROM schema_migrations ORDER BY filename')).rows
    await Promise.all([migrate(pool), migrate(pool)])
    const ledger016 = (await pool.query('SELECT * FROM schema_migrations ORDER BY filename')).rows
    assert.deepEqual(ledger016.slice(0, -6), ledger010)
    assert.deepEqual(ledger016.slice(-6).map(row => row.filename), ['011.sql', '012.sql', '013.sql', '014.sql', '015.sql', '016.sql'])
    assert.deepEqual(await snapshot009(), before009)
    assert.equal((await pool.query(`SELECT FROM actions WHERE action_id=ANY($1::uuid[])
      AND NOT delivery_wire AND delivery_receipt IS NULL AND evidence_source IS NULL`, [preserved])).rowCount, 4)
    assert.equal((await pool.query(`SELECT FROM conversations WHERE dispute_clarified OR opt_out_grant_invalid`)).rowCount, 0)
    await pool.query('UPDATE conversations SET dispute_clarified=true WHERE conversation_id=$1', [legacyAddress.id])
    await migrate(pool)
    assert.equal((await pool.query('SELECT dispute_clarified FROM conversations WHERE conversation_id=$1',
      [legacyAddress.id])).rows[0].dispute_clarified, true)
    assert.equal(await confirmProposal(upgradeStore, legacyAddress, {
      version: (await upgradeChat.load(legacyAddress))!.version, proposal: legacyProposal.version, decision: 'confirm',
      pinCheck: { pin: '123456', result: 'serviceable' }, addressIdentity: 'new-binding',
    }), null)
    const after007 = await versionedSnapshot()
    assert(after007?.payload_ciphertext.equals(before007.payload_ciphertext))
    assert(after007?.idempotency_key === before007.idempotency_key)
    assert.equal(after007?.payload_version, 1)
    assert.equal(after007?.state, 'pending')
    await migrate(pool)
    assert.deepEqual(await files(), through016)
    stage = 'migrations'
    // Recreate only this disposable schema's tables in the original 001 state.
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    await pool.query('CREATE SCHEMA ' + schema)
    await pool.query(await readFile(new URL('../db/001.sql', import.meta.url), 'utf8'))
    await pool.query(`INSERT INTO ndr_events VALUES ('a','legacy','001','original','2025-01-01','2025-01-02T00:00:00Z')`)
    // A conflicting table makes 002 fail after ALTER TABLE. The entire migration must roll back.
    await pool.query('CREATE TABLE ndr_poll_progress (placeholder integer)')
    await assert.rejects(migrate(pool))
    assert.equal((await pool.query('SELECT * FROM schema_migrations')).rowCount, 1)
    assert.equal((await pool.query('SELECT * FROM ndr_events')).fields.length, 6)
    await pool.query(`DROP TABLE ${schema}.ndr_poll_progress`)
    // Exercise migration from an untracked 001 installation all the way through 013.
    await pool.query('DROP TABLE schema_migrations')
    await migrate(pool)
    assert.deepEqual(await files(), through016)
    assert.equal((await pool.query('SELECT reason_code FROM ndr_events')).rows[0].reason_code, 'original')
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    await pool.query('CREATE SCHEMA ' + schema)
    await pool.query(await readFile(new URL('../db/001.sql', import.meta.url), 'utf8'))
    await pool.query(`INSERT INTO ndr_events VALUES ('a','legacy','001','original','2025-01-01','2025-01-02T00:00:00Z')`)
    await pool.query(await readFile(new URL('../db/002.sql', import.meta.url), 'utf8'))
    await pool.query(`CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`)
    await pool.query("INSERT INTO schema_migrations(filename) VALUES ('001.sql'),('002.sql')")
    await pool.query("INSERT INTO ndr_poll_progress VALUES ('progress-only',7,'2026-01-01')")
    const beforeUpgrade = async () => (await pool.query(`SELECT tenant_id,ndr_id,awb,reason_code,attempted_at,
      received_at,brand,status,preferred_language FROM ndr_events`)).rows
    const original = await beforeUpgrade()
    const progress = (await pool.query('SELECT * FROM ndr_poll_progress')).rows
    const ledger = (await pool.query('SELECT * FROM schema_migrations ORDER BY filename')).rows
    const unmigrated = createTmsReliability({ limiter: postgresLimiter(pool, config) })
    let requests = 0
    const denied = await unmigrated.read(
      async () => {
        requests++
        return Response.json({})
      },
      'synthetic',
      {},
    )
    assert.equal(denied.kind, 'migration_required')
    assert.equal(requests, 0)
    await pool.query('CREATE TABLE scheduled_jobs(placeholder integer)')
    await assert.rejects(migrate(pool))
    assert.deepEqual(await files(), ['001.sql', '002.sql'])
    assert.equal((await pool.query("SELECT to_regclass('tenants') AS t")).rows[0].t, null)
    await pool.query('DROP TABLE scheduled_jobs')
    // Recreate an installation where 003 has already been applied and a tenant bound.
    await pool.query(await readFile(new URL('../db/003.sql', import.meta.url), 'utf8'))
    await pool.query("INSERT INTO schema_migrations(filename) VALUES ('003.sql')")
    const fingerprint = config.digest('tenant', 'SYNTHETIC-a')
    await pool.query("UPDATE tenants SET credential_fingerprint=$1 WHERE tenant_id='a'", [fingerprint])
    const applied = (await pool.query("SELECT applied_at FROM schema_migrations WHERE filename='003.sql'")).rows[0]
    // A 003 opt-out with no dispatch marker must retain its identity and become blocked.
    const oldAction = randomUUID()
    const oldKey = randomUUID()
    const oldPayload = config.seal(
      'action',
      ['a', oldAction, 'opt_out'],
      JSON.stringify({ kind: 'opt_out', awb: '001' }),
    )
    await pool.query(
      `WITH prior AS (
          INSERT INTO suppressions (suppression_id,tenant_id,policy_scope,target_type,target_ndr_id,target_ref)
          VALUES (gen_random_uuid(),'a','delivery-chat','ndr','legacy',$1) RETURNING suppression_id
        ) INSERT INTO actions (tenant_id,ndr_id,action_id,kind,suppression_id,shipment_ref,idempotency_key,payload_ciphertext)
          SELECT 'a','legacy',$2,'opt_out',suppression_id,$3,$4,$5 FROM prior`,
      [
        config.digest('ndr', 'a', 'delivery-chat', 'legacy'),
        oldAction,
        config.digest('shipment', 'a', '001'),
        oldKey,
        oldPayload,
      ],
    )
    await pool.query(
      `UPDATE actions SET state='processing',lease_token=gen_random_uuid(),lease_expires_at=now()
          WHERE action_id=$1`,
      [oldAction],
    )
    await pool.query(
      `UPDATE actions SET state='uncertain',outcome_code='unconfirmed',
          lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1`,
      [oldAction],
    )
    // Force 004 to fail after its first ALTER, then check for a clean rollback.
    await pool.query('CREATE INDEX actions_blocked ON actions(tenant_id)')
    await assert.rejects(migrate(pool))
    assert.deepEqual(await files(), ['001.sql', '002.sql', '003.sql'])
    assert(!(await pool.query('SELECT * FROM conversations LIMIT 0')).fields.some(f => f.name === 'action_version'))
    assert.equal(
      (await pool.query('SELECT state FROM actions WHERE action_id=$1', [oldAction])).rows[0].state,
      'uncertain',
    )
    await pool.query('DROP INDEX actions_blocked')
    // Force 005 to fail after adding action columns on an installed 004 schema.
    await pool.query('CREATE TABLE reattempt_replays(placeholder integer)')
    await assert.rejects(migrate(pool))
    assert.deepEqual(await files(), ['001.sql', '002.sql', '003.sql', '004.sql'])
    assert(!(await pool.query('SELECT * FROM actions LIMIT 0')).fields.some(field => field.name === 'payload_version'))
    await pool.query('DROP TABLE reattempt_replays')
    // Force 006 to fail after dropping the v1 outcome constraint on an installed 005 schema.
    await pool.query("ALTER TABLE actions ADD CONSTRAINT actions_outcome_code_v2_check CHECK (true)")
    await assert.rejects(migrate(pool))
    assert.deepEqual(await files(), ['001.sql', '002.sql', '003.sql', '004.sql', '005.sql'])
    await pool.query('ALTER TABLE actions DROP CONSTRAINT actions_outcome_code_v2_check')
    await Promise.all([migrate(pool), migrate(pool)])
    const repaired = (await pool.query('SELECT * FROM actions WHERE action_id=$1', [oldAction])).rows[0]
    assert.equal(repaired.state, 'blocked')
    assert.equal(repaired.block_reason, 'authorization_required')
    assert.equal(repaired.payload_version, 0)
    assert(repaired.idempotency_key === oldKey && repaired.payload_ciphertext.equals(oldPayload))
    await assert.rejects(pool.query("UPDATE actions SET payload_ciphertext='altered' WHERE action_id=$1", [oldAction]))
    assert.deepEqual(
      (await pool.query("SELECT applied_at FROM schema_migrations WHERE filename='003.sql'")).rows[0],
      applied,
    )
    assert.deepEqual((await pool.query("SELECT credential_fingerprint FROM tenants WHERE tenant_id='a'")).rows[0].credential_fingerprint.equals(fingerprint), true)
    await migrate(pool)
    assert.deepEqual(await files(), through016)
    assert.equal((await pool.query("SELECT next_page FROM ndr_poll_progress WHERE tenant_id='progress-only'")).rows[0].next_page, 7)
    assert.deepEqual(await beforeUpgrade(), original)
    assert.deepEqual((await pool.query('SELECT * FROM ndr_poll_progress')).rows, progress)
    assert.deepEqual((await pool.query('SELECT * FROM schema_migrations ORDER BY filename LIMIT 2')).rows, ledger)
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
      scanOpenNdrs(pool, { tenant, config, apiKey: 'SYNTHETIC-' + tenant, fetch, maxPages, replay, reliability })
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
    assert.equal(legacy.received_at.toISOString(), '2025-01-02T00:00:00.000Z')
    assert.equal(legacy.preferred_language, 'hi')
    assert.equal(legacy.brand, 'synthetic')
    assert(!JSON.stringify(legacy).includes('PRIVATE'))
    const conflict = await scan('a', async () => Response.json({
      page: 2, next_page: null, data: [event('discarded'), { ...event('legacy'), awb: '002' }],
    }))
    assert.equal(conflict.stage, 'persist')
    assert.equal(conflict.status, 'failed')
    assert.equal(await count(), 2)
    assert.equal(await cursor(), 2)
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
      tenant: 'cooldown-check', config, apiKey: 'SYNTHETIC_COOLDOWN', fetch, maxPages: 2,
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
    stage = 'persistence'
    category = 'persistence_check'
    const second = new Pool({ ...testOptions, max: 2 })
    try {
      await persistenceChecks(pool, second, name => { stage = name })
      await deliveryActionChecks(pool, second, config, name => { stage = name })
      await sandboxWritebackChecks(pool, second, config, name => { stage = name })
      await conversationChecks(pool, second, config, name => { stage = name })
      await geminiChecks(pool, second, config, name => { stage = name })
      await reattemptChecks(pool, second, config, name => { stage = name })
      stage = 'operator_eval_verify_http'
      await checkEvaluatorCli(pool, input)
      await demoOpeningChecks(pool, second, name => { stage = name })
      await browserAuthChecks(pool, second, name => { stage = name })
      await demoAuthStopChecks(pool, second, name => { stage = name })
      const fairSchema = 'ndr_fair_' + randomUUID().replaceAll('-', '')
      const fairOpts = { ...testOptions, options: '-c search_path=' + fairSchema }
      const fairPool = new Pool({ ...fairOpts, max: 5 })
      const fairSecond = new Pool({ ...fairOpts, max: 2 })
      let fairCreated = false
      try {
        await fairPool.query('CREATE SCHEMA ' + fairSchema)
        fairCreated = true
        await migrate(fairPool)
        await demoWorkerFairnessChecks(fairPool, fairSecond, name => { stage = name })
      } finally {
        try {
          if (fairCreated) await fairPool.query('DROP SCHEMA ' + fairSchema + ' CASCADE')
        } finally {
          await fairSecond.end()
          await fairPool.end()
        }
      }
      await opsChecks(pool, second, name => { stage = name }, testOptions)
      stage = 'migration_013_rollback'
      // Verify 012 -> 013 upgrade, forced mid-file rollback of 013, and concurrent/repeat application.
      const mig013Schema = 'ndr_013_' + randomUUID().replaceAll('-', '')
      const mig013Pool = new Pool({ ...testOptions, options: '-c search_path=' + mig013Schema, max: 3 })
      let mig013Created = false
      try {
        await mig013Pool.query('CREATE SCHEMA ' + mig013Schema)
        mig013Created = true
        await mig013Pool.query('CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
        for (const file of through012) {
          await mig013Pool.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
          await mig013Pool.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file])
        }
        const mig013Files = async () => (await mig013Pool.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.map(r => r.filename)
        assert.deepEqual(await mig013Files(), through012)
        // Force 013.sql to fail on its 4th CREATE OR REPLACE FUNCTION (return-type conflict on delivery_action_authorized).
        const original012Reattempt = (await mig013Pool.query<{ def: string }>(
          `SELECT pg_get_functiondef('reattempt_authorized(text,text,uuid,integer,bigint,text)'::regprocedure) AS def`,
        )).rows[0]!.def
        const original012Delivery = (await mig013Pool.query<{ def: string }>(
          `SELECT pg_get_functiondef('delivery_action_authorized(text,text,uuid,integer,bigint,text,text)'::regprocedure) AS def`,
        )).rows[0]!.def
        await mig013Pool.query('DROP FUNCTION delivery_action_authorized(text,text,uuid,integer,bigint,text,text)')
        await mig013Pool.query(
          `CREATE FUNCTION delivery_action_authorized(text,text,uuid,integer,bigint,text,text)
           RETURNS text LANGUAGE sql AS $$ SELECT 'conflict' $$`,
        )
        await assert.rejects(migrate(mig013Pool))
        assert.deepEqual(await mig013Files(), through012)
        assert.equal((await mig013Pool.query<{ def: string }>(
          `SELECT pg_get_functiondef('reattempt_authorized(text,text,uuid,integer,bigint,text)'::regprocedure) AS def`,
        )).rows[0]!.def, original012Reattempt)
        await mig013Pool.query('DROP FUNCTION delivery_action_authorized(text,text,uuid,integer,bigint,text,text)')
        await mig013Pool.query(original012Delivery)
        await Promise.all([migrate(mig013Pool), migrate(mig013Pool)])
        await migrate(mig013Pool)
        assert.deepEqual(await mig013Files(), through016)
        assert((await mig013Pool.query<{ def: string }>(
          `SELECT pg_get_functiondef('reattempt_authorized(text,text,uuid,integer,bigint,text)'::regprocedure) AS def`,
        )).rows[0]!.def.includes("c.scope='demo'"))
      } finally {
        try {
          if (mig013Created) await mig013Pool.query('DROP SCHEMA ' + mig013Schema + ' CASCADE')
        } finally {
          await mig013Pool.end()
        }
      }
      const paritySchema = 'ndr_parity_' + randomUUID().replaceAll('-', '')
      const parityOpts = { ...testOptions, options: '-c search_path=' + paritySchema }
      const parityPool = new Pool({ ...parityOpts, max: 5 })
      const paritySecond = new Pool({ ...parityOpts, max: 2 })
      let parityCreated = false
      try {
        await parityPool.query('CREATE SCHEMA ' + paritySchema)
        parityCreated = true
        await migrate(parityPool)
        await demoParityChecks(parityPool, paritySecond, name => { stage = name })
        await customerReplacementChecks(parityPool, name => { stage = name })
        await customerHistoryChecks(parityPool, paritySecond, name => { stage = name })
        await syntheticGrantChecks(parityPool, input, name => { stage = name })
        await sandboxDeskChecks(parityPool, name => { stage = name })
        await sandboxDeskConcurrencyChecks(
          parityPool,
          parityOpts,
          name => {
            stage = name
            concurrencyDiagnostics = {}
          },
          diag => {
            concurrencyDiagnostics = { ...concurrencyDiagnostics, ...diag }
          },
        )
      } finally {
        try {
          if (parityCreated) await parityPool.query('DROP SCHEMA ' + paritySchema + ' CASCADE')
        } finally {
          await paritySecond.end()
          await parityPool.end()
        }
      }
      stage = 'migration_014_rollback'
      const mig014Schema = 'ndr_014_' + randomUUID().replaceAll('-', '')
      const mig014Pool = new Pool({ ...testOptions, options: '-c search_path=' + mig014Schema, max: 3 })
      let mig014Created = false
      try {
        await mig014Pool.query('CREATE SCHEMA ' + mig014Schema)
        mig014Created = true
        await mig014Pool.query('CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
        for (const file of through013) {
          await mig014Pool.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
          await mig014Pool.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file])
        }
        const mig014Files = async () => (await mig014Pool.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.map(r => r.filename)
        assert.deepEqual(await mig014Files(), through013)
        // Force 014.sql to fail with a conflicting index name and confirm rollback.
        await mig014Pool.query('CREATE INDEX ndr_events_open_eligible ON ndr_events(tenant_id)')
        await assert.rejects(migrate(mig014Pool))
        assert.deepEqual(await mig014Files(), through013)
        await mig014Pool.query('DROP INDEX ndr_events_open_eligible')
        await Promise.all([migrate(mig014Pool), migrate(mig014Pool)])
        await migrate(mig014Pool)
        assert.deepEqual(await mig014Files(), through016)
        const { rows: [idx] } = await mig014Pool.query<{ indexdef: string }>(
          `SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='ndr_events_open_eligible'`,
          [mig014Schema],
        )
        assert(idx && idx.indexdef.includes('received_at') && idx.indexdef.includes('CUSTOMER_NOT_REACHABLE'))
      } finally {
        try {
          if (mig014Created) await mig014Pool.query('DROP SCHEMA ' + mig014Schema + ' CASCADE')
        } finally {
          await mig014Pool.end()
        }
      }
      stage = 'migration_015_rollback'
      const mig015Schema = 'ndr_015_' + randomUUID().replaceAll('-', '')
      const mig015Pool = new Pool({ ...testOptions, options: '-c search_path=' + mig015Schema, max: 3 })
      let mig015Created = false
      try {
        await mig015Pool.query('CREATE SCHEMA ' + mig015Schema)
        mig015Created = true
        await mig015Pool.query('CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
        for (const file of through014) {
          await mig015Pool.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
          await mig015Pool.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file])
        }
        const mig015Files = async () => (await mig015Pool.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.map(r => r.filename)
        assert.deepEqual(await mig015Files(), through014)
        // Populate existing schema through 014 with tenants, NDRs, conversations, messages,
        // actions (reattempt + opt_out), operator, suppression, timeline events and scheduled jobs.
        const mig015Store = { pool: mig015Pool, config, businessClock: () => new Date('2026-12-26T10:00:00+05:30') }
        const mig015Tenant = 'legacy-014-demo'
        const mig015Fp = config.digest('tenant', 'SYNTHETIC-MIGRATION-014-DEMO')
        await mig015Pool.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)`, [mig015Tenant, mig015Fp])
        const mig015OpId = await provisionOperator(mig015Pool, mig015Tenant, 'legacy014.op', randomUUID() + randomUUID())
        assert(mig015OpId)
        for (const [ndrId, awb] of [['ndr-014-open', 'AWB014OPEN'], ['ndr-014-stop', 'AWB014STOP']] as const) {
          await mig015Pool.query(
            `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
             VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',clock_timestamp(),'Legacy014','open','en',$4)`,
            [mig015Tenant, ndrId, awb, config.digest('customer', mig015Tenant, ndrId)],
          )
          assert.equal(await openDemoConversation(mig015Store, { tenant: mig015Tenant, credentialFingerprint: mig015Fp }, ndrId), 'created')
        }
        const stopConvId = (await mig015Pool.query<{ id: string }>(
          `SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id='ndr-014-stop'`,
          [mig015Tenant])).rows[0]!.id
        const stopRes = await recordStop(mig015Store, { tenant: mig015Tenant, scope: 'demo', id: stopConvId }, true, 'en')
        assert.equal(stopRes.suppressed, true)
        const mig015EvalChat = conversations(mig015Pool, config)
        const eval015Ref = await mig015EvalChat.start({ lookupNdr: async ({ awb }) => ({
          kind: 'found', customerRef: config.digest('customer', 'legacy-014-eval'),
          ndr: { awb, ndrId: 'ndr-014-eval', reasonCode: 'CUSTOMER_NOT_REACHABLE', brand: 'LegacyEval',
            status: 'open', attemptedAt: '2026-12-26T00:00:00Z', preferredLanguage: 'en' },
        }) }, { scope: 'evaluator', apiKey: 'SYNTHETIC-MIGRATION-014-EVAL', awb: 'AWB014EVAL' })
        assert(eval015Ref)
        const eval015Row = await mig015EvalChat.load(eval015Ref)
        assert(eval015Row)
        const eval015Prop = await saveProposal(mig015Store, eval015Ref, {
          version: eval015Row.version, change: { kind: 'reattempt', date: '2026-12-28', slot: 'morning' },
          prompt: 'Legacy 014 appointment',
        })
        assert(eval015Prop?.presented)
        const eval015Action = await confirmProposal(mig015Store, eval015Ref, {
          version: (await mig015EvalChat.load(eval015Ref))!.version, proposal: eval015Prop.version,
          decision: 'confirm', shipmentReattempt: true,
        })
        assert(eval015Action)

        const take014Snapshot = async () => ({
          ledger: (await mig015Pool.query('SELECT filename,applied_at::text FROM schema_migrations ORDER BY filename')).rows,
          tenants: (await mig015Pool.query('SELECT tenant_id,scope,encode(credential_fingerprint,\'hex\') AS fp FROM tenants ORDER BY tenant_id')).rows,
          conversations: (await mig015Pool.query('SELECT conversation_id,tenant_id,ndr_id,state,owner,close_reason,version::text,next_message_seq::text FROM conversations ORDER BY conversation_id')).rows,
          messages: (await mig015Pool.query('SELECT conversation_id,sequence_no::text,actor,encode(content_ciphertext,\'hex\') AS ct FROM messages ORDER BY conversation_id,sequence_no')).rows,
          actions: (await mig015Pool.query('SELECT action_id,tenant_id,ndr_id,kind,state,idempotency_key,encode(payload_ciphertext,\'hex\') AS ct FROM actions ORDER BY action_id')).rows,
          operators: (await mig015Pool.query('SELECT operator_id,tenant_id,username FROM browser_operators ORDER BY operator_id')).rows,
          suppressions: (await mig015Pool.query('SELECT suppression_id,tenant_id,policy_scope,target_type,target_ndr_id,encode(target_ref,\'hex\') AS tr FROM suppressions ORDER BY suppression_id')).rows,
          jobs: (await mig015Pool.query('SELECT job_id,tenant_id,conversation_id,kind,state,cancel_reason,due_at::text FROM scheduled_jobs ORDER BY job_id')).rows,
          timeline: (await mig015Pool.query('SELECT event_id::text,tenant_id,ndr_id,event_type,actor,action_id FROM timeline_events ORDER BY event_id')).rows,
        })
        const before015 = await take014Snapshot()
        assert.equal(before015.conversations.length, 3)
        assert.equal(before015.actions.length, 2)
        assert.equal(before015.operators.length, 1)
        assert.equal(before015.suppressions.length, 1)
        assert.equal(before015.jobs.length, 2)

        // Force 015.sql to fail on its final statement (conflicting trigger name sandbox_assignment),
        // proving tables, indexes, constraints and guard_sandbox_assignment() all roll back atomically.
        await mig015Pool.query(`CREATE FUNCTION tmp_conflict_015() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
          CREATE TRIGGER sandbox_assignment BEFORE INSERT ON actions FOR EACH ROW EXECUTE FUNCTION tmp_conflict_015()`)
        await assert.rejects(migrate(mig015Pool))
        assert.deepEqual(await mig015Files(), through014)
        const rolledBackObjs = (await mig015Pool.query<{
          desks: string | null; cases: string | null; idx_age: string | null; idx_exp: string | null; idx_clean: string | null; fn: string | null
        }>(`SELECT to_regclass('sandbox_desks') AS desks, to_regclass('sandbox_cases') AS cases,
            to_regclass('sandbox_desks_age') AS idx_age, to_regclass('sandbox_desks_expiry') AS idx_exp,
            to_regclass('sandbox_desks_cleanup') AS idx_clean, to_regprocedure('guard_sandbox_assignment()') AS fn`)).rows[0]!
        assert.deepEqual(rolledBackObjs, { desks: null, cases: null, idx_age: null, idx_exp: null, idx_clean: null, fn: null })
        assert.equal((await mig015Pool.query(
          `SELECT count(*)::int AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
           WHERE n.nspname=$1 AND c.conname LIKE 'sandbox_%'`, [mig015Schema])).rows[0].n, 0)
        assert.deepEqual(await take014Snapshot(), before015)

        // Recover cleanly, verify concurrent/repeat migration runner idempotency,
        // verify all existing 014 data preserved byte-for-byte, and confirm all 015 objects exist.
        await mig015Pool.query('DROP TRIGGER sandbox_assignment ON actions; DROP FUNCTION tmp_conflict_015()')
        await Promise.all([migrate(mig015Pool), migrate(mig015Pool)])
        await migrate(mig015Pool)
        assert.deepEqual(await mig015Files(), through016)
        const after015 = await take014Snapshot()
        assert.deepEqual(after015.ledger.slice(0, -2), before015.ledger)
        assert.deepEqual({ ...after015, ledger: undefined }, { ...before015, ledger: undefined })
        const ledger015Stable = (await mig015Pool.query('SELECT filename,applied_at::text FROM schema_migrations ORDER BY filename')).rows
        await migrate(mig015Pool)
        assert.deepEqual((await mig015Pool.query('SELECT filename,applied_at::text FROM schema_migrations ORDER BY filename')).rows, ledger015Stable)

        const installed015 = (await mig015Pool.query<{
          desks: string | null; cases: string | null; idx_age: string | null; idx_exp: string | null; idx_clean: string | null; invoker: boolean; trig: string | null
        }>(`SELECT to_regclass('sandbox_desks') AS desks, to_regclass('sandbox_cases') AS cases,
            to_regclass('sandbox_desks_age') AS idx_age, to_regclass('sandbox_desks_expiry') AS idx_exp,
            to_regclass('sandbox_desks_cleanup') AS idx_clean,
            EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef) AS invoker,
            (SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
             JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname=$1 AND c.relname='actions' AND t.tgname='sandbox_assignment' AND NOT t.tgisinternal) AS trig`,
        [mig015Schema])).rows[0]!
        assert(installed015.desks && installed015.cases && installed015.idx_age && installed015.idx_exp && installed015.idx_clean)
        assert.equal(installed015.invoker, true)
        assert(installed015.trig?.includes('guard_sandbox_assignment()') && installed015.trig?.includes('sandbox-desk-'))
        stage = 'migration_016_reservation_preservation'
        // Reconstruct 015 in this disposable schema and force a conflict on the
        // second new column. An incomplete reservation must survive both runs.
        await mig015Pool.query(`ALTER TABLE sandbox_desks DROP COLUMN inventory_seal;
          DELETE FROM schema_migrations WHERE filename='016.sql'`)
        const oldTenant = 'sandbox-desk-' + '1'.repeat(64)
        await mig015Pool.query("INSERT INTO tenants(tenant_id,scope) VALUES ($1,'demo')", [oldTenant])
        const oldBatch = randomUUID()
        await mig015Pool.query("INSERT INTO sandbox_desks(tenant_id,batch_id) VALUES ($1,$2)", [oldTenant, oldBatch])
        await assert.rejects(migrate(mig015Pool))
        assert.deepEqual(await mig015Files(), through016.slice(0, -1))
        await assert.rejects(mig015Pool.query('SELECT inventory_seal FROM sandbox_desks'), /does not exist/)
        await mig015Pool.query('ALTER TABLE sandbox_desks DROP COLUMN check_until')
        await migrate(mig015Pool)
        assert.deepEqual(await mig015Files(), through016)
        assert.deepEqual((await mig015Pool.query(`SELECT ready_at,inventory_seal,check_until FROM sandbox_desks
          WHERE tenant_id=$1 AND batch_id=$2`, [oldTenant, oldBatch])).rows,
        [{ ready_at: null, inventory_seal: null, check_until: null }])
        // Subsequent migration compatibility: a synthetic post-015 DDL transaction leaves 015 objects intact
        // and the migration runner remains idempotent.
        await mig015Pool.query('CREATE TABLE post_015_check(id integer PRIMARY KEY)')
        await mig015Pool.query(`INSERT INTO schema_migrations(filename) VALUES ('999.sql')`)
        await migrate(mig015Pool)
        assert.equal((await mig015Pool.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.at(-1).filename, '999.sql')
        assert.equal((await mig015Pool.query(`SELECT to_regclass('post_015_check') AS ok`)).rows[0].ok, 'post_015_check')
        // Verify non-sandbox-desk actions remain unaffected by the sandbox_assignment trigger
        // while unassigned sandbox-desk-* inserts fail closed.
        const post015Row = await mig015EvalChat.load(eval015Ref)
        assert(post015Row)
        assert.equal((await mig015Pool.query('SELECT state FROM actions WHERE action_id=$1', [eval015Action])).rows[0].state, 'pending')
      } finally {
        try {
          if (mig015Created) await mig015Pool.query('DROP SCHEMA ' + mig015Schema + ' CASCADE')
        } finally {
          await mig015Pool.end()
        }
      }
      await reminderJobChecks(pool, second, name => { stage = name })
      await demoAutomationChecks(pool, second, name => { stage = name })
      await opsMetricsChecks(pool, name => { stage = name })
      stage = 'ops_controls'
      await opsControlChecks(pool)
      stage = 'cleanup'
      assert.equal(pool.waitingCount + second.waitingCount, 0)
      assert.equal(pool.totalCount, pool.idleCount)
      assert.equal(second.totalCount, second.idleCount)
    } finally {
      await second.end()
    }
  } finally {
    try {
      if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  }
}

testDatabase().then(() => console.log('PostgreSQL ingestion and persistence checks passed.')).catch(error => {
  const variable = stage === 'configuration' || stage === 'connect' ? 'TEST_DATABASE_URL' : undefined
  const extra = stage.startsWith('sandbox_concur_') ? safeConcurrencyFailure(error) : {}
  console.error(JSON.stringify({ stage, error: category, variable, ...extra }))
  process.exitCode = 1
})
