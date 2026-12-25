import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { createCustomerTurnAdapter } from '../server/customer-turn.ts'
import { deliveryWorkerPass, dispatchDeliveryAction } from '../server/delivery-dispatch.ts'
import { transaction } from '../server/db.ts'
import { claimAction, expiredDeliveryTargets, optOutTargets } from '../server/persistence/actions.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { resolveConversationCredential, resolveDemoCredential } from '../server/persistence/credentials.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { lockTenant, type Ref, type Store } from '../server/persistence/records.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createDeliveryClient } from '../server/tms/delivery-actions.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'

const origin = 'https://demo.example.invalid'
const customerCookie = '__Host-ndr_customer'
const operatorCookie = '__Host-ndr_operator'
const secretSentinel = 'SYNTHETIC-SECRET-DEMO-TMS-KEY-19A'
const wrongKeySentinel = 'SYNTHETIC-WRONG-DEMO-TMS-KEY-19A'
const otherTenantKey = 'SYNTHETIC-OTHER-DEMO-KEY-19A'
const evalKey = 'SYNTHETIC-EVAL-KEY-19A-ONLY'

type PostRecord = { awb: string; key: string; endpoint: string; body: string; idempotencyKey: string | null }
type GetRecord = { awb: string; key: string }
type ShipmentState = {
  optedOut: boolean
  mode: 'ok' | 'post_500' | 'post_429' | 'post_timeout' | 'post_lost' | 'baseline_500' | 'contradictory_alias' | 'reversal_event' | 'already_opted_out'
  eventName?: string
  extraAlias?: Record<string, unknown>
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

function budget(timeoutMs = 10_000) {
  const signal = AbortSignal.timeout(timeoutMs)
  const deadlineMs = Date.now() + timeoutMs
  return { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() }
}

async function waitForTenantLockQueue(
  pool: Pool,
  ref: Ref,
  requests: (() => Promise<Response>)[],
  whileWaiting: () => Promise<void>,
) {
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
          WHERE a.datname=current_database()) SELECT count(*)-1 AS queued FROM waiters`)
        if (Number(result.rows[0].queued) >= requests.length) {
          await whileWaiting()
          return
        }
        await delay(10)
      } while (performance.now() < deadline)
      throw Error('Expected customer requests waiting on the tenant lock')
    })
    assert(pending)
    return await pending
  } finally {
    client.release()
    await pending?.catch(() => {})
  }
}

export async function demoAuthStopChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const baseStore: Store = { pool, config }
  const demoA = 'demo-19a-alpha'
  const demoB = 'demo-19a-beta'
  const demoDisabled = 'demo-19a-disabled'
  const bindingA = { tenant: demoA, apiKey: secretSentinel }
  const bindingB = { tenant: demoB, apiKey: otherTenantKey }
  const bindingDisabled = { tenant: demoDisabled, apiKey: 'SYNTHETIC-DISABLED-DEMO-KEY-19A' }
  const fpA = config.digest('tenant', bindingA.apiKey)
  const fpB = config.digest('tenant', bindingB.apiKey)
  const fpDisabled = config.digest('tenant', bindingDisabled.apiKey)

  for (const [tenant, fp, disabled] of [
    [demoA, fpA, false],
    [demoB, fpB, false],
    [demoDisabled, fpDisabled, true],
  ] as const) {
    await pool.query(
      `INSERT INTO tenants(tenant_id,scope,credential_fingerprint,disabled_at)
       VALUES ($1,'demo',$2,CASE WHEN $3 THEN clock_timestamp() ELSE NULL END)`,
      [tenant, fp, disabled],
    )
  }

  const shipments = new Map<string, ShipmentState>()
  const gets: GetRecord[] = []
  const posts: PostRecord[] = []
  let interceptPost: (key: string, awb: string) => Promise<void> = async () => {}
  const keyFor = (key: string, awb: string) => `${key}::${awb}`
  const stateOf = (key: string, awb: string): ShipmentState => {
    const k = keyFor(key, awb)
    let entry = shipments.get(k)
    if (!entry) {
      entry = { optedOut: false, mode: 'ok' }
      shipments.set(k, entry)
    }
    return entry
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    const key = headers.get('authorization')?.slice(7) ?? ''
    if (url.pathname === '/v1/ndr') {
      const awb = url.searchParams.get('awb') ?? ''
      return Response.json({
        data: [{
          awb,
          ndr_id: 'eval-19a-' + awb,
          reason_code: 'CUSTOMER_NOT_REACHABLE',
          brand: 'synthetic',
          status: 'open',
          attempted_at: '2026-12-25T00:00:00Z',
          customer: { preferred_language: 'en', phone: '+919811111111' },
        }],
        next_page: null,
      })
    }
    const parts = url.pathname.split('/')
    assert.equal(parts[2], 'shipments')
    const awb = decodeURIComponent(parts[3]!)
    const endpoint = parts[4]
    const st = stateOf(key, awb)
    if (init?.method === 'GET') {
      gets.push({ awb, key })
      if (st.mode === 'baseline_500' && !st.optedOut) return new Response('err', { status: 500 })
      const timeline = st.optedOut ? [{ event: st.eventName ?? 'opted_out' }] : []
      return Response.json({
        awb,
        status: 'ndr',
        opted_out: st.mode === 'already_opted_out' ? true : st.optedOut,
        ...(st.optedOut && st.extraAlias ? st.extraAlias : {}),
        timeline,
      })
    }
    assert.equal(init?.method, 'POST')
    assert.equal(endpoint, 'opt-out')
    posts.push({ awb, key, endpoint, body: String(init?.body), idempotencyKey: headers.get('idempotency-key') })
    await interceptPost(key, awb)
    if (st.mode === 'post_500') return new Response('err', { status: 500 })
    if (st.mode === 'post_429') return new Response('err', { status: 429, headers: { 'Retry-After': '15' } })
    if (st.mode === 'post_timeout') {
      st.optedOut = true
      await new Promise<void>(resolve => init?.signal?.addEventListener('abort', () => resolve(), { once: true }))
      throw Error('Synthetic post timeout')
    }
    if (st.mode === 'post_lost') {
      st.optedOut = true
      throw Error('Synthetic dropped response')
    }
    st.optedOut = true
    if (st.mode === 'contradictory_alias') st.extraAlias = { suppressed: 'false' }
    if (st.mode === 'reversal_event') st.eventName = 'suppression_removed'
    return Response.json({
      awb,
      status: 'ndr',
      opted_out: true,
      ...(st.extraAlias ? st.extraAlias : {}),
    })
  }

  const sharedReliability = createTmsReliability({ limiter: postgresLimiter(pool, config) })
  const secondReliability = createTmsReliability({ limiter: postgresLimiter(second, config) })
  const deliveryA = createDeliveryClient(fakeFetch, sharedReliability, sandboxDeliveryEvidence)
  const deliveryB = createDeliveryClient(fakeFetch, secondReliability, sandboxDeliveryEvidence)
  const customers = customerAuth(baseStore)
  const chat = conversations(pool, config)

  const seedDemoChat = async (
    binding: { tenant: string; apiKey: string },
    ndr: string,
    awb: string,
    phone: string | null = '+919822222222',
    reason = 'CUSTOMER_NOT_REACHABLE',
  ): Promise<Ref> => {
    const customerRef = phone ? config.customer(binding.tenant, phone) : null
    await pool.query(
      `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
       VALUES ($1,$2,$3,$4,clock_timestamp(),'Kora Apparel','open','en',$5)`,
      [binding.tenant, ndr, awb, reason, customerRef],
    )
    const opened = await openDemoConversation(baseStore, {
      tenant: binding.tenant,
      credentialFingerprint: config.digest('tenant', binding.apiKey),
    }, ndr)
    assert.equal(opened, 'created')
    const { rows: [row] } = await pool.query<{ id: string }>(
      'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
      [binding.tenant, ndr],
    )
    assert(row)
    return { tenant: binding.tenant, scope: 'demo', id: row.id }
  }

  const issueCookie = async (app: ReturnType<typeof createApp>, ref: Ref) => {
    const grant = await customers.issueGrant(ref)
    assert(grant)
    const res = await app.request('/api/customer/auth/exchange', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant }),
    })
    assert.equal(res.status, 200)
    return res.headers.get('Set-Cookie')!.split(';')[0]!
  }

  const postBrowser = (app: ReturnType<typeof createApp>, path: string, body: unknown, cookie?: string) =>
    Promise.resolve(app.request(path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    }))

  const actionsFor = async (tenant: string, ndr: string) =>
    (await pool.query(
      `SELECT action_id,conversation_id,kind,state,block_reason,outcome_code,evidence_source,attempt_count,
        dispatch_started_at,idempotency_key FROM actions WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY created_at`,
      [tenant, ndr],
    )).rows

  const waitDue = async (tenant: string, ndr: string) => {
    await pool.query(
      `SELECT pg_sleep(greatest(0,extract(epoch FROM (next_retry_at-clock_timestamp()))))
       FROM actions WHERE tenant_id=$1 AND ndr_id=$2 AND state='pending' AND dispatch_started_at IS NULL`,
      [tenant, ndr],
    )
  }

  const warnLogs: unknown[][] = []
  const errorLogs: unknown[][] = []
  const origWarn = console.warn
  const origError = console.error
  const origFetch = globalThis.fetch
  let unexpectedGlobalFetch = 0
  console.warn = (...args) => { warnLogs.push(args) }
  console.error = (...args) => { errorLogs.push(args) }
  globalThis.fetch = async () => {
    unexpectedGlobalFetch++
    throw Error('Unexpected global fetch')
  }

  try {
    stage('demo_19a_credential_resolution_and_isolation')
    assert.deepEqual(await resolveDemoCredential({ tenant: demoA, scope: 'demo' }, pool, config, bindingA),
      { kind: 'resolved', key: bindingA.apiKey, source: 'demo_tenant' })
    assert.deepEqual(await resolveDemoCredential({ tenant: demoA, scope: 'demo' }, pool, config, null),
      { kind: 'missing' })
    assert.deepEqual(await resolveDemoCredential({ tenant: demoA, scope: 'demo' }, pool, config,
      { tenant: demoA, apiKey: wrongKeySentinel }), { kind: 'invalid' })
    assert.deepEqual(await resolveDemoCredential({ tenant: demoA, scope: 'demo' }, pool, config, bindingB),
      { kind: 'invalid' })
    assert.deepEqual(await resolveDemoCredential({ tenant: demoDisabled, scope: 'demo' }, pool, config, bindingDisabled),
      { kind: 'invalid' })

    // Evaluator credential never falls back to demo credential.
    const evalReader = createTmsClient({ fetch: fakeFetch, reliability: sharedReliability, maxAttempts: 1 })
    const evalRef = await chat.start(evalReader, { scope: 'evaluator', awb: 'COLLIDE-AWB-19A', apiKey: evalKey })
    assert(evalRef)
    assert.deepEqual(await resolveConversationCredential(evalRef, pool, config, bindingA),
      { kind: 'resolved', key: evalKey, source: 'evaluator_grant' })
    await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1', [evalRef.id])
    assert.deepEqual(await resolveConversationCredential(evalRef, pool, config, bindingA), { kind: 'missing' })
    // Demo conversation rows remain credential-column NULL per db/003.sql.
    const demoConvRef = await seedDemoChat(bindingA, 'demo-cred-null', 'DEMO-CRED-NULL')
    const demoCols = (await pool.query(
      `SELECT credential_ciphertext,credential_expires_at,session_expires_at,token_digest
       FROM conversations WHERE conversation_id=$1`, [demoConvRef.id],
    )).rows[0]
    assert.deepEqual(demoCols, {
      credential_ciphertext: null,
      credential_expires_at: null,
      session_expires_at: null,
      token_digest: null,
    })

    // Wrong key / wrong tenant / missing credential / disabled tenant never send GET or POST.
    stage('demo_19a_optout_authorization_failures')
    const authFailRef = await seedDemoChat(bindingA, 'demo-auth-fail', 'AWB-DEMO-AUTH-FAIL', '+919822220001')
    assert((await recordStop(baseStore, authFailRef)).suppressed)
    const demoStoreNoCred: Store = { ...baseStore, demoCredential: null }
    assert.deepEqual(await optOutTargets(demoStoreNoCred, undefined, { evaluator: false, demo: true }), [])
    assert.deepEqual(await optOutTargets({ ...baseStore, demoCredential: bindingB }, undefined, { evaluator: false, demo: true }), [])
    assert.deepEqual(await optOutTargets({ ...baseStore, demoCredential: { tenant: demoA, apiKey: wrongKeySentinel } },
      undefined, { evaluator: false, demo: true }), [])
    assert.deepEqual(await optOutTargets({ ...baseStore, demoCredential: bindingDisabled }, undefined, { evaluator: false, demo: true }), [])

    // Direct dispatch with wrong tenant leaves demo-a action untouched.
    const [authAction] = await actionsFor(demoA, 'demo-auth-fail')
    await dispatchDeliveryAction(
      { ...baseStore, demoCredential: bindingB, budget: budget() },
      { tenant: demoA, scope: 'demo', kind: 'opt_out' },
      authAction.action_id,
      deliveryA,
      'background',
    )
    assert.equal((await actionsFor(demoA, 'demo-auth-fail'))[0].state, 'pending')
    // Direct dispatch for demo-a with wrong API key blocks as authorization_required with 0 GET/POST.
    await dispatchDeliveryAction(
      { ...baseStore, demoCredential: { tenant: demoA, apiKey: wrongKeySentinel }, budget: budget() },
      { tenant: demoA, scope: 'demo', kind: 'opt_out' },
      authAction.action_id,
      deliveryA,
      'background',
    )
    assert.equal((await actionsFor(demoA, 'demo-auth-fail'))[0].state, 'blocked')
    assert.equal((await actionsFor(demoA, 'demo-auth-fail'))[0].block_reason, 'authorization_required')
    assert.equal(gets.filter(g => g.awb === 'AWB-DEMO-AUTH-FAIL').length, 0)
    assert.equal(posts.filter(p => p.awb === 'AWB-DEMO-AUTH-FAIL').length, 0)

    // Non-opt-out mutations cannot be claimed in demo scope.
    assert.equal(await claimAction({ ...baseStore, demoCredential: bindingA }, { tenant: demoA, scope: 'demo' },
      { id: demoConvRef.id, action: authAction.action_id, kind: 'prepaid' }), null)
    assert.equal(await claimAction({ ...baseStore, demoCredential: bindingA }, { tenant: demoA, scope: 'demo' },
      { id: demoConvRef.id, action: authAction.action_id, kind: 'rto' }), null)

    // Once matching demo credential is supplied, blocked/authorization_required opt-out recovers automatically with EVAL_ENABLED=false.
    const workerStoreA = { ...baseStore, demoCredential: bindingA }
    await deliveryWorkerPass({ ...workerStoreA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    const [recoveredAuth] = await actionsFor(demoA, 'demo-auth-fail')
    assert.equal(recoveredAuth.state, 'succeeded')
    assert.equal(recoveredAuth.evidence_source, 'sync_corroborated')
    assert.equal(recoveredAuth.attempt_count, 1)
    assert.equal(posts.filter(p => p.awb === 'AWB-DEMO-AUTH-FAIL' && p.key === bindingA.apiKey).length, 1)

    // Same AWB under demo-a vs demo-b: STOP affects only demo-a.
    stage('demo_19a_awb_collision_and_customer_sessions')
    const collideA = await seedDemoChat(bindingA, 'col-a', 'COLLIDE-AWB-19A', '+919822220010')
    const collideB = await seedDemoChat(bindingB, 'col-b', 'COLLIDE-AWB-19A', '+919822220010')
    const appA = createApp(undefined, { enabled: false }, {
      origin, secure: true, store: { ...baseStore, demoCredential: bindingA }, demoDelivery: deliveryA,
    })
    const appDefaultDisabled = createApp(undefined, { enabled: false }, {
      origin, secure: true, store: baseStore,
    })
    // Invalid session, missing cookie, operator cookie.
    // Reset fixture login throttle buckets populated by prior browserAuthChecks.
    await pool.query('DELETE FROM browser_login_limits')
    const opId = await provisionOperator(pool, demoA, 'ops.19a.demo', 'synthetic-demo-19a-password-long')
    const opLogin = await postBrowser(appA, '/api/ops/auth/login', {
      username: 'ops.19a.demo', password: 'synthetic-demo-19a-password-long',
    })
    assert.equal(opLogin.status, 200)
    const opCookieHeader = opLogin.headers.get('Set-Cookie')!.split(';')[0]!
    assert.equal((await postBrowser(appA, '/api/customer/stop', { text: 'STOP' })).status, 401)
    assert.equal((await postBrowser(appA, '/api/customer/stop', { text: 'STOP' }, customerCookie + '=' + 'Z'.repeat(43))).status, 401)
    assert.equal((await postBrowser(appA, '/api/customer/messages', { text: 'STOP' }, customerCookie + '=' + opCookieHeader.split('=')[1])).status, 401)
    assert(opId)

    // Expired & revoked customer session.
    const cookieExp = await issueCookie(appA, collideA)
    await pool.query('UPDATE browser_customer_sessions SET expires_at=clock_timestamp()-interval \'1 second\' WHERE conversation_id=$1', [collideA.id])
    assert.equal((await postBrowser(appA, '/api/customer/stop', { text: 'STOP' }, cookieExp)).status, 401)
    assert.equal((await postBrowser(appA, '/api/customer/messages', { text: 'Hello' }, cookieExp)).status, 401)

    // Session revoked while waiting on tenant lock must fail closed with 401 and zero writes.
    const cookieRace = await issueCookie(appA, collideA)
    const raceResponses = await waitForTenantLockQueue(
      pool,
      collideA,
      [
        () => postBrowser(appA, '/api/customer/stop', { text: 'STOP' }, cookieRace),
        () => postBrowser(appA, '/api/customer/messages', { text: 'Should be rejected' }, cookieRace),
      ],
      async () => {
        assert.equal((await postBrowser(appA, '/api/customer/auth/logout', {}, cookieRace)).status, 204)
      },
    )
    assert.deepEqual(raceResponses.map(r => r.status), [401, 401])
    assert.equal((await chat.load(collideA))?.suppressed, false)
    assert.equal(posts.filter(p => p.awb === 'COLLIDE-AWB-19A').length, 0)

    // Human-owned inbound message & STOP during human ownership via shared adapter.
    stage('demo_19a_human_owned_stop_and_simultaneous')
    const cookieA = await issueCookie(appA, collideA)
    // Bot-owned non-STOP message stays gated (409 human_ownership_required) while automated turns are off.
    const botDenied = await postBrowser(appA, '/api/customer/messages', { text: 'Tomorrow morning' }, cookieA)
    assert.equal(botDenied.status, 409)
    assert.deepEqual(await botDenied.json(), { error: 'human_ownership_required' })

    // Automated adapter mode (test-only) runs shared conversationService without evaluator-only mutations.
    const fixedClock = () => new Date('2026-12-25T10:00:00+05:30')
    const autoAdapter = createCustomerTurnAdapter(
      { ...baseStore, demoCredential: bindingA, businessClock: fixedClock },
      { automatedCustomerTurns: true },
    )
    const rawCookieToken = cookieA.split('=')[1]!
    const autoReply = await autoAdapter.message(rawCookieToken, 'Tomorrow morning')
    assert.equal(autoReply.kind, 'accepted')
    if (autoReply.kind === 'accepted') assert(autoReply.messages.length > 0)
    const autoConfirm = await autoAdapter.message(rawCookieToken, 'confirm 2026-12-26 morning')
    assert.equal(autoConfirm.kind, 'accepted')
    // Zero reattempt actions created for demo scope.
    assert.equal((await pool.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND kind<>'opt_out'", [demoA])).rowCount, 0)

    // Take over as human operator; customer inbound message succeeds (204), zero bot reply, zero TMS calls.
    const rowBeforeTakeover = await chat.load(collideA)
    assert(rowBeforeTakeover)
    await pool.query('SELECT 1')
    assert(await chat.takeover(collideA, rowBeforeTakeover.version, opId))
    const postsBeforeHumanMsg = posts.length
    assert.equal((await postBrowser(appA, '/api/customer/messages', { text: 'Please ring the bell.' }, cookieA)).status, 204)
    assert.equal(posts.length, postsBeforeHumanMsg)

    // Two simultaneous STOP requests produce 1 suppression, 1 canonical STOP message, 1 opt_out action, 1 remote POST.
    const simultaneousStops = await Promise.all([
      postBrowser(appA, '/api/customer/stop', { text: 'STOP' }, cookieA),
      postBrowser(appA, '/api/customer/messages', { text: 'Stop messaging me' }, cookieA),
    ])
    assert.deepEqual(simultaneousStops.map(r => r.status), [204, 204])
    assert.equal((await chat.load(collideA))?.suppressed, true)
    assert.equal((await chat.load(collideB))?.suppressed, false)
    assert.equal((await actionsFor(demoA, 'col-a')).length, 1)
    assert.equal((await actionsFor(demoB, 'col-b')).length, 0)
    assert.equal(posts.filter(p => p.awb === 'COLLIDE-AWB-19A' && p.key === bindingA.apiKey).length, 1)
    assert.equal(posts.filter(p => p.awb === 'COLLIDE-AWB-19A' && p.key === bindingB.apiKey).length, 0)
    // Outbound operator reply is blocked after STOP.
    const afterStopConv = await chat.load(collideA)
    assert(afterStopConv)
    assert.equal(await chat.reply(collideA, afterStopConv.version, 'Too late', opId), false)
    // Repeated STOP stays silent 204 with zero duplicate actions or POSTs.
    assert.equal((await postBrowser(appA, '/api/customer/stop', { text: 'STOP' }, cookieA)).status, 204)
    assert.equal((await actionsFor(demoA, 'col-a')).length, 1)
    assert.equal(posts.filter(p => p.awb === 'COLLIDE-AWB-19A' && p.key === bindingA.apiKey).length, 1)

    // STOP after eligible business closure + linked shipment + NULL conversation_id.
    stage('demo_19a_closed_linked_unidentified_and_null_conversation')
    const closedRef = await seedDemoChat(bindingA, 'closed-stop-19a', 'AWB-CLOSED-19A', '+919822220020')
    const linkedRef = await seedDemoChat(bindingA, 'linked-stop-19a', 'AWB-LINKED-19A', '+919822220020')
    const otherCustRef = await seedDemoChat(bindingA, 'other-cust-19a', 'AWB-OTHER-CUST-19A', '+919822220099')
    // Close closedRef as resolved BEFORE issuing/using session STOP.
    const closedCookie = await issueCookie(appDefaultDisabled, closedRef)
    await pool.query(`UPDATE conversations SET state='resolved',close_reason='resolved',closed_at=clock_timestamp() WHERE conversation_id=$1`, [closedRef.id])
    // Default-disabled browser auth commits local STOP with zero provider calls!
    const postsBeforeDisabledStop = posts.length
    assert.equal((await postBrowser(appDefaultDisabled, '/api/customer/stop', { text: 'STOP' }, closedCookie)).status, 204)
    assert.equal(posts.length, postsBeforeDisabledStop)
    assert.equal((await chat.load(closedRef))?.suppressed, true)
    assert.equal((await chat.load(linkedRef))?.suppressed, true)
    assert.equal((await chat.load(otherCustRef))?.suppressed, false)
    const [closedOptOut] = await actionsFor(demoA, 'closed-stop-19a')
    assert.equal(closedOptOut.conversation_id, null)
    assert.equal(closedOptOut.state, 'pending')
    // Customer logs out before worker runs; previously committed opt-outs still complete with NO active session!
    assert.equal((await postBrowser(appDefaultDisabled, '/api/customer/auth/logout', {}, closedCookie)).status, 204)
    await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    assert.equal((await actionsFor(demoA, 'closed-stop-19a'))[0].state, 'succeeded')
    assert.equal((await actionsFor(demoA, 'linked-stop-19a'))[0].state, 'succeeded')
    assert.equal(posts.filter(p => p.awb === 'AWB-CLOSED-19A').length, 1)
    assert.equal(posts.filter(p => p.awb === 'AWB-LINKED-19A').length, 1)
    assert.equal((await actionsFor(demoA, 'other-cust-19a')).length, 0)
    // Verify timeline event persisted cleanly with conversation_id NULL.
    const nullConvEvents = await pool.query(
      `SELECT event_type,conversation_id FROM timeline_events
       WHERE tenant_id=$1 AND ndr_id='closed-stop-19a' AND action_id=$2`,
      [demoA, closedOptOut.action_id],
    )
    assert(nullConvEvents.rows.some(r => r.event_type === 'action_succeeded' && r.conversation_id === null))

    // Unidentified shipment-level suppression affects only that NDR (no customer_ref, no proactive opening).
    const seedUnidentified = async (ndr: string, awb: string): Promise<Ref> => {
      const id = randomUUID()
      await pool.query(
        `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
         VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',clock_timestamp(),'Kora Apparel','open','en',NULL)`,
        [demoA, ndr, awb],
      )
      await pool.query(
        `INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,language)
         VALUES ($1,'demo',$2,$3,'en')`,
        [demoA, id, ndr],
      )
      return { tenant: demoA, scope: 'demo', id }
    }
    const unidA = await seedUnidentified('unid-a', 'AWB-UNID-A')
    const unidB = await seedUnidentified('unid-b', 'AWB-UNID-B')
    assert((await recordStop(baseStore, unidA)).suppressed)
    assert.equal((await chat.load(unidA))?.suppressed, true)
    assert.equal((await chat.load(unidB))?.suppressed, false)
    assert.equal((await actionsFor(demoA, 'unid-a')).length, 1)
    assert.equal((await actionsFor(demoA, 'unid-b')).length, 0)

    // Duplicate concurrent worker claims produce exactly one POST.
    stage('demo_19a_duplicate_workers_and_failures')
    await Promise.all([
      deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true }),
      deliveryWorkerPass({ pool: second, config, demoCredential: bindingA, budget: budget() }, deliveryB, { evaluator: false, demo: true }),
    ])
    assert.equal(posts.filter(p => p.awb === 'AWB-UNID-A').length, 1)

    // Reset rolling quota window before the failure matrix so the 24/30 background cap
    // does not starve read-back GETs; we verify the 24/30 cap and 429 cooldown explicitly below.
    await pool.query('DELETE FROM tms_rate_limits WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])

    // Remote HTTP 500, HTTP 429 shared cooldown, timeout after acceptance, and contradictory/reversal evidence.
    const failureCases = [
      ['p500', 'AWB-DEMO-P500', 'post_500', 'uncertain', 1],
      ['timeout', 'AWB-DEMO-TO', 'post_timeout', 'uncertain', 1],
      ['lost', 'AWB-DEMO-LOST', 'post_lost', 'uncertain', 1],
      ['b500', 'AWB-DEMO-B500', 'baseline_500', 'pending', 0],
      ['alias', 'AWB-DEMO-ALIAS', 'contradictory_alias', 'uncertain', 1],
      ['rev', 'AWB-DEMO-REV', 'reversal_event', 'uncertain', 1],
      ['already', 'AWB-DEMO-ALREADY', 'already_opted_out', 'blocked', 0],
    ] as const
    for (const [idx, [label, awb, mode, expectState, expectPosts]] of failureCases.entries()) {
      stateOf(bindingA.apiKey, awb).mode = mode
      const ref = await seedDemoChat(bindingA, 'fail-' + label, awb, '+9198222300' + String(idx + 1).padStart(2, '0'))
      assert((await recordStop(baseStore, ref)).suppressed)
      await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
      const [act] = await actionsFor(demoA, 'fail-' + label)
      assert.equal(act.state, expectState, `mode=${mode}`)
      assert.equal(posts.filter(p => p.awb === awb).length, expectPosts, `posts for mode=${mode}`)
      assert.equal((await chat.load(ref))?.suppressed, true, `local suppression preserved for ${mode}`)
      if (mode === 'already_opted_out') {
        const events = await pool.query(
          `SELECT event_type FROM timeline_events WHERE tenant_id=$1 AND ndr_id=$2`,
          [demoA, 'fail-' + label],
        )
        assert(events.rows.some(r => r.event_type === 'action_already_suppressed'))
      }
      // Subsequent worker pass never replays uncertain or blocked-review mutations.
      if (expectState !== 'pending') {
        await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
        assert.equal(posts.filter(p => p.awb === awb).length, expectPosts, `no replay for ${mode}`)
      } else {
        // Baseline 500 recovers cleanly once provider recovers.
        stateOf(bindingA.apiKey, awb).mode = 'ok'
        await waitDue(demoA, 'fail-' + label)
        await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
        assert.equal((await actionsFor(demoA, 'fail-' + label))[0].state, 'succeeded')
      }
    }

    // Explicitly verify the shared 24/30 quota cap reserves 6 slots for interactive requests.
    await pool.query('DELETE FROM tms_rate_limits WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])
    const bgLimiter = postgresLimiter(pool, config)
    const quotaId = bgLimiter.fingerprint(bindingA.apiKey)
    for (let i = 0; i < 24; i++) assert.equal((await bgLimiter.tryAcquire(quotaId, 'background')).kind, 'admitted')
    assert.equal((await bgLimiter.tryAcquire(quotaId, 'background')).kind, 'deferred')
    assert.equal((await bgLimiter.tryAcquire(quotaId, 'interactive')).kind, 'admitted')
    await pool.query('DELETE FROM tms_rate_limits WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])

    // Restart after dispatch marker: expired marked lease transitions to uncertain with 0 replays.
    const crashRef = await seedDemoChat(bindingA, 'crash-19a', 'AWB-DEMO-CRASH', '+919822240001')
    assert((await recordStop(baseStore, crashRef)).suppressed)
    const onPost = gate()
    const releasePost = gate()
    interceptPost = async (_key, awb) => {
      if (awb === 'AWB-DEMO-CRASH') {
        onPost.open()
        await releasePost.wait
      }
    }
    const inFlight = deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    try {
      await Promise.race([onPost.wait, inFlight.then(() => assert.fail('Expected marked demo opt-out'))])
      await pool.query(
        `UPDATE actions SET lease_expires_at=clock_timestamp()
         WHERE tenant_id=$1 AND ndr_id='crash-19a' AND dispatch_started_at IS NOT NULL`,
        [demoA],
      )
      await deliveryWorkerPass({ pool: second, config, demoCredential: bindingA, budget: budget() }, deliveryB, { evaluator: false, demo: true })
    } finally {
      releasePost.open()
      interceptPost = async () => {}
    }
    await inFlight
    const [crashAct] = await actionsFor(demoA, 'crash-19a')
    assert.equal(crashAct.state, 'uncertain')
    assert.equal(crashAct.outcome_code, 'lease_expired')
    assert.equal(posts.filter(p => p.awb === 'AWB-DEMO-CRASH').length, 1)
    assert.equal((await chat.load(crashRef))?.suppressed, true)

    // Unresolved demo opt-out actions (including conversation_id NULL) stay visible in ops needs_review queue.
    const opsNeedsReview = await appA.request('/api/ops/conversations?queue=needs_review', {
      headers: { Cookie: opCookieHeader },
    })
    assert.equal(opsNeedsReview.status, 200)
    const reviewBody = await opsNeedsReview.json() as { conversations: { awb: string; has_uncertain_or_blocked_action: boolean }[] }
    assert(reviewBody.conversations.some(c => c.awb === 'AWB-DEMO-CRASH' && c.has_uncertain_or_blocked_action))

    // HTTP 429 shared PostgreSQL cooldown blocks a subsequent call with the same credential fingerprint.
    const rateRef = await seedDemoChat(bindingA, 'rate-429-19a', 'AWB-DEMO-429', '+919822240002')
    const after429Ref = await seedDemoChat(bindingA, 'rate-after-19a', 'AWB-DEMO-AFTER-429', '+919822240003')
    stateOf(bindingA.apiKey, 'AWB-DEMO-429').mode = 'post_429'
    assert((await recordStop(baseStore, rateRef)).suppressed)
    await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    assert.equal((await actionsFor(demoA, 'rate-429-19a'))[0].state, 'uncertain')
    assert((await recordStop(baseStore, after429Ref)).suppressed)
    await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    assert.equal((await actionsFor(demoA, 'rate-after-19a'))[0].state, 'pending')
    assert.equal(gets.filter(g => g.awb === 'AWB-DEMO-AFTER-429').length, 0)
    assert.equal(posts.filter(p => p.awb === 'AWB-DEMO-AFTER-429').length, 0)
    // Shared cooldown also blocks evaluator reads with the same credential fingerprint!
    const sharedEvalAdmission = await secondReliability.readShipment(
      fakeFetch, bindingA.apiKey, 'AWB-DEMO-AFTER-429', { priority: 'interactive', maxAttempts: 1, deferRateLimit: true },
    )
    assert.equal(sharedEvalAdmission.kind, 'rate_limit')
    assert.equal(sharedEvalAdmission.rateLimitSource, 'upstream')

    // Zero cross-tenant or cross-scope interference: demo worker pass with EVAL_ENABLED=false never touches demo-b or evaluator opt-outs.
    const otherDemoRef = await seedDemoChat(bindingB, 'demo-b-untouched', 'AWB-DEMO-B-UNTOUCHED', '+919822240010')
    assert((await recordStop(baseStore, otherDemoRef)).suppressed)
    const evalOptKey = 'SYNTHETIC-EVAL-OPT-ONLY-19A'
    const evalOptRef = await chat.start(evalReader, { scope: 'evaluator', awb: 'AWB-EVAL-OPT-19A', apiKey: evalOptKey })
    assert(evalOptRef)
    assert((await recordStop(baseStore, evalOptRef)).suppressed)
    await pool.query('UPDATE tms_rate_limits SET cooldown_until_ms=NULL WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])
    const untouchedA = await seedDemoChat(bindingA, 'demo-a-after-cd', 'AWB-DEMO-A-AFTER-CD', '+919822240011')
    assert((await recordStop(baseStore, untouchedA)).suppressed)
    await deliveryWorkerPass({ ...baseStore, demoCredential: bindingA, budget: budget() }, deliveryA, { evaluator: false, demo: true })
    assert.equal((await actionsFor(demoB, 'demo-b-untouched'))[0].state, 'pending')
    assert.equal((await actionsFor(evalOptRef.tenant, 'eval-19a-AWB-EVAL-OPT-19A'))[0].state, 'pending')
    assert.equal(posts.filter(p => p.key === bindingB.apiKey || p.key === evalOptKey).length, 0)
    // Shared background worker quota leaves 6 interactive slots (24/30 cap) intact.
    assert.equal((await actionsFor(demoA, 'demo-a-after-cd'))[0].state, 'succeeded')

    // Remove unused var warning cleanly.
    void operatorCookie

    // No credentials leaked to logs, warnings or errors.
    const combinedLogs = JSON.stringify({ warnLogs, errorLogs })
    assert(!combinedLogs.includes(secretSentinel))
    assert(!combinedLogs.includes(wrongKeySentinel))
    assert(!combinedLogs.includes(otherTenantKey))
    assert(!combinedLogs.includes(evalKey))
    assert.equal(unexpectedGlobalFetch, 0)
  } finally {
    globalThis.fetch = origFetch
    console.warn = origWarn
    console.error = origError
  }
}

export async function demoWorkerFairnessChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  stage('demo_19a_worker_fairness')
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const baseStore: Store = { pool, config }
  const demoA = 'demo-fair-alpha'
  const demoB = 'demo-fair-beta'
  const bindingA = { tenant: demoA, apiKey: 'SYNTHETIC-FAIR-DEMO-A-19A' }
  const bindingB = { tenant: demoB, apiKey: 'SYNTHETIC-FAIR-DEMO-B-19A' }
  for (const [tenant, key] of [[demoA, bindingA.apiKey], [demoB, bindingB.apiKey]] as const) {
    await pool.query(
      `INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)`,
      [tenant, config.digest('tenant', key)],
    )
  }
  const shipments = new Map<string, boolean>()
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const key = new Headers(init?.headers).get('authorization')?.slice(7) ?? ''
    if (url.pathname === '/v1/ndr') {
      const awb = url.searchParams.get('awb') ?? ''
      return Response.json({
        data: [{
          awb, ndr_id: 'fair-' + awb, reason_code: 'CUSTOMER_NOT_REACHABLE',
          brand: 'synthetic', status: 'open', attempted_at: '2026-12-25T00:00:00Z',
          customer: { preferred_language: 'en', phone: '+919833333333' },
        }],
        next_page: null,
      })
    }
    const awb = decodeURIComponent(url.pathname.split('/')[3]!)
    const stateKey = `${key}::${awb}`
    if (init?.method === 'GET') {
      const optedOut = shipments.get(stateKey) ?? false
      return Response.json({ awb, status: 'ndr', opted_out: optedOut, timeline: optedOut ? [{ event: 'opted_out' }] : [] })
    }
    shipments.set(stateKey, true)
    return Response.json({ awb, status: 'ndr', opted_out: true })
  }
  const reliability = createTmsReliability({ limiter: postgresLimiter(pool, config) })
  const delivery = createDeliveryClient(fakeFetch, reliability, sandboxDeliveryEvidence)
  const evalReader = createTmsClient({ fetch: fakeFetch, reliability, maxAttempts: 1 })
  const chat = conversations(pool, config)
  const fairStore: Store = { ...baseStore, demoCredential: bindingA }

  const actionsFor = async (tenant: string, ndr: string) =>
    (await pool.query(
      `SELECT action_id,state,outcome_code FROM actions WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY created_at`,
      [tenant, ndr],
    )).rows

  const createDemoPending = async (binding: typeof bindingA, ndr: string, awb: string, phone: string) => {
    await pool.query(
      `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
       VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',clock_timestamp(),'Kora Apparel','open','en',$4)`,
      [binding.tenant, ndr, awb, config.customer(binding.tenant, phone)],
    )
    assert.equal(await openDemoConversation(baseStore, {
      tenant: binding.tenant, credentialFingerprint: config.digest('tenant', binding.apiKey),
    }, ndr), 'created')
    const { rows: [conv] } = await pool.query<{ id: string }>(
      'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
      [binding.tenant, ndr],
    )
    assert(conv)
    const ref: Ref = { tenant: binding.tenant, scope: 'demo', id: conv.id }
    assert((await recordStop(baseStore, ref)).suppressed)
    const [act] = await actionsFor(binding.tenant, ndr)
    await delay(5)
    return { ref, actionId: act.action_id as string, ndr }
  }
  const createEvalPending = async (awb: string, key: string) => {
    const ref = await chat.start(evalReader, { scope: 'evaluator', awb, apiKey: key })
    assert(ref)
    assert((await recordStop(baseStore, ref)).suppressed)
    const ndr = 'fair-' + awb
    const [act] = await actionsFor(ref.tenant, ndr)
    await delay(5)
    return { ref, actionId: act.action_id as string, ndr }
  }
  const markExpired = async (actionId: string, leaseExpiresAt: string) => {
    await pool.query(
      `UPDATE actions SET state='processing',lease_token=gen_random_uuid(),
         lease_expires_at=$2::timestamptz,dispatch_started_at=$2::timestamptz-interval '30 seconds',attempt_count=1
       WHERE action_id=$1`,
      [actionId, leaseExpiresAt],
    )
  }

  // Unrelated demo-b row must never be selected or mutated.
  const otherDemo = await createDemoPending(bindingB, 'fair-b-untouched', 'AWB-FAIR-B', '+919822259999')

  // 1. Pending opt-outs: 5 older demo rows + 1 newer evaluator row.
  const fairDemoPending = []
  for (let i = 0; i < 5; i++) {
    fairDemoPending.push(await createDemoPending(bindingA, `fair-demo-opt-${i}`, `AWB-FAIR-DEMO-OPT-${i}`, `+91982225000${i}`))
  }
  const newerEvalPending = await createEvalPending('AWB-FAIR-EVAL-NEW', 'SYNTHETIC-EVAL-FAIR-NEW-19A')

  const optBothDemoHeavy = await optOutTargets(fairStore, undefined, { evaluator: true, demo: true })
  assert.deepEqual(optBothDemoHeavy.filter(r => r.scope === 'demo').map(r => r.action),
    fairDemoPending.slice(0, 2).map(r => r.actionId))
  assert.deepEqual(optBothDemoHeavy.filter(r => r.scope === 'evaluator').map(r => r.action), [newerEvalPending.actionId])
  assert.equal(optBothDemoHeavy.length, 3)

  const optDemoOnly = await optOutTargets(fairStore, undefined, { evaluator: false, demo: true })
  assert.deepEqual(optDemoOnly.map(r => r.action), fairDemoPending.slice(0, 4).map(r => r.actionId))

  const targetedDemo = await optOutTargets(fairStore, { ...fairDemoPending[2]!.ref, ndr: fairDemoPending[2]!.ndr },
    { evaluator: true, demo: true })
  assert.deepEqual(targetedDemo.map(r => r.action), [fairDemoPending[2]!.actionId])

  await deliveryWorkerPass({ ...fairStore, budget: budget() }, delivery, { evaluator: true, demo: true })
  assert.equal((await actionsFor(newerEvalPending.ref.tenant, newerEvalPending.ndr))[0].state, 'succeeded')
  assert.equal((await actionsFor(demoA, fairDemoPending[0]!.ndr))[0].state, 'succeeded')
  assert.equal((await actionsFor(demoA, fairDemoPending[1]!.ndr))[0].state, 'succeeded')
  await pool.query('DELETE FROM tms_rate_limits WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])
  await deliveryWorkerPass({ ...fairStore, budget: budget() }, delivery, { evaluator: false, demo: true })
  for (let i = 2; i < 5; i++) assert.equal((await actionsFor(demoA, fairDemoPending[i]!.ndr))[0].state, 'succeeded')
  await pool.query('DELETE FROM tms_rate_limits WHERE quota_ref=$1', [config.digest('quota', bindingA.apiKey)])

  // 2. Pending opt-outs reverse: 5 older evaluator rows + 1 newer demo row.
  const fairEvalPending = []
  for (let i = 0; i < 5; i++) {
    fairEvalPending.push(await createEvalPending(`AWB-FAIR-EVAL-OPT-${i}`, `SYNTHETIC-EVAL-FAIR-19A-${i}`))
  }
  const newerDemoPending = await createDemoPending(bindingA, 'fair-demo-new', 'AWB-FAIR-DEMO-NEW', '+919822250010')

  const optBothEvalHeavy = await optOutTargets(fairStore, undefined, { evaluator: true, demo: true })
  assert.deepEqual(optBothEvalHeavy.filter(r => r.scope === 'evaluator').map(r => r.action),
    fairEvalPending.slice(0, 2).map(r => r.actionId))
  assert.deepEqual(optBothEvalHeavy.filter(r => r.scope === 'demo').map(r => r.action), [newerDemoPending.actionId])
  assert.equal(optBothEvalHeavy.length, 3)

  const optEvalOnly = await optOutTargets(fairStore, undefined, { evaluator: true, demo: false })
  assert.deepEqual(optEvalOnly.map(r => r.action), fairEvalPending.slice(0, 4).map(r => r.actionId))

  await deliveryWorkerPass({ ...fairStore, budget: budget() }, delivery, { evaluator: true, demo: true })
  assert.equal((await actionsFor(demoA, newerDemoPending.ndr))[0].state, 'succeeded')
  assert.equal((await actionsFor(fairEvalPending[0]!.ref.tenant, fairEvalPending[0]!.ndr))[0].state, 'succeeded')
  assert.equal((await actionsFor(fairEvalPending[1]!.ref.tenant, fairEvalPending[1]!.ndr))[0].state, 'succeeded')

  // 3. Expired marked deliveries: 5 older demo rows + 1 newer evaluator row.
  const expDemoPending = []
  for (let i = 0; i < 5; i++) {
    const item = await createDemoPending(bindingA, `fair-exp-demo-${i}`, `AWB-FAIR-EXP-DEMO-${i}`, `+91982225010${i}`)
    await markExpired(item.actionId, `2020-02-01T00:00:0${i + 1}Z`)
    expDemoPending.push(item)
  }
  const expEvalNew = await createEvalPending('AWB-FAIR-EXP-EVAL-NEW', 'SYNTHETIC-EVAL-EXP-NEW-19A')
  await markExpired(expEvalNew.actionId, '2021-02-01T00:00:00Z')

  const expBothDemoHeavy = await expiredDeliveryTargets(fairStore, { evaluator: true, demo: true })
  assert.deepEqual(expBothDemoHeavy.filter(r => r.scope === 'demo').map(r => r.action),
    expDemoPending.slice(0, 2).map(r => r.actionId))
  assert.deepEqual(expBothDemoHeavy.filter(r => r.scope === 'evaluator').map(r => r.action), [expEvalNew.actionId])
  assert.equal(expBothDemoHeavy.length, 3)

  const expDemoOnly = await expiredDeliveryTargets(fairStore, { evaluator: false, demo: true })
  assert.deepEqual(expDemoOnly.map(r => r.action), expDemoPending.slice(0, 4).map(r => r.actionId))

  await deliveryWorkerPass({ ...fairStore, pool: second, budget: budget() }, delivery, { evaluator: true, demo: true })
  assert.equal((await actionsFor(expEvalNew.ref.tenant, expEvalNew.ndr))[0].state, 'uncertain')
  assert.equal((await actionsFor(demoA, expDemoPending[0]!.ndr))[0].state, 'uncertain')
  assert.equal((await actionsFor(demoA, expDemoPending[1]!.ndr))[0].state, 'uncertain')
  await deliveryWorkerPass({ ...fairStore, pool: second, budget: budget() }, delivery, { evaluator: false, demo: true })
  for (let i = 2; i < 5; i++) assert.equal((await actionsFor(demoA, expDemoPending[i]!.ndr))[0].state, 'uncertain')

  // 4. Expired marked deliveries reverse: 5 older evaluator rows + 1 newer demo row.
  const expEvalPending = []
  for (let i = 0; i < 5; i++) {
    const item = await createEvalPending(`AWB-FAIR-EXP-EVAL-${i}`, `SYNTHETIC-EVAL-EXP-19A-${i}`)
    await markExpired(item.actionId, `2019-02-01T00:00:0${i + 1}Z`)
    expEvalPending.push(item)
  }
  const expDemoNew = await createDemoPending(bindingA, 'fair-exp-demo-new', 'AWB-FAIR-EXP-DEMO-NEW', '+919822250200')
  await markExpired(expDemoNew.actionId, '2019-06-01T00:00:00Z')

  const expBothEvalHeavy = await expiredDeliveryTargets(fairStore, { evaluator: true, demo: true })
  assert.deepEqual(expBothEvalHeavy.filter(r => r.scope === 'evaluator').map(r => r.action),
    expEvalPending.slice(0, 2).map(r => r.actionId))
  assert.deepEqual(expBothEvalHeavy.filter(r => r.scope === 'demo').map(r => r.action), [expDemoNew.actionId])
  assert.equal(expBothEvalHeavy.length, 3)

  const expEvalOnly = await expiredDeliveryTargets(fairStore, { evaluator: true, demo: false })
  assert.deepEqual(expEvalOnly.map(r => r.action), expEvalPending.slice(0, 4).map(r => r.actionId))

  await deliveryWorkerPass({ ...fairStore, pool: second, budget: budget() }, delivery, { evaluator: true, demo: true })
  assert.equal((await actionsFor(demoA, expDemoNew.ndr))[0].state, 'uncertain')
  assert.equal((await actionsFor(demoA, expDemoNew.ndr))[0].outcome_code, 'lease_expired')
  assert.equal((await actionsFor(demoB, otherDemo.ndr))[0].state, 'pending')
}
