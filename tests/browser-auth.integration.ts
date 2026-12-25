import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { transaction } from '../server/db.ts'
import { customerAuth, pruneBrowserAuth } from '../server/persistence/browser-customers.ts'
import { newBrowserToken, provisionOperator } from '../server/persistence/browser-operators.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { lockTenant, type Ref, type Store } from '../server/persistence/records.ts'

const origin = 'https://demo.example.invalid'
const opCookie = '__Host-ndr_operator'
const customerCookie = '__Host-ndr_customer'
const password = 'synthetic-correct-phrase-for-operator-a'
const passwordB = 'synthetic-correct-phrase-for-operator-b'
type Http = ReturnType<typeof createApp>

function appFor(store: Store) {
  return createApp(undefined, { enabled: false }, { origin, secure: true, store })
}

async function post(app: Http, path: string, body: unknown, cookie?: string) {
  return app.request(path, { method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
  }, body: JSON.stringify(body) })
}

function get(app: Http, path: string, cookie?: string) {
  return app.request(path, { headers: cookie ? { Cookie: cookie } : {} })
}

function login(app: Http, username: string, secret = password, cookie?: string) {
  return post(app, '/api/ops/auth/login', { username, password: secret }, cookie)
}

function issuedCookie(response: Response, name: string, seconds: number) {
  const value = response.headers.get('Set-Cookie')
  assert(value)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
  assert.match(value, new RegExp('^' + name + '=[A-Za-z0-9_-]{43};'))
  for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=' + seconds]) {
    assert(value.split('; ').includes(attribute))
  }
  assert.doesNotMatch(value, /; Domain=/i)
  return value.split(';')[0]!
}

function token(cookie: string) {
  return cookie.slice(cookie.indexOf('=') + 1)
}

async function expectError(response: Response, status: number, error: string) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.equal(response.headers.get('Set-Cookie'), null)
  assert.deepEqual(await response.json(), { error })
}

async function seedTenant(store: Store, tenant: string) {
  const credentialFingerprint = store.config.digest('tenant', 'synthetic-browser-' + tenant)
  await store.pool.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)`,
    [tenant, credentialFingerprint])
  return { tenant, credentialFingerprint }
}

async function seedConversation(store: Store, binding: Awaited<ReturnType<typeof seedTenant>>, ndr: string): Promise<Ref> {
  await store.pool.query(`INSERT INTO ndr_events
    (tenant_id,ndr_id,awb,reason_code,attempted_at,status,preferred_language,customer_ref)
    VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',clock_timestamp(),'open','en',$4)`,
  [binding.tenant, ndr, 'SYNTHETIC-' + ndr, store.config.digest('customer', binding.tenant, ndr)])
  assert.equal(await openDemoConversation(store, binding, ndr), 'created')
  const { rows: [row] } = await store.pool.query<{ id: string }>(
    'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2', [binding.tenant, ndr])
  assert(row)
  return { ...row, tenant: binding.tenant, scope: 'demo' }
}

async function queueOnTenant(pool: Pool, ref: Ref, requests: (() => Promise<Response>)[], whileWaiting?: () => Promise<void>) {
  const client = await pool.connect()
  let pending: Promise<Response[]> | undefined
  try {
    await transaction(client, async () => {
      await lockTenant(client, ref)
      pending = Promise.all(requests.map(request => request()))
      void pending.catch(() => {})
      const deadline = performance.now() + 2500
      do {
        await client.query('SELECT pg_stat_clear_snapshot()')
        const result = await client.query(`WITH RECURSIVE waiters(pid) AS (
          SELECT pg_backend_pid() UNION
          SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid=ANY(pg_blocking_pids(a.pid))
          WHERE a.datname=current_database()) SELECT count(*) - 1 AS queued FROM waiters`)
        if (Number(result.rows[0].queued) >= requests.length) {
          await whileWaiting?.()
          return
        }
        await delay(10)
      } while (performance.now() < deadline)
      throw Error('Expected browser requests contending on the tenant lock')
    })
    assert(pending)
    return await pending
  } finally {
    client.release()
    await pending?.catch(() => {})
  }
}

async function checkOperators(store: Store, restarted: Http, tenantA: string, tenantB: string, stage: (name: string) => void) {
  stage('browser_auth_operator_login')
  const app = appFor(store)
  const { pool, config } = store
  const a = await provisionOperator(pool, tenantA, 'Synthetic.Operator.A', password)
  const b = await provisionOperator(pool, tenantB, 'Synthetic.Operator.B', passwordB)
  await assert.rejects(provisionOperator(pool, tenantB, 'synthetic.operator.a', passwordB))
  await assert.rejects(provisionOperator(pool, 'synthetic-missing-tenant', 'missing.tenant', password))
  const accounts = await pool.query('SELECT username,password_hash,password_salt FROM browser_operators ORDER BY username')
  assert.equal(accounts.rows.length, 2)
  assert.notDeepEqual(accounts.rows[0].password_salt, accounts.rows[1].password_salt)
  for (const row of accounts.rows) {
    assert.equal(row.password_hash.length, 32)
    assert.equal(row.password_salt.length, 16)
    assert.equal(row.password_hash.includes(Buffer.from(password)), false)
    assert.equal(row.password_hash.includes(Buffer.from(passwordB)), false)
  }

  const response = await login(app, 'SYNTHETIC.OPERATOR.A', password, opCookie + '=' + newBrowserToken())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { operator_id: a, tenant_id: tenantA })
  const first = issuedCookie(response, opCookie, 28800)
  const digest = config.digest('browser-operator', token(first))
  const persisted = await pool.query('SELECT token_digest FROM browser_operator_sessions WHERE operator_id=$1', [a])
  assert.deepEqual(persisted.rows, [{ token_digest: digest }])
  const firstSession = await get(restarted, '/api/ops/auth/session', first)
  assert.equal(firstSession.status, 200)
  assert.deepEqual(await firstSession.json(), { operator_id: a, tenant_id: tenantA })

  stage('browser_auth_operator_rotation_and_roles')
  const secondLogin = await login(restarted, 'synthetic.operator.a', password, first)
  assert.equal(secondLogin.status, 200)
  const second = issuedCookie(secondLogin, opCookie, 28800)
  assert.notEqual(second, first)
  await expectError(await get(app, '/api/ops/auth/session', first), 401, 'unauthorized')
  await expectError(await get(app, '/api/ops/auth/session', second + '; ' + first), 401, 'unauthorized')
  const otherLogin = await login(app, 'synthetic.operator.b', passwordB)
  assert.equal(otherLogin.status, 200)
  assert.deepEqual(await otherLogin.json(), { operator_id: b, tenant_id: tenantB })
  const other = issuedCookie(otherLogin, opCookie, 28800)
  assert.notEqual(a, b)
  await expectError(await get(app, '/api/customer/auth/session', customerCookie + '=' + token(second)), 401, 'unauthorized')
  await assert.rejects(pool.query(`INSERT INTO browser_operator_sessions(token_digest,tenant_id,operator_id,expires_at)
    VALUES ($1,$2,$3,clock_timestamp()+interval '1 day')`, [randomBytes(32), tenantA, b]), { code: '23503' })

  stage('browser_auth_operator_expiry_revocation')
  await pool.query(`UPDATE browser_operator_sessions SET expires_at=clock_timestamp()-interval '1 second'
    WHERE token_digest=$1`, [config.digest('browser-operator', token(second))])
  await expectError(await get(restarted, '/api/ops/auth/session', second), 401, 'unauthorized')
  await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [tenantB])
  await expectError(await get(restarted, '/api/ops/auth/session', other), 401, 'unauthorized')
  await expectError(await login(restarted, 'synthetic.operator.b', passwordB), 401, 'invalid_credentials')
  await pool.query('UPDATE tenants SET disabled_at=NULL WHERE tenant_id=$1', [tenantB])
  await pool.query('UPDATE browser_operators SET disabled_at=clock_timestamp() WHERE operator_id=$1', [b])
  await expectError(await get(restarted, '/api/ops/auth/session', other), 401, 'unauthorized')
  await pool.query('UPDATE browser_operators SET disabled_at=NULL WHERE operator_id=$1', [b])
  const logout = await post(restarted, '/api/ops/auth/logout', {}, other)
  assert.equal(logout.status, 204)
  assert.match(logout.headers.get('Set-Cookie') ?? '', /Max-Age=0/)
  await expectError(await get(app, '/api/ops/auth/session', other), 401, 'unauthorized')
  const finalLogin = await login(restarted, 'synthetic.operator.b', passwordB)
  assert.equal(finalLogin.status, 200)
  const liveOperator = issuedCookie(finalLogin, opCookie, 28800)

  stage('browser_auth_generic_errors_and_throttle')
  // Reset the independent traffic counters so this case is unaffected by fixture bucket collisions.
  await pool.query('DELETE FROM browser_login_limits')
  await expectError(await login(app, 'synthetic.operator.a', 'wrong-password'), 401, 'invalid_credentials')
  await expectError(await login(app, 'synthetic.unknown.operator'), 401, 'invalid_credentials')
  await pool.query('DELETE FROM browser_login_limits')
  for (let i = 0; i < 5; i++) {
    await expectError(await login(i % 2 ? app : restarted, 'synthetic.throttled'), 401, 'invalid_credentials')
  }
  const denied = await login(restarted, 'SYNTHETIC.THROTTLED')
  assert.equal(denied.headers.get('Retry-After'), '300')
  await expectError(denied, 429, 'rate_limited')
  await pool.query('UPDATE browser_login_limits SET reset_at=clock_timestamp()')
  await expectError(await login(restarted, 'synthetic.throttled'), 401, 'invalid_credentials')
  await pool.query('UPDATE browser_login_limits SET attempts=30 WHERE bucket=0')
  await expectError(await login(app, 'synthetic.anothername'), 429, 'rate_limited')
  return liveOperator
}

async function checkCustomers(store: Store, restarted: Http, ref: Ref, other: Ref, operator: string, stage: (name: string) => void) {
  const app = appFor(store)
  const { pool, config } = store
  const customers = customerAuth(store)
  const redeem = (service: Http, grant: string, previous?: string) =>
    post(service, '/api/customer/auth/exchange', { grant }, previous)
  stage('browser_auth_customer_grant_denials')
  assert.equal(await customers.issueGrant({ ...ref, scope: 'evaluator' }), null)
  assert.equal(await customers.issueGrant({ ...ref, tenant: other.tenant }), null)
  await assert.rejects(pool.query(`INSERT INTO browser_customer_grants(token_digest,tenant_id,conversation_id,expires_at)
    VALUES ($1,$2,$3,clock_timestamp()+interval '1 second')`, [randomBytes(32), other.tenant, ref.id]), { code: '23503' })
  await expectError(await redeem(app, newBrowserToken()), 401, 'invalid_grant')
  const expired = await customers.issueGrant(ref)
  assert(expired)
  await pool.query(`UPDATE browser_customer_grants SET expires_at=clock_timestamp()-interval '1 second'
    WHERE token_digest=$1`, [config.digest('browser-grant', expired)])
  await expectError(await redeem(app, expired), 401, 'invalid_grant')
  const revoked = await customers.issueGrant(ref)
  assert(revoked && await customers.revokeGrant(revoked))
  await expectError(await redeem(app, revoked), 401, 'invalid_grant')
  const blocked = await customers.issueGrant(other)
  assert(blocked)
  await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [other.tenant])
  assert.equal(await customers.issueGrant(other), null)
  await expectError(await redeem(app, blocked), 401, 'invalid_grant')
  await pool.query('UPDATE tenants SET disabled_at=NULL WHERE tenant_id=$1', [other.tenant])

  stage('browser_auth_atomic_grant_redemption')
  const grant = await customers.issueGrant(ref)
  assert(grant)
  const results = await queueOnTenant(pool, ref, [() => redeem(app, grant), () => redeem(restarted, grant)])
  const winner = results.find(result => result.status === 200)
  const loser = results.find(result => result.status === 401)
  assert(winner && loser)
  await expectError(loser, 401, 'invalid_grant')
  assert.deepEqual(await winner.json(), { conversation_id: ref.id })
  const browser = issuedCookie(winner, customerCookie, 7200)
  const sessions = await pool.query('SELECT token_digest FROM browser_customer_sessions WHERE conversation_id=$1', [ref.id])
  assert.deepEqual(sessions.rows, [{ token_digest: config.digest('browser-customer', token(browser)) }])
  await expectError(await redeem(app, grant), 401, 'invalid_grant')
  const session = await get(restarted, '/api/customer/auth/session', browser)
  assert.equal(session.status, 200)
  assert.deepEqual(await session.json(), { conversation_id: ref.id })
  await expectError(await get(app, '/api/ops/auth/session', opCookie + '=' + token(browser)), 401, 'unauthorized')
  await expectError(await get(app, '/api/customer/auth/session', customerCookie + '=' + token(operator)), 401, 'unauthorized')
  await expectError(await post(app, '/api/customer/stop', { text: 'STOP', conversation_id: other.id }, browser), 400, 'invalid_input')
  await expectError(await post(app, '/api/customer/stop', { text: 'STOP' }, operator), 401, 'unauthorized')

  stage('browser_auth_grant_rollback')
  const retry = await customers.issueGrant(other)
  assert(retry)
  await pool.query(`ALTER TABLE browser_customer_sessions ADD CONSTRAINT test_reject_session CHECK (false) NOT VALID`)
  try {
    await expectError(await redeem(app, retry), 503, 'unavailable')
    const row = (await pool.query('SELECT redeemed_at FROM browser_customer_grants WHERE token_digest=$1',
      [config.digest('browser-grant', retry)])).rows[0]
    assert.equal(row.redeemed_at, null)
  } finally {
    await pool.query('ALTER TABLE browser_customer_sessions DROP CONSTRAINT test_reject_session')
  }
  const otherResponse = await redeem(app, retry)
  assert.equal(otherResponse.status, 200)
  const otherBrowser = issuedCookie(otherResponse, customerCookie, 7200)
  await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [other.tenant])
  await expectError(await get(restarted, '/api/customer/auth/session', otherBrowser), 401, 'unauthorized')
  await expectError(await post(restarted, '/api/customer/stop', { text: 'STOP' }, otherBrowser), 401, 'unauthorized')
  await pool.query('UPDATE tenants SET disabled_at=NULL WHERE tenant_id=$1', [other.tenant])
  await pool.query('UPDATE conversations SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [other.id])
  await expectError(await get(restarted, '/api/customer/auth/session', otherBrowser), 401, 'unauthorized')
  await expectError(await post(restarted, '/api/customer/stop', { text: 'STOP' }, otherBrowser), 401, 'unauthorized')
  await pool.query('UPDATE conversations SET revoked_at=NULL WHERE conversation_id=$1', [other.id])
  stage('browser_auth_logout_wins_stop_race')
  const pendingStop = await queueOnTenant(pool, other, [() => post(restarted, '/api/customer/stop', { text: 'STOP' }, otherBrowser)],
    async () => { assert.equal((await post(app, '/api/customer/auth/logout', {}, otherBrowser)).status, 204) })
  assert(pendingStop[0])
  await expectError(pendingStop[0], 401, 'unauthorized')
  const expiryGrant = await customers.issueGrant(other)
  assert(expiryGrant)
  const expiryResponse = await redeem(app, expiryGrant)
  assert.equal(expiryResponse.status, 200)
  const expiringBrowser = issuedCookie(expiryResponse, customerCookie, 7200)
  await pool.query('UPDATE browser_customer_sessions SET expires_at=clock_timestamp() WHERE token_digest=$1',
    [config.digest('browser-customer', token(expiringBrowser))])
  await expectError(await get(restarted, '/api/customer/auth/session', expiringBrowser), 401, 'unauthorized')
  await expectError(await post(restarted, '/api/customer/stop', { text: 'STOP' }, expiringBrowser), 401, 'unauthorized')

  stage('browser_auth_customer_stop_and_logout')
  await pool.query("UPDATE conversations SET owner='human' WHERE conversation_id=$1", [ref.id])
  assert.equal((await post(app, '/api/customer/stop', { text: 'STOP' }, browser)).status, 204)
  assert.equal((await post(restarted, '/api/customer/stop', { text: 'STOP' }, browser)).status, 204)
  await expectError(await get(app, '/api/customer/auth/session', browser), 401, 'unauthorized')
  assert.equal(await customers.issueGrant(ref), null)
  const local = await pool.query(`SELECT c.close_reason,j.state AS job_state,
    (SELECT count(*) FROM messages m WHERE m.conversation_id=c.conversation_id AND m.actor='customer') AS stops
    FROM conversations c JOIN scheduled_jobs j USING (tenant_id,conversation_id) WHERE c.conversation_id=$1`, [ref.id])
  assert.deepEqual(local.rows, [{ close_reason: 'stop', job_state: 'cancelled', stops: '1' }])
  assert.equal((await pool.query('SELECT close_reason FROM conversations WHERE conversation_id=$1', [other.id])).rows[0].close_reason, null)
  assert.equal((await post(app, '/api/customer/auth/logout', {}, browser)).status, 204)
  await expectError(await post(restarted, '/api/customer/stop', { text: 'STOP' }, browser), 401, 'unauthorized')
  assert.equal((await get(restarted, '/api/ops/auth/session', operator)).status, 200)

  stage('browser_auth_bounded_cleanup')
  await pool.query(`INSERT INTO browser_operator_sessions(token_digest,tenant_id,operator_id,expires_at)
    SELECT decode(replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''),'hex'),
      o.tenant_id,o.operator_id,clock_timestamp()-interval '1 day'
    FROM browser_operators o CROSS JOIN generate_series(1,105) WHERE o.username='synthetic.operator.a'`)
  const expiredOperatorCount = async () => Number((await pool.query(
    'SELECT count(*) AS count FROM browser_operator_sessions WHERE expires_at<=clock_timestamp()')).rows[0].count)
  const initial = await expiredOperatorCount()
  assert(initial > 100)
  await pruneBrowserAuth(pool)
  assert.equal(await expiredOperatorCount(), initial - 100)
  await pruneBrowserAuth(pool)
  assert.equal(await expiredOperatorCount(), 0)
  for (const table of ['browser_customer_grants', 'browser_customer_sessions']) {
    assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE expires_at<=clock_timestamp()`)).rowCount, 0)
  }
  assert.equal((await get(app, '/api/ops/auth/session', operator)).status, 200)
}

export async function browserAuthChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const store = { pool, config }
  const restarted = appFor({ pool: second, config })
  const tenantA = await seedTenant(store, 'browser-demo-a')
  const tenantB = await seedTenant(store, 'browser-demo-b')
  const realFetch = globalThis.fetch
  const realError = console.error
  const realWarn = console.warn
  const logs: unknown[][] = []
  let providerCalls = 0
  globalThis.fetch = async () => {
    providerCalls++
    throw Error('Unexpected provider call')
  }
  console.error = (...args) => { logs.push(args) }
  console.warn = (...args) => { logs.push(args) }
  try {
    const operator = await checkOperators(store, restarted, tenantA.tenant, tenantB.tenant, stage)
    const ref = await seedConversation(store, tenantA, 'browser-collision')
    const other = await seedConversation(store, tenantB, 'browser-collision')
    await checkCustomers(store, restarted, ref, other, operator, stage)
    stage('browser_auth_sanitized_observability')
    assert.deepEqual(logs, [])
    assert.equal(providerCalls, 0)
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
    console.warn = realWarn
  }
}
