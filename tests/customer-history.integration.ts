import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { parseAddress } from '../server/address.ts'
import { transaction } from '../server/db.ts'
import { createDemoClients } from '../server/eval.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { takeOver } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { loadProposal } from '../server/persistence/proposals.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { append, close, locked, type Ref, type Store } from '../server/persistence/records.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const origin = 'https://customer-history.example.invalid'
const cookieName = '__Host-ndr_customer'
const path = '/api/customer/messages'
const keys = {
  IDENTITY_HMAC_KEY: Buffer.alloc(32, 21).toString('base64'),
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 22).toString('base64'),
}
type App = ReturnType<typeof createApp>

function request(app: App, endpoint: string, cookie?: string, binding?: string, body?: unknown) {
  return app.request(endpoint, {
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(binding ? { 'X-Customer-Conversation': binding } : {}),
      ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
}

function fixture(pool: Pool) {
  const config = persistenceConfig(keys)
  let decryptions = 0
  const store: Store = { pool, config: { ...config, open(...args) {
    decryptions++
    return config.open(...args)
  } } }
  let providerCalls = 0
  const demoClients = createDemoClients(async () => {
    providerCalls++
    throw Error('unexpected synthetic provider call')
  }, createTmsReliability())
  const appFor = (automatedCustomerTurns: boolean) => createApp(undefined, { enabled: false }, {
    store, origin, secure: true, automatedCustomerTurns, demoClients,
  })
  const app = appFor(true)
  const auth = customerAuth(store)
  const tenantA = 'history-synthetic-a'
  const tenantB = 'history-synthetic-b'

  async function seed(tenant: string, ndr: string): Promise<Ref> {
    const fingerprint = config.digest('tenant', tenant)
    await pool.query(
      "INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2) ON CONFLICT DO NOTHING",
      [tenant, fingerprint],
    )
    await pool.query(`INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
      VALUES ($1,$2,'SYNTHETIC-SAME-AWB','CUSTOMER_NOT_REACHABLE',clock_timestamp(),'Synthetic seller','open','ta',$3)`,
    [tenant, ndr, config.digest('customer', tenant, ndr)])
    assert.equal(await openDemoConversation(store, { tenant, credentialFingerprint: fingerprint }, ndr), 'created')
    const { rows: [row] } = await pool.query('SELECT conversation_id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2', [tenant, ndr])
    return { tenant, scope: 'demo', id: row!.conversation_id }
  }

  async function exchange(ref: Ref, previous?: string) {
    const grant = await auth.issueGrant(ref)
    assert(grant)
    const result = await request(app, '/api/customer/auth/exchange', previous, undefined, { grant })
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { conversation_id: ref.id })
    const cookie = result.headers.get('set-cookie')?.split(';')[0]
    assert(cookie?.startsWith(cookieName + '='))
    assert(cookie)
    assert.equal((await request(app, '/api/customer/auth/exchange', undefined, undefined, { grant })).status, 401)
    return cookie
  }
  return { config, store, seed, exchange, app, appFor, auth, tenantA, tenantB,
    providerCalls: () => providerCalls, decryptions: () => decryptions }
}

export async function customerReplacementChecks(pool: Pool, stage: (name: string) => void) {
  stage('customer_20a_cross_tab')
  const { seed, exchange, app, tenantA, tenantB, providerCalls } = fixture(pool)
  const a = await seed(tenantA, 'stale-a')
  const b = await seed(tenantB, 'stale-b')
  const cookieA = await exchange(a)
  const cookieB = await exchange(b, cookieA)
  const original = await pool.query('SELECT * FROM conversations WHERE conversation_id=$1', [b.id])
  const staleSend = await request(app, path, cookieB, a.id, { text: 'Tomorrow morning' })
  const staleStop = await request(app, '/api/customer/stop', cookieB, a.id, { text: 'STOP' })
  const staleInlineStop = await request(app, path, cookieB, a.id, { text: 'STOP' })
  const staleLogout = await request(app, '/api/customer/auth/logout', cookieB, a.id, {})
  assert.deepEqual([staleSend.status, staleStop.status, staleInlineStop.status, staleLogout.status], [409, 409, 409, 409])
  for (const response of [staleSend, staleStop, staleInlineStop, staleLogout, await request(app, path, cookieB, a.id)]) {
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.deepEqual(await response.json(), { error: 'conversation_changed' })
  }
  // Replacement session B must remain alive and readable after stale bound logout attempt.
  assert.equal((await request(app, path, cookieB, b.id)).status, 200)
  assert.deepEqual((await pool.query('SELECT * FROM conversations WHERE conversation_id=$1', [b.id])).rows, original.rows)
  assert.equal((await request(app, path, cookieA, a.id)).status, 401)
  // Stale tab with malformed binding on logout returns 400 and does not clear cookie or revoke B.
  const malformedLogout = await request(app, '/api/customer/auth/logout', cookieB, 'invalid', {})
  assert.equal(malformedLogout.status, 400)
  assert.equal(malformedLogout.headers.get('set-cookie'), null)
  assert.equal((await request(app, path, cookieB, b.id)).status, 200)
  // Concurrent stale logout + matching history read leaves replacement session B untouched.
  const [raceLogout, raceRead] = await Promise.all([
    request(app, '/api/customer/auth/logout', cookieB, a.id, {}),
    request(app, path, cookieB, b.id),
  ])
  assert.equal(raceLogout.status, 409)
  assert.equal(raceLogout.headers.get('set-cookie'), null)
  assert.equal(raceRead.status, 200)
  const replacement = await exchange(b, cookieB)
  assert.equal((await request(app, path, cookieB, b.id)).status, 401)
  assert.equal((await request(app, path, replacement, b.id)).status, 200)
  // Matching bound logout revokes the bound session and clears the cookie.
  const matchLogout = await request(app, '/api/customer/auth/logout', replacement, b.id, {})
  assert.equal(matchLogout.status, 204)
  assert.match(matchLogout.headers.get('set-cookie') ?? '', /Max-Age=0/)
  assert.equal((await request(app, path, replacement, b.id)).status, 401)
  // Re-exchange for remaining STOP assertions.
  const replacementForStop = await exchange(b)
  assert.equal((await request(app, path, replacementForStop, 'invalid')).status, 400)
  assert.equal((await request(app, '/api/customer/stop', replacementForStop, b.id, { text: 'STOP' })).status, 204)
  assert.equal((await request(app, path, replacementForStop, b.id)).status, 401)
  assert.equal(providerCalls(), 0)
}

export async function customerHistoryChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  stage('customer_20a_history')
  const { config, store, seed, exchange, app, appFor, auth, tenantA, tenantB, providerCalls, decryptions } = fixture(pool)
  const ref = await seed(tenantA, 'history-a')
  const other = await seed(tenantB, 'history-b')
  const cookie = await exchange(ref)
  const otherCookie = await exchange(other)
  const read = (query = '', session = cookie, binding = ref.id) => request(app, path + query, session, binding)
  const initial = await read()
  assert.equal(initial.status, 200)
  assert.equal(initial.headers.get('Cache-Control'), 'no-store')
  assert.equal(initial.headers.get('Referrer-Policy'), 'no-referrer')
  const initialView = await initial.json()
  assert.deepEqual(Object.keys(initialView).sort(), [
    'can_send', 'conversation_id', 'has_more', 'has_older', 'language', 'messages',
    'newest_seq', 'oldest_seq', 'shipment', 'state', 'support',
  ].sort())
  assert.equal(initialView.conversation_id, ref.id)
  assert.deepEqual(initialView.shipment, { awb: 'SYNTHETIC-SAME-AWB' })
  assert.equal(initialView.language, 'ta')
  assert.equal(initialView.state, 'open')
  assert.equal(initialView.support, 'automated')
  assert.equal(initialView.can_send, true)
  assert.equal(initialView.messages[0].sender, 'assistant')

  stage('customer_20a_access_boundaries')
  for (const malformed of [undefined, cookieName + '=malformed', cookie + '; ' + cookie, cookieName + '=' + 'E'.repeat(43)]) {
    assert.equal((await request(app, path, malformed)).status, 401)
  }
  const otherView = await (await read('', otherCookie, other.id)).json()
  assert.equal(otherView.conversation_id, other.id)
  assert.deepEqual(otherView.shipment, initialView.shipment)
  for (const field of ['tenant_id', 'awb', 'conversation_id', 'customer_id', 'scope']) {
    assert.equal((await read('?' + field + '=' + other.id)).status, 400)
  }
  const password = 'Synthetic-Operator-Password-20A!'
  await provisionOperator(pool, tenantA, 'ops.history', password)
  const login = await request(app, '/api/ops/auth/login', undefined, undefined, { username: 'ops.history', password })
  assert.equal(login.status, 200)
  const opCookie = login.headers.get('Set-Cookie')?.split(';')[0]
  assert(opCookie)
  assert.equal((await request(app, path, opCookie)).status, 401)
  assert.equal((await request(app, '/api/ops/conversations', cookie)).status, 401)
  const token = cookie.split('=')[1]!
  const digest = config.digest('browser-customer', token)
  const { rows: [activation] } = await pool.query('SELECT expires_at FROM browser_customer_sessions WHERE token_digest=$1', [digest])
  const protections: [string, string, string, unknown, unknown][] = [
    ['browser_customer_sessions', 'expires_at', 'token_digest', digest, activation!.expires_at],
    ['tenants', 'disabled_at', 'tenant_id', tenantA, null],
    ['conversations', 'revoked_at', 'conversation_id', ref.id, null],
  ]
  for (const [table, field, id, key, original] of protections) {
    await second.query('UPDATE ' + table + ' SET ' + field + "=clock_timestamp()-interval '1 second' WHERE " + id + '=$1', [key])
    assert.equal((await read()).status, 401)
    await second.query('UPDATE ' + table + ' SET ' + field + '=$2 WHERE ' + id + '=$1', [key, original])
  }
  await pool.query('UPDATE tenants SET credential_fingerprint=NULL WHERE tenant_id=$1', [tenantA])
  assert.equal((await read()).status, 401)
  await pool.query('UPDATE tenants SET credential_fingerprint=$2 WHERE tenant_id=$1', [tenantA, config.digest('tenant', tenantA)])
  const expiredGrant = await auth.issueGrant(ref)
  assert(expiredGrant)
  await pool.query("UPDATE browser_customer_grants SET expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1",
    [config.digest('browser-grant', expiredGrant)])
  assert.equal((await request(app, '/api/customer/auth/exchange', undefined, undefined, { grant: expiredGrant })).status, 401)

  stage('customer_20a_visibility_retention_pagination')
  await pool.query('DELETE FROM messages WHERE conversation_id=$1', [ref.id])
  assert.deepEqual(await (await read()).json(), {
    ...initialView, messages: [], oldest_seq: null, newest_seq: null, has_older: false, has_more: false,
  })
  await locked(store, ref, async (client, row) => {
    await append(client, config, { ...row, sequence: '8' }, 'customer', 'Visible customer detail')
    await append(client, config, { ...row, sequence: '9' }, 'assistant', 'EXPIRED-SENTINEL')
    await append(client, config, { ...row, sequence: '10' }, 'human', 'Visible human reply')
    await append(client, config, { ...row, sequence: '11' }, 'system', 'INTERNAL-NOTE-SENTINEL')
    await append(client, config, { ...row, sequence: '12' }, 'assistant', 'PURGED-SENTINEL')
    await append(client, config, { ...row, sequence: '13' }, 'human', 'corrupt attachment')
    await append(client, config, { ...row, sequence: '9007199254740993' }, 'assistant', 'Visible large sequence')
    await client.query("UPDATE messages SET purge_after=clock_timestamp()-interval '1 second' WHERE conversation_id=$1 AND sequence_no=9", [ref.id])
    await client.query('UPDATE messages SET content_ciphertext=NULL WHERE conversation_id=$1 AND sequence_no=12', [ref.id])
    await client.query("UPDATE messages SET content_ciphertext=decode('00','hex') WHERE conversation_id=$1 AND sequence_no=13", [ref.id])
    await client.query('UPDATE conversations SET next_message_seq=9007199254740994 WHERE conversation_id=$1', [ref.id])
  })
  const full = await read()
  assert.equal(full.status, 200)
  const serialized = await full.text()
  for (const forbidden of [
    tenantA, other.id, token, expiredGrant, 'Synthetic seller', 'EXPIRED-SENTINEL', 'PURGED-SENTINEL',
    'INTERNAL-NOTE-SENTINEL', 'corrupt attachment', 'customer_ref', 'action_id', 'proposal_version',
    'content_ciphertext', 'credential', 'operator', 'timeline', 'reason_code',
  ]) assert(!serialized.includes(forbidden), forbidden)
  const { messages } = JSON.parse(serialized)
  assert.deepEqual(messages.map(({ sequence, sender, retention, text }: Record<string, unknown>) => [sequence, sender, retention, text]), [
    ['8', 'customer', 'available', 'Visible customer detail'],
    ['9', 'assistant', 'expired', null],
    ['10', 'human', 'available', 'Visible human reply'],
    ['12', 'assistant', 'expired', null],
    ['13', 'human', 'unavailable', null],
    ['9007199254740993', 'assistant', 'available', 'Visible large sequence'],
  ])
  for (const message of messages) {
    assert.deepEqual(Object.keys(message).sort(), ['created_at', 'retention', 'sender', 'sequence', 'text'])
    assert.equal(new Date(message.created_at).toISOString(), message.created_at)
  }
  const decode = async (query: string) => {
    const res = await read(query)
    assert.equal(res.status, 200)
    const data = await res.json()
    return [data.messages.map((item: { sequence: string }) => item.sequence), data.oldest_seq, data.newest_seq, data.has_older, data.has_more]
  }
  assert.deepEqual(await decode('?limit=2'), [['13', '9007199254740993'], '13', '9007199254740993', true, false])
  assert.deepEqual(await decode('?before_seq=13&limit=2'), [['10', '12'], '10', '12', true, false])
  assert.deepEqual(await decode('?after_seq=8&limit=2'), [['9', '10'], '9', '10', false, true])
  assert.deepEqual(await decode('?after_seq=9007199254740993'), [[], null, null, false, false])
  assert.deepEqual(await decode('?after_seq=9223372036854775807'), [[], null, null, false, false])
  for (const query of [
    '?after_seq=9&before_seq=10', '?after_seq=bad', '?before_seq=1e2', '?after_seq=00', '?before_seq=-1',
    '?after_seq=9223372036854775808', '?before_seq=999999999999999999999', '?limit=101',
    '?limit=0', '?limit=1&limit=2', '?after_seq=9&after_seq=9', '?before_seq=',
  ]) {
    const res = await read(query)
    assert.equal(res.status, 400, query)
    assert.deepEqual(await res.json(), { error: 'invalid_input' })
  }
  assert.equal((await request(app, path + '?after_seq=8', cookie)).status, 400)
  await pool.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor)
    SELECT $1,$2,s,'assistant' FROM generate_series(20,180) s`, [tenantA, ref.id])
  const newest = await (await read()).json()
  assert.equal(newest.messages.length, 50)
  assert.equal(newest.has_older, true)
  assert.equal((await (await read('?limit=100')).json()).messages.length, 100)
  const beforeDecrypt = decryptions()
  assert.deepEqual(await decode('?after_seq=9&limit=1'), [['10'], '10', '10', false, true])
  assert.equal(decryptions() - beforeDecrypt, 1)

  stage('customer_20a_ownership_polling_stop')
  const capture = async () => Promise.all([
    pool.query('SELECT * FROM conversations WHERE conversation_id=$1', [ref.id]),
    pool.query('SELECT * FROM messages WHERE conversation_id=$1 ORDER BY sequence_no', [ref.id]),
    pool.query('SELECT * FROM scheduled_jobs WHERE conversation_id=$1', [ref.id]),
    pool.query('SELECT * FROM actions WHERE tenant_id=$1', [tenantA]),
    pool.query('SELECT * FROM timeline_events WHERE conversation_id=$1 ORDER BY event_id', [ref.id]),
    pool.query('SELECT * FROM browser_customer_sessions WHERE token_digest=$1', [digest]),
  ]).then(results => results.map(result => result.rows))
  const last = '?after_seq=9007199254740993'
  const previous = await capture()
  for (let i = 0; i < 4; i++) assert.deepEqual(await decode(last), [[], null, null, false, false])
  assert.deepEqual(await capture(), previous)
  await locked(store, ref, async (client, row) => takeOver(client, row, null))
  const human = await (await read(last)).json()
  assert.equal(human.support, 'waiting')
  assert.equal(human.can_send, true)
  assert.deepEqual(human.messages, [])
  assert.equal((await (await request(appFor(false), path, otherCookie, other.id)).json()).can_send, false)
  const humanPost = await request(app, path, cookie, ref.id, { text: 'Customer message for support' })
  assert.equal(humanPost.status, 200)
  assert.deepEqual(await humanPost.json(), { messages: [] })
  // Simulate losing the first response and replaying the same draft. The two
  // submissions have separate sequences, so the browser must reconcile first.
  assert.equal((await request(app, path, cookie, ref.id, { text: 'Customer message for support' })).status, 200)
  const replayed = await (await read(last)).json()
  assert.deepEqual(replayed.messages.map((row: { sequence: string; text: string }) => [row.sequence, row.text]), [
    ['9007199254740994', 'Customer message for support'], ['9007199254740995', 'Customer message for support'],
  ])
  const detailPath = '/api/ops/conversations/' + ref.id
  const detail = await (await request(app, detailPath, opCookie)).json()
  const claim = await request(app, detailPath + '/takeover', opCookie, undefined, {
    expected_version: detail.conversation.version,
  })
  assert.equal(claim.status, 200)
  const assigned = await (await read('?after_seq=' + replayed.newest_seq)).json()
  assert.deepEqual(assigned, { ...human, support: 'human' })
  const { operator_id } = await login.json()
  assert(operator_id)
  for (const value of [operator_id, 'ops.history', tenantA, 'owner_ref', 'operator_id']) {
    assert(!JSON.stringify(assigned).includes(value))
  }
  const assignedPost = await request(app, path, cookie, ref.id, { text: 'Can you deliver my parcel tomorrow evening?' })
  assert.equal(assignedPost.status, 200)
  assert.deepEqual(await assignedPost.json(), { messages: [] })
  const waitingStop = await seed(tenantB, 'waiting-stop')
  await locked(store, waitingStop, (client, row) => takeOver(client, row, null))
  const waitingCookie = await exchange(waitingStop)
  const waitingDisabledSend = await request(appFor(false), path, waitingCookie, waitingStop.id, { text: 'Waiting without automation' })
  assert.equal(waitingDisabledSend.status, 204)
  const waitingAfterDisabled = await (await read('', waitingCookie, waitingStop.id)).json()
  assert.equal(waitingAfterDisabled.support, 'waiting')
  assert.equal(waitingAfterDisabled.messages.at(-1)?.sender, 'customer')
  assert.equal(waitingAfterDisabled.messages.at(-1)?.text, 'Waiting without automation')
  assert.equal((await request(app, '/api/customer/stop', waitingCookie, waitingStop.id, { text: 'STOP' })).status, 204)
  assert.equal((await read('', waitingCookie, waitingStop.id)).status, 401)
  assert.equal((await request(appFor(false), path, cookie, ref.id, { text: 'Human flow without automation' })).status, 204)
  assert.equal((await request(app, '/api/customer/stop', cookie, ref.id, { text: 'STOP' })).status, 204)
  assert.equal((await read()).status, 401)
  assert.equal((await request(app, path, cookie, ref.id, { text: 'Please reply' })).status, 401)
  assert.equal((await request(app, '/api/customer/stop', cookie, ref.id, { text: 'STOP' })).status, 204)
  assert.equal((await read('', otherCookie, other.id)).status, 200)
  assert.equal(providerCalls(), 0)

  stage('customer_20a_terminal_and_session_revocation')
  await locked(store, other, async (client, row) => close(client, config, row, 'closed'))
  assert.equal((await request(app, '/api/customer/auth/session', otherCookie)).status, 401)
  const terminal = await (await request(app, path, otherCookie)).json()
  assert.equal(terminal.conversation_id, other.id)
  assert.equal(terminal.state, 'closed')
  assert.equal(terminal.can_send, false)
  assert.equal(terminal.support, null)
  assert.equal((await request(app, path, otherCookie, other.id, { text: 'Draft after closure' })).status, 401)
  assert.equal(await auth.issueGrant(other), null)
  assert.equal((await request(app, '/api/customer/stop', otherCookie, other.id, { text: 'STOP' })).status, 204)
  assert.equal((await request(app, path, otherCookie, other.id)).status, 401)

  // Revocation and a new message commit together on a separate connection.
  const race = await seed(tenantB, 'revocation-race')
  const raceCookie = await exchange(race)
  const client = await second.connect()
  try {
    await transaction(client, async () => {
      await auth.logout(raceCookie.split('=')[1], client)
      await client.query(`INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor,content_ciphertext)
        VALUES ($1,$2,2,'assistant',$3)`, [race.tenant, race.id,
        config.seal('message', [race.tenant, race.id, '2', 'assistant'], 'POST-REVOCATION-SENTINEL')])
      const inFlight = await request(app, path, raceCookie, race.id)
      assert.equal(inFlight.status, 200)
      assert(!(await inFlight.text()).includes('POST-REVOCATION-SENTINEL'))
    })
  } finally {
    client.release()
  }
  assert.equal((await request(app, path, raceCookie, race.id)).status, 401)
  const logoutCookie = await exchange(race)
  assert.equal((await request(app, '/api/customer/auth/logout', logoutCookie, undefined, {})).status, 204)
  assert.equal((await request(app, path, logoutCookie, race.id)).status, 401)
}

export async function syntheticGrantChecks(pool: Pool, testDatabaseUrl: string, stage: (name: string) => void) {
  stage('customer_20a_synthetic_grant_cli')
  const { rows: [pg] } = await pool.query('SELECT current_schema() AS schema')
  const env = {
    ...keys, PATH: process.env.PATH, PGOPTIONS: '-c search_path=' + pg!.schema,
    DATABASE_URL: testDatabaseUrl, NODE_ENV: 'test',
    BROWSER_AUTH_ORIGIN: 'http://127.0.0.1:5173', BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'true',
    HOST: '127.0.0.1', DEMO_SEED_ALLOW_SYNTHETIC: 'true',
  }
  const exec = promisify(execFile)
  await exec(process.execPath, ['scripts/ops-demo-seed.ts', '--allow-local-demo'], { env })
  stage('customer_20c_address_fixture')
  const { rows: [addressCase] } = await pool.query(`SELECT conversation_id AS id, tenant_id AS tenant, scope
    FROM conversations WHERE tenant_id='demo-ops-local' AND ndr_id='demo-ndr-003'`)
  const store = { pool, config: persistenceConfig(keys) }
  const proposal = await loadProposal(store, addressCase)
  const expectedAddress = { line: '12 Synthetic Demo Lane', landmark: 'Near Synthetic Park', city: 'Pune', pin: '411001' }
  assert.deepEqual(parseAddress([expectedAddress.line, expectedAddress.landmark, expectedAddress.city, expectedAddress.pin].join(', '), {}), expectedAddress)
  assert.deepEqual(proposal?.value, { kind: 'address_update', ...expectedAddress })
  const { app, exchange } = fixture(pool)
  const seededHistory = await exchange(addressCase)
  const history = await (await request(app, path, seededHistory, addressCase.id)).json()
  assert.equal(history.shipment.awb, 'AWBDEMO003')
  assert.deepEqual(history.messages.slice(-2).map((item: { sender: string; text: string }) => [item.sender, item.text]), [
    ['customer', '12 Synthetic Demo Lane, Near Synthetic Park, Pune, 411001'],
    ['assistant', 'House and street: 12 Synthetic Demo Lane\nLandmark: Near Synthetic Park\nCity: Pune\nPIN: 411001'],
  ])
  stage('customer_20a_synthetic_grant_cli')
  const args = ['scripts/customer-demo-grant.ts', '--allow-local-demo', '--case=001']
  const reject = async (overrides: NodeJS.ProcessEnv, argv = args) => {
    await assert.rejects(exec(process.execPath, argv, { env: { ...env, ...overrides } }), error => {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return failure.code === 1 && failure.stdout === '' && failure.stderr === 'Synthetic customer grant refused.\n'
    })
  }
  for (const overrides of [
    { DEMO_SEED_ALLOW_SYNTHETIC: 'false' }, { NODE_ENV: 'production' }, { EVAL_ENABLED: 'true' },
    { DEMO_TMS_ENABLED: 'true' }, { HOST: '0.0.0.0' }, { BROWSER_AUTH_ORIGIN: 'https://prod.example.invalid' },
    { IDENTITY_HMAC_KEY: Buffer.alloc(32, 23).toString('base64') },
    { DATABASE_URL: 'postgresql://ndr@host.example.invalid/rescue_test' },
    { DATABASE_URL: 'postgresql://ndr@127.0.0.1/rescue_other' },
    { DATABASE_URL: testDatabaseUrl + '?application_name=unsafe' },
  ]) await reject(overrides)
  await reject({}, [args[0]!, '--case=001'])
  await reject({}, [args[0]!, args[1]!, '--case=033'])
  await reject({}, [args[0]!, args[1]!, '--case=009'])
  await reject({}, [args[0]!, args[1]!, '--case=013'])

  const tenant = 'demo-ops-local'
  const config = persistenceConfig(keys)
  const mutations = [
    ['tenants', 'disabled_at', 'clock_timestamp()', null],
    ['tenants', 'credential_fingerprint', "decode(repeat('10',32),'hex')", config.digest('tenant', 'synthetic-demo-tenant:' + tenant)],
    ['ndr_events', 'customer_ref', 'NULL', config.digest('customer', tenant, 'synthetic-customer-001')],
    ['ndr_events', 'awb', "'AWB-NONMATCH'", 'AWBDEMO001'],
    ['conversations', 'revoked_at', 'clock_timestamp()', null],
  ] as const
  for (const [table, field, value, original] of mutations) {
    const where = ' WHERE tenant_id=$1' + (table === 'tenants' ? '' : " AND ndr_id='demo-ndr-001'")
    await pool.query('UPDATE ' + table + ' SET ' + field + '=' + value + where, [tenant])
    await reject({})
    await pool.query('UPDATE ' + table + ' SET ' + field + '=$2' + where, [tenant, original])
  }
  const { stdout, stderr } = await exec(process.execPath, args, { env })
  assert.equal(stderr, '')
  const file = stdout.trim()
  assert.match(file, /^\/tmp\/ndr-customer-grant-[^/]+\/grant$/)
  try {
    assert.equal((await stat(dirname(file))).mode & 0o777, 0o700)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const grant = (await readFile(file, 'utf8')).trim()
    assert.match(grant, /^[A-Za-z0-9_-]{43}$/)
    assert(!stdout.includes(grant))
    const app = createApp(undefined, { enabled: false }, { store: { pool, config }, origin, secure: true })
    const { rows: [row] } = await pool.query(`SELECT extract(epoch FROM expires_at-clock_timestamp()) AS remaining
      FROM browser_customer_grants WHERE token_digest=$1`, [config.digest('browser-grant', grant)])
    assert(Number(row!.remaining) > 295 && Number(row!.remaining) <= 300)
    const redeemed = await request(app, '/api/customer/auth/exchange', undefined, undefined, { grant })
    assert.equal(redeemed.status, 200)
    const session = redeemed.headers.get('set-cookie')!.split(';')[0]!
    assert.equal((await (await request(app, path, session)).json()).shipment.awb, 'AWBDEMO001')
    assert.equal((await request(app, '/api/customer/auth/exchange', undefined, undefined, { grant })).status, 401)
  } finally {
    await rm(dirname(file), { recursive: true, force: true })
  }
}
