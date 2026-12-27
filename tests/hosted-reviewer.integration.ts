import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { mock } from 'node:test'
import type { Pool, PoolConfig } from 'pg'
import { publicDemoChecks } from './public-demo.integration.ts'
import { reviewerGrantFile } from '../scripts/hosted-reviewer.ts'
import { reviewerAdmin } from '../scripts/hosted-reviewer-store.ts'
import { createCustomerTurnAdapter } from '../server/customer-turn.ts'
import { deliveryWorkerPass } from '../server/delivery-dispatch.ts'
import { resolveDemoAutomationPlan, runDemoAutomationTick } from '../server/demo-automation.ts'
import { createDemoClients, createEvaluatorRuntime, resolveOptOutWorkerPlan } from '../server/eval.ts'
import { prepareSchedulingHint } from '../server/interpretation-input.ts'
import { listReattemptRecovery, optOutTargets } from '../server/persistence/actions.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { operatorAuth, provisionOperator } from '../server/persistence/browser-operators.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { resolveDemoCredential } from '../server/persistence/credentials.ts'
import { opsStore } from '../server/persistence/ops.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { close, locked, readConversation } from '../server/persistence/records.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const tenant = 'demo-reviewer-synthetic'
const imported = 'synthetic-import-control'
const env = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  EVAL_ENABLED: 'true', DEMO_CHAT_ENABLED: 'true', DEMO_TMS_ENABLED: 'true', GEMINI_ENABLED: 'true',
  DEMO_AUTOMATION_ENABLED: 'true', TMS_POLL_ENABLED: 'true', TMS_DEMO_TENANT_ID: imported,
  TMS_API_KEY: randomUUID(), DATABASE_URL: 'postgresql://synthetic@db.example.invalid/rescue',
}
const config = persistenceConfig(env)

async function readGrant(path: string) {
  assert.match(path, /^\/tmp\/ndr-reviewer-[A-Za-z0-9]{6}\/grant$/)
  try {
    for (const [target, mode] of [[dirname(path), 0o700], [path, 0o600]] as const) {
      const stat = await fs.stat(target)
      assert.equal(stat.mode & 0o777, mode)
      assert.equal(stat.uid, process.getuid!())
    }
    return (await fs.readFile(path, 'utf8')).trim()
  } finally {
    await fs.rm(dirname(path), { recursive: true })
  }
}

export async function reviewerChecks(pool: Pool, options: PoolConfig, stage: (name: string) => void) {
  const store = { pool, config, businessClock: () => new Date('2026-12-21T10:00:00+05:30') }
  const admin = reviewerAdmin(store)
  const auth = customerAuth(store)
  const operators = operatorAuth(store)
  const desk = opsStore(store, operators.resolveInTransaction)
  const issue = (number: string) => reviewerGrantFile(store, number).then(readGrant)
  async function login(name: string, target: string) {
    const password = randomUUID()
    await provisionOperator(pool, target, name, password)
    const result = await operators.login(name, password)
    assert(result.kind === 'issued')
    return result
  }
  stage('reviewer_controls')
  const chat = conversations(pool, config)
  async function control(scope: 'demo' | 'evaluator') {
    const awb = 'CONTROL' + scope
    const result = await chat.start({ lookupNdr: async () => ({
      kind: 'found', customerRef: randomBytes(32), ndr: {
        ndrId: randomUUID(), awb, status: 'open', reasonCode: 'CUSTOMER_NOT_REACHABLE',
        brand: 'Synthetic', preferredLanguage: 'en', attemptedAt: '2026-12-20T12:00:00Z',
      },
    }) }, { scope, tenant: imported, awb, apiKey: scope === 'demo' ? env.TMS_API_KEY : randomUUID() }, 'Synthetic opening')
    assert(result)
    return result
  }
  const demo = await control('demo')
  const evaluator = await control('evaluator')
  const importedOperator = await login('control.operator', imported)
  const controlGrant = await auth.issueGrant(demo)
  assert(controlGrant)
  async function controls() {
    const metrics = await desk.metrics(importedOperator.token)
    assert(metrics)
    return {
      metrics: { ...metrics, as_of: undefined },
      rows: (await pool.query(`SELECT t.tenant_id,t.disabled_at,c.conversation_id,c.version,c.owner,c.revoked_at,
          n.ndr_id,n.awb,n.status,g.revoked_at AS grant_revoked,g.redeemed_at
        FROM tenants t JOIN ndr_events n USING (tenant_id) JOIN conversations c USING (tenant_id,ndr_id)
        LEFT JOIN browser_customer_grants g USING (tenant_id,conversation_id)
        WHERE t.tenant_id IN ($1,$2) ORDER BY t.tenant_id`, [imported, evaluator.tenant])).rows,
    }
  }
  const before = await controls()
  assert.equal(before.rows.length, 2)

  stage('reviewer_foreign_bindings')
  for (const scope of ['demo', 'evaluator']) {
    for (const fp of scope === 'demo' ? [null, randomBytes(32)] : [randomBytes(32)]) {
      await pool.query('INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,$2,$3)', [tenant, scope, fp])
      await assert.rejects(admin.seed())
      await assert.rejects(admin.disable())
      await assert.rejects(issue('001'))
      assert.equal((await pool.query('DELETE FROM tenants WHERE tenant_id=$1 AND disabled_at IS NULL', [tenant])).rowCount, 1)
    }
  }
  stage('reviewer_atomic_seed')
  await pool.query(`ALTER TABLE ndr_events ADD CONSTRAINT inject_seed_failure CHECK (reason_code <> 'COD_NOT_READY')`)
  await assert.rejects(admin.seed())
  assert.equal((await pool.query('SELECT FROM tenants WHERE tenant_id=$1', [tenant])).rowCount, 0)
  await pool.query('ALTER TABLE ndr_events DROP CONSTRAINT inject_seed_failure')
  await Promise.all([admin.seed(), admin.seed()])
  await admin.seed()
  assert.equal(await admin.status(), 'enabled')
  const snapshot = async () => (await pool.query(`SELECT c.conversation_id AS id,c.owner,n.preferred_language AS lang,
      c.next_message_seq AS seq,n.ndr_id AS ndr FROM conversations c JOIN ndr_events n USING (tenant_id,ndr_id)
      WHERE c.tenant_id=$1 ORDER BY n.ndr_id`, [tenant])).rows
  const rows = await snapshot()
  assert.deepEqual(rows.map(r => r.lang), ['en', 'hinglish', 'hi', 'ta', 'en', 'en', 'en', 'en'])
  assert(rows.every((r, i) => r.seq === '2' && r.owner === (i === 4 ? 'human' : 'bot')))
  const ref = (index: number) => ({ tenant, id: rows[index - 1].id as string, scope: 'demo' as const })
  assert.equal((await pool.query('SELECT FROM scheduled_jobs WHERE tenant_id=$1', [tenant])).rowCount, 0)
  stage('reviewer_conflicts')
  // Change a live binding after initialization, when the target conversation still exists.
  const saved = await pool.query('SELECT credential_fingerprint FROM tenants WHERE tenant_id=$1', [tenant])
  const originalFingerprint = saved.rows[0].credential_fingerprint
  for (const fp of [null, config.digest('tenant', 'hosted-reviewer-v1' + tenant)]) {
    await pool.query('UPDATE tenants SET credential_fingerprint=$2 WHERE tenant_id=$1', [tenant, fp])
    await assert.rejects(admin.seed())
    await assert.rejects(issue('001'))
    await assert.rejects(admin.disable())
  }
  await pool.query('UPDATE tenants SET credential_fingerprint=$2 WHERE tenant_id=$1', [tenant, originalFingerprint])
  for (const column of ['awb', 'customer_ref', 'reason_code', 'preferred_language', 'brand', 'status']) {
    const { rows: [original] } = await pool.query(`SELECT ${column} AS value FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2`,
      [tenant, rows[0].ndr])
    const replace = (value: unknown) => pool.query(`UPDATE ndr_events SET ${column}=$3 WHERE tenant_id=$1 AND ndr_id=$2`,
      [tenant, rows[0].ndr, value])
    await replace(column === 'customer_ref' ? randomBytes(32) : 'foreign')
    await assert.rejects(admin.seed())
    await assert.rejects(issue('001'))
    await replace(original.value)
  }
  await pool.query(`INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at)
    VALUES ($1,'foreign','unrelated','OTHER',now())`, [tenant])
  await assert.rejects(admin.seed())
  await assert.rejects(issue('001'))
  await pool.query("DELETE FROM ndr_events WHERE tenant_id=$1 AND ndr_id='foreign'", [tenant])
  await pool.query(`INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,state,closed_at,close_reason)
    VALUES ($1,'demo',gen_random_uuid(),$2,'closed',now(),'closed')`, [tenant, rows[0].ndr])
  await assert.rejects(admin.seed())
  await assert.rejects(issue('001'))
  await pool.query('DELETE FROM conversations WHERE tenant_id=$1 AND closed_at IS NOT NULL', [tenant])
  await assert.rejects(issue('009'))

  stage('reviewer_file_failure')
  let failedPath = ''
  let flag = ''
  const failure = mock.method(fs, 'writeFile', async (path: string, _body: string, options: { flag: string }) => {
    failedPath = path
    flag = options.flag
    throw Error('simulated disk error')
  })
  try { await assert.rejects(issue('001')) } finally { failure.mock.restore() }
  assert.equal(flag, 'wx')
  assert.match(failedPath, /^\/tmp\/ndr-reviewer-[A-Za-z0-9]{6}\/grant$/)
  await assert.rejects(fs.stat(dirname(failedPath)), { code: 'ENOENT' })
  assert.equal((await pool.query('SELECT FROM browser_customer_grants WHERE tenant_id=$1 AND revoked_at IS NOT NULL',
    [tenant])).rowCount, 1)

  stage('reviewer_grant_lifecycle')
  const expired = await issue('001')
  const expire = await pool.query(`UPDATE browser_customer_grants SET expires_at=now()-interval '1 second'
    WHERE tenant_id=$1 AND revoked_at IS NULL AND expires_at BETWEEN now()+interval '290 seconds' AND now()+interval '300 seconds'`, [tenant])
  assert.equal(expire.rowCount, 1)
  assert(!await auth.exchange(expired))
  const issued = await Promise.allSettled([issue('001'), issue('001')])
  const successful = issued.filter(r => r.status === 'fulfilled')
  assert.equal(successful.length, 1)
  const sessions = await Promise.all([auth.exchange(successful[0]!.value), auth.exchange(successful[0]!.value)])
  assert.equal(sessions.filter(Boolean).length, 1)
  const scheduling = sessions.find(Boolean)!
  assert(scheduling.ref.id === ref(1).id)
  await assert.rejects(issue('001'))
  const exchange = async (number: string) => {
    const session = await auth.exchange(await issue(number))
    assert(session)
    return session
  }
  await locked(store, ref(2), (client, row) => close(client, config, row, 'closed'))
  await pool.query('UPDATE conversations SET revoked_at=now() WHERE tenant_id=$1 AND conversation_id=$2', [tenant, ref(3).id])
  await assert.rejects(issue('002'))
  await assert.rejects(issue('003'))

  stage('reviewer_remote_isolation')
  let outbound = 0
  const request: typeof fetch = async () => { outbound++; throw Error('Unexpected provider call') }
  const reliability = createTmsReliability()
  const demoClients = createDemoClients(request, reliability)
  const plan = resolveOptOutWorkerPlan(env)
  assert(plan.evaluator && plan.demo && plan.demoCredential)
  const live = { ...store, demoCredential: plan.demoCredential }
  const turns = createCustomerTurnAdapter(live, { automatedCustomerTurns: true, demoClients })
  const send = async (token: string, text: string) => {
    const result = await turns.message(token, text)
    assert(result.kind === 'accepted')
    return result.messages.map(m => m.text).join(' ')
  }
  assert.match(await send(scheduling.token, 'Tomorrow morning'), /2026-12-22/)
  assert.match(await send(scheduling.token, 'yes'), /unavailable/i)
  assert.match(await send(scheduling.token, 'हिंदी'), /\p{Script=Devanagari}/u)
  await auth.logout(scheduling.token)
  await assert.rejects(issue('001'))
  const address = await exchange('007')
  assert.match(await send(address.token, '12 Demo Road, near Test Park, Delhi, 110001'), /unavailable/)
  const cod = await exchange('008')
  assert.match(await send(cod.token, 'Switch to prepaid'), /haven’t changed/)
  await send(cod.token, 'confirm prepaid #1')
  await send(cod.token, 'return to origin')
  const runtime = createEvaluatorRuntime(live, request, reliability, {
    suggest: async () => { outbound++; return undefined },
  })
  const deadlineMs = Date.now() + 5000
  const stopCase = await exchange('006')
  const ambiguous = 'tomorrow morning or evening'
  assert(prepareSchedulingHint(ambiguous, store.businessClock()))
  await runtime.service.turn(stopCase.ref, ambiguous, {
    signal: AbortSignal.timeout(5000), deadlineMs, remainingMs: () => deadlineMs - Date.now(),
  })
  assert.equal((await turns.stop(stopCase.token, 'STOP')).kind, 'suppressed')
  assert.equal((await turns.stop(stopCase.token, 'STOP')).kind, 'suppressed')
  assert((await readConversation(pool, stopCase.ref))?.suppressed)

  const reviewerBefore = await snapshot()
  await publicDemoChecks(options, store, stage, {
    cookie: '__Host-ndr_operator=' + importedOperator.token + '; __Host-ndr_customer=' + address.token,
    id: address.ref.id,
  })
  assert.deepEqual(await snapshot(), reviewerBefore)
  assert.deepEqual(await controls(), before)

  stage('reviewer_takeover_stop')
  const reviewer = await login('reviewer.operator', tenant)
  assert.equal((await desk.metrics(reviewer.token))?.total_cases, 8)
  assert.equal((await desk.detail(reviewer.token, demo.id)).kind, 'missing')
  assert.equal((await desk.detail(reviewer.token, evaluator.id)).kind, 'missing')
  assert.equal((await desk.takeover(importedOperator.token, importedOperator.session, ref(5).id, '3')).kind, 'missing')
  const waiting = await exchange('005')
  const unassigned = await readConversation(pool, waiting.ref)
  assert(unassigned && unassigned.owner === 'human' && !unassigned.ownerRef)
  const taken = await desk.takeover(reviewer.token, reviewer.session, waiting.ref.id, unassigned.version)
  assert(taken.kind === 'ok')
  assert.equal(await send(waiting.token, 'Tomorrow morning'), '')
  const current = await readConversation(pool, waiting.ref)
  assert(current && current.ownerRef === reviewer.session.operatorId)
  const reply = await desk.reply(reviewer.token, reviewer.session, waiting.ref.id, current.version, 'How can I help?')
  assert(reply.kind === 'ok')
  const history = await auth.history(waiting.token, waiting.ref.id, {}, true)
  assert(history.kind === 'ok' && history.data.messages.at(-1)?.text === 'How can I help?')
  assert.equal((await turns.stop(waiting.token, 'STOP')).kind, 'suppressed')
  const stopped = await readConversation(pool, waiting.ref)
  assert(stopped?.suppressed && stopped.closed)
  assert.equal((await desk.reply(reviewer.token, reviewer.session, waiting.ref.id, stopped.version, 'Hello')).kind, 'conflict')
  const afterStop = await snapshot()
  await admin.seed()
  assert.deepEqual(await snapshot(), afterStop)
  await assert.rejects(issue('005'))
  assert((await readConversation(pool, waiting.ref))?.suppressed)
  const automation = resolveDemoAutomationPlan(env)
  assert(automation.enabled)
  await runDemoAutomationTick(live, automation.binding, { mode: automation.mode })
  for (const binding of [plan.demoCredential, { ...plan.demoCredential, tenant }]) {
    const worker = { ...store, demoCredential: binding }
    assert((await resolveDemoCredential(ref(5), pool, config, binding)).kind !== 'resolved')
    await deliveryWorkerPass(worker, demoClients.delivery, { evaluator: true, demo: true })
    assert.equal((await listReattemptRecovery(worker)).length, 0)
    assert.equal((await optOutTargets(worker)).length, 0)
  }
  assert.equal(outbound, 0)
  assert.equal((await pool.query('SELECT FROM actions WHERE tenant_id=$1', [tenant])).rowCount, 0)
  stage('reviewer_disable')
  const outstanding = await issue('004')
  await pool.query(`INSERT INTO scheduled_jobs(job_id,tenant_id,conversation_id,kind,expected_version,due_at)
    VALUES (gen_random_uuid(),$1,$2,'reminder',2,now())`, [tenant, ref(4).id])
  await admin.disable()
  await admin.disable()
  assert.equal(await admin.status(), 'disabled')
  await assert.rejects(admin.seed())
  await assert.rejects(issue('004'))
  assert(!await auth.exchange(outstanding))
  assert(!await auth.resolve(address.token))
  assert(!await operators.resolve(reviewer.token))
  assert((await readConversation(pool, waiting.ref))?.suppressed)
  assert.deepEqual(await snapshot(), afterStop)
  for (const table of ['browser_customer_sessions', 'browser_operator_sessions', 'browser_customer_grants']) {
    assert.equal((await pool.query(`SELECT FROM ${table} WHERE tenant_id=$1 AND revoked_at IS NULL`, [tenant])).rowCount, 0)
  }
  assert.equal((await pool.query("SELECT FROM scheduled_jobs WHERE tenant_id=$1 AND state='cancelled'", [tenant])).rowCount, 1)
  assert.deepEqual(await controls(), before)
  assert(await auth.exchange(controlGrant))
}
