import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool, type PoolClient, type PoolConfig } from 'pg'
import { provisionDesk, verifyDesk } from '../scripts/sandbox-desk.ts'
import { createCustomerTurnAdapter } from '../server/customer-turn.ts'
import { createDemoClients } from '../server/eval.ts'
import { advanceReattempt, recoverAbandonedReattempts } from '../server/reattempt.ts'
import { authorizeDispatch, claimAction } from '../server/persistence/actions.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { claimJob, claimNextJob, completeJob } from '../server/persistence/jobs.ts'
import { confirmProposal, loadProposal } from '../server/persistence/proposals.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { bindTenant, inTransaction, lockTenant, readConversation, type Ref } from '../server/persistence/records.ts'
import { createSandboxDesk, deskCredential, deskValidator, readyDesks, retireExpiredDesk, type DeskStore } from '../server/persistence/sandbox-desk.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

export type BarrierOutcome = 'pending' | 'fulfilled' | 'rejected'

export type BarrierDiagnostics = {
  barrier_id: string
  expected_blockers: number
  observed_blockers: number
  settled_before_barrier: boolean
  operation_outcome: BarrierOutcome | 'mixed'
  fulfilled_count: number
  rejected_count: number
  pending_count: number
  caller_source?: string
}

export type ConcurrencyDiagnostics = {
  provider_gets?: number
  provider_posts?: number
  provider_fixture_posts?: number
  provider_logical_bookings?: number
  quota_reservations?: number
  action_state?: string | null
  action_outcome?: string | null
  action_block_reason?: string | null
  dispatch_started?: boolean
  barrier?: BarrierDiagnostics
}

type TrackedOperation = { readonly outcome: () => BarrierOutcome }

function trackPending(promise: Promise<unknown>): TrackedOperation {
  let state: BarrierOutcome = 'pending'
  promise.then(
    () => { state = 'fulfilled' },
    () => { state = 'rejected' },
  )
  return { outcome: () => state }
}

function summarizeOutcomes(competing: TrackedOperation[]) {
  let fulfilled_count = 0
  let rejected_count = 0
  let pending_count = 0
  for (const op of competing) {
    const state = op.outcome()
    if (state === 'fulfilled') fulfilled_count++
    else if (state === 'rejected') rejected_count++
    else pending_count++
  }
  const settled_before_barrier = fulfilled_count + rejected_count > 0
  const operation_outcome: BarrierDiagnostics['operation_outcome'] =
    fulfilled_count > 0 && rejected_count > 0 ? 'mixed'
      : fulfilled_count > 0 ? 'fulfilled'
        : rejected_count > 0 ? 'rejected'
          : 'pending'
  return { fulfilled_count, rejected_count, pending_count, settled_before_barrier, operation_outcome }
}

function extractCallerSource(skipFn: (...args: never[]) => unknown): string | undefined {
  const holder = { stack: '' }
  Error.captureStackTrace(holder, skipFn)
  for (const line of holder.stack.split('\n')) {
    const match = /[\\/](?:tests|server|scripts)[\\/][^:\s]*?([A-Za-z0-9_.-]+\.(?:ts|mts|js|mjs)):(\d+):\d+/.exec(line)
    if (match) return `${match[1]}:${match[2]}`
  }
  return undefined
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

function makeBudget(timeoutMs = 10_000) {
  const signal = AbortSignal.timeout(timeoutMs)
  const deadlineMs = Date.now() + timeoutMs
  return { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() }
}

async function waitForBlockers(
  client: PoolClient,
  count: number,
  options: {
    barrierId: string
    competing: TrackedOperation[]
    onFailure?: (diag: BarrierDiagnostics) => void
  },
) {
  const callerSource = extractCallerSource(waitForBlockers)
  const deadline = performance.now() + 5_000
  let observed = 0
  do {
    await client.query('SELECT pg_stat_clear_snapshot()')
    const { rows: [row] } = await client.query<{ blocked: number }>(`WITH RECURSIVE waiters(pid) AS (
      SELECT pg_backend_pid() UNION
      SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid=ANY(pg_blocking_pids(a.pid))
      WHERE a.datname=current_database()
    ) SELECT count(*)::int - 1 AS blocked FROM waiters`)
    observed = row?.blocked ?? 0
    if (observed >= count) return
    const progress = summarizeOutcomes(options.competing)
    if (options.competing.length >= count && progress.pending_count < count) break
    await delay(10)
  } while (performance.now() < deadline)
  const summary = summarizeOutcomes(options.competing)
  const diag: BarrierDiagnostics = {
    barrier_id: options.barrierId,
    expected_blockers: count,
    observed_blockers: observed,
    ...summary,
    ...(callerSource ? { caller_source: callerSource } : {}),
  }
  options.onFailure?.(diag)
  throw new assert.AssertionError({
    message: `Barrier wait failed: ${diag.barrier_id} expected=${diag.expected_blockers} observed=${diag.observed_blockers} settled=${diag.settled_before_barrier} outcome=${diag.operation_outcome}${diag.caller_source ? ` at ${diag.caller_source}` : ''}`,
    operator: 'fail',
    stackStartFn: waitForBlockers,
  })
}

function createFakeSandboxTms(options: {
  deskKey: string
  controlKey: string
  prefix?: string
  onReadShipment?: (awb: string) => Promise<Response | void>
  onWriteReattempt?: (awb: string, body: Record<string, unknown>, idempotencyKey: string) => Promise<Response | void>
  failFixturePost?: () => boolean
}) {
  const prefix = options.prefix ?? 'CONCUR'
  const records = new Map<string, object>()
  const shipments = new Map<string, Record<string, unknown> & { timeline: object[] }>()
  const posts: Array<{ awb: string; action: string; body: Record<string, unknown>; idempotencyKey: string }> = []
  const reattemptByKey = new Map<string, { awb: string; body: Record<string, unknown> }>()
  let gets = 0
  let fixturePosts = 0
  let seq = 0

  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer ' + options.controlKey && url.pathname === '/v1/ndr') {
      gets++
      return Response.json({ data: [], next_page: null })
    }
    assert.equal(auth, 'Bearer ' + options.deskKey)
    assert(!url.href.includes(options.deskKey))
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    if (url.pathname === '/v1/sandbox/ndr') {
      fixturePosts++
      if (options.failFixturePost?.()) return new Response('', { status: 503 })
      const id = ++seq
      const awb = prefix + id
      const data = { awb, ndr_id: prefix.toLowerCase() + '-ndr-' + id,
        reason_code: body.reason_code, attempted_at: new Date().toISOString() }
      records.set(awb, { ...data, status: 'open', brand: 'Concurrency',
        customer: { preferred_language: body.language, phone: String(9700000000 + id) } })
      shipments.set(awb, { awb, status: 'ndr', timeline: [], payment_mode: 'cod', opted_out: false,
        address: { line1: '10 Test Road', landmark: 'Main Gate', city: 'Chennai', pincode: '600012' } })
      return Response.json(data, { status: 201 })
    }
    if (url.pathname === '/v1/ndr') {
      gets++
      const target = records.get(url.searchParams.get('awb')!)
      return Response.json({ data: target ? [target] : [], next_page: null })
    }
    const [, , type, awb, action] = url.pathname.split('/')
    if (type === 'pincodes') {
      gets++
      return Response.json({ pincode: awb, serviceable: awb === '600010' })
    }
    assert.equal(type, 'shipments')
    const shipment = shipments.get(awb!)
    if (!shipment) return new Response(null, { status: 404 })
    if (!action) {
      gets++
      const custom = await options.onReadShipment?.(awb!)
      if (custom) return custom
      return Response.json(shipment)
    }
    const idempotencyKey = new Headers(init?.headers).get('idempotency-key')
    assert(idempotencyKey)
    posts.push({ awb: awb!, action, body, idempotencyKey })
    if (action === 'reattempt') {
      const dedupKey = `${awb!}:${idempotencyKey}`
      const existing = reattemptByKey.get(dedupKey)
      if (existing) {
        assert.deepEqual(existing.body, body)
      } else {
        reattemptByKey.set(dedupKey, { awb: awb!, body })
        shipment.timeline.push({ event: 'reattempt_scheduled', date: body.date, slot: body.slot, idempotency_key: idempotencyKey })
      }
      const custom = await options.onWriteReattempt?.(awb!, body, idempotencyKey)
      if (custom) return custom
      return Response.json({ awb, status: 'ok', date: body.date, slot: body.slot, idempotency_key: idempotencyKey })
    }
    if (action === 'address') {
      shipment.address = body
      shipment.timeline.push({ event: 'address_updated' })
      return Response.json({ awb, status: 'address_updated', address: body })
    }
    if (action === 'payment-mode') {
      const result = { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending',
        payment_link: 'https://payments.invalid/test', payment_link_sent: true }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'payment_link_sent' })
      return Response.json(result)
    }
    if (action === 'rto') {
      const result = { awb, status: 'rto_confirmed', rto_initiated: true, rto_completed: false }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'rto_confirmed' })
      return Response.json(result)
    }
    assert.equal(action, 'opt-out')
    shipment.opted_out = true
    shipment.status = 'opted_out'
    return Response.json({ awb, status: 'opted_out', opted_out: true })
  }

  return {
    request, records, shipments, posts,
    getCounts: () => ({ gets, posts: posts.length, fixturePosts, logicalBookings: reattemptByKey.size }),
  }
}

function makeAdmittingTransport(onReserve?: () => void) {
  return createTmsReliability({
    limiter: {
      tryAcquire: () => {
        onReserve?.()
        return { kind: 'admitted' }
      },
      imposeCooldown() {},
    },
  })
}

// Create a real v1 pending reattempt action through the same persistence path
// used by conversation confirmation (next_retry_at defaults to now(), immediately
// claimable without illegally updating a pending row under guard_action()).
async function preparePendingReattempt(
  store: DeskStore,
  turn: ReturnType<typeof createCustomerTurnAdapter>,
  ref: Ref,
  token: string,
  proposalText = 'Monday morning',
  confirmText = 'Yes, Monday morning',
) {
  assert.equal((await turn.message(token, proposalText, ref.id)).kind, 'accepted')
  const chat = conversations(store.pool, store.config)
  const inbound = await chat.inbound(ref, confirmText, undefined, { pendingIntent: 'unrelated' })
  assert.equal(inbound.accepted, true)
  const row = await chat.load(ref)
  assert(row)
  const prop = await loadProposal(store, ref)
  assert(prop && prop.status === 'presented' && prop.value.kind === 'reattempt')
  const actionId = await confirmProposal(store, ref, {
    version: row.version,
    proposal: prop.version,
    decision: 'confirm',
    shipmentReattempt: true,
  })
  assert(actionId)
  return actionId
}

async function readAssistantMessages(
  pool: Pool,
  config: ReturnType<typeof persistenceConfig>,
  tenant: string,
  conversationId: string,
) {
  const { rows } = await pool.query<{ sequence_no: string; content_ciphertext: Buffer }>(
    `SELECT sequence_no::text,content_ciphertext FROM messages
     WHERE tenant_id=$1 AND conversation_id=$2 AND actor='assistant' AND content_ciphertext IS NOT NULL
     ORDER BY sequence_no`,
    [tenant, conversationId],
  )
  return rows.map(row => ({
    seq: row.sequence_no,
    text: config.open('message', [tenant, conversationId, row.sequence_no, 'assistant'], row.content_ciphertext),
  }))
}

export async function sandboxDeskConcurrencyChecks(
  pool: Pool,
  testOptions: PoolConfig,
  stage: (s: string) => void,
  onDiagnostics?: (d: ConcurrencyDiagnostics) => void,
) {
  const poolA = new Pool({ ...testOptions, max: 5 })
  const poolB = new Pool({ ...testOptions, max: 5 })
  const barrierPool = new Pool({ ...testOptions, max: 2 })
  const fixedNow = new Date('2026-12-26T10:00:00+05:30') // Saturday IST: Monday 2026-12-28 is eligible.
  const controlKey = randomUUID()
  const makeConfig = (overrides: Record<string, string> = {}) => persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SANDBOX_DESK_REMINDER_DELAY_MS: '5000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '7000',
    ...overrides,
  })
  const makeEnv = (dbPool: Pool, config: ReturnType<typeof makeConfig>, deskKey: string) => {
    const demoCredential = deskCredential({ SANDBOX_DESK_API_KEY: deskKey }, config)!
    const store: DeskStore = { pool: dbPool, config, demoCredential, businessClock: () => fixedNow }
    return { store, tenant: demoCredential.tenant, fp: config.digest('tenant', deskKey) }
  }

  const makeTurn = (store: DeskStore, request: typeof fetch, transport: ReturnType<typeof makeAdmittingTransport>) =>
    createCustomerTurnAdapter(store, { automatedCustomerTurns: true, demoClients: createDemoClients(request, transport) })
  const reportBarrier = (barrier: BarrierDiagnostics) => {
    onDiagnostics?.({ barrier })
  }

  try {
    // 1. Two starts competing for the last available batch.
    stage('sandbox_concur_competing_starts')
    const cfg1 = makeConfig()
    const key1 = randomUUID()
    const tms1 = createFakeSandboxTms({ deskKey: key1, controlKey, prefix: 'RACE1_' })
    const transport1 = makeAdmittingTransport()
    const env1A = makeEnv(poolA, cfg1, key1)
    const env1B = makeEnv(poolB, cfg1, key1)
    const desk1A = createSandboxDesk(env1A.store, deskValidator({ control: controlKey, request: tms1.request, transport: makeAdmittingTransport() }))
    const desk1B = createSandboxDesk(env1B.store, deskValidator({ control: controlKey, request: tms1.request, transport: makeAdmittingTransport() }))
    assert.equal(await provisionDesk(env1A.store, randomUUID(), controlKey, tms1.request, transport1), 'provisioned')
    assert.equal((await readyDesks(poolA, env1A.store)).rowCount, 1)

    const barrier1 = await barrierPool.connect()
    let startResults: Awaited<ReturnType<typeof desk1A.start>>[]
    try {
      await barrier1.query('BEGIN')
      await lockTenant(barrier1, { tenant: env1A.tenant, scope: 'demo' })
      const startPendingA = desk1A.start()
      const startPendingB = desk1B.start()
      const pending = Promise.all([startPendingA, startPendingB])
      void pending.catch(() => {})
      await waitForBlockers(barrier1, 2, {
        barrierId: 'barrier1_competing_starts',
        competing: [trackPending(startPendingA), trackPending(startPendingB)],
        onFailure: reportBarrier,
      })
      await barrier1.query('COMMIT')
      startResults = await pending
    } catch (error) {
      await barrier1.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier1.release()
    }
    const winners = startResults.filter(r => r.kind === 'ready')
    const losers = startResults.filter(r => r.kind === 'busy')
    assert.equal(winners.length, 1)
    assert.equal(losers.length, 1)
    const winner = winners[0]!
    assert(winner.kind === 'ready' && winner.token)
    assert.equal((await readyDesks(poolA, env1A.store)).rowCount, 0)
    assert.equal((await pool.query(
      'SELECT count(*)::int AS n FROM sandbox_desks WHERE tenant_id=$1 AND token_digest IS NOT NULL',
      [env1A.tenant])).rows[0].n, 1)
    assert.equal((await pool.query(
      'SELECT count(*)::int AS n FROM browser_customer_sessions WHERE tenant_id=$1',
      [env1A.tenant])).rows[0].n, 6)

    // 2. Concurrent valid resumes without duplicate assignment or duplicate reminder scheduling.
    stage('sandbox_concur_valid_resumes')
    const snapDesk = () => pool.query(
      'SELECT batch_id,operator_id,expires_at::text,encode(token_digest,\'hex\') AS td FROM sandbox_desks WHERE tenant_id=$1 ORDER BY batch_id',
      [env1A.tenant])
    const snapSessions = () => pool.query(
      'SELECT conversation_id,encode(token_digest,\'hex\') AS td,expires_at::text FROM browser_customer_sessions WHERE tenant_id=$1 ORDER BY conversation_id',
      [env1A.tenant])
    const snapJobs = () => pool.query(
      'SELECT job_id,conversation_id,kind,state,due_at::text,attempt_count FROM scheduled_jobs WHERE tenant_id=$1 ORDER BY job_id',
      [env1A.tenant])
    const beforeDesk = (await snapDesk()).rows
    const beforeSessions = (await snapSessions()).rows
    const beforeJobs = (await snapJobs()).rows
    assert.equal(beforeJobs.length, 5) // Cases 1-5 bot-owned; case 6 human-owned.

    const resumes = await Promise.all([
      desk1A.start(winner.token), desk1B.start(winner.token),
      desk1A.start(winner.token), desk1B.start(winner.token),
    ])
    for (const r of resumes) {
      assert.equal(r.kind, 'ready')
      assert.equal(r.token, undefined)
      assert.equal(r.exercise.id, winner.exercise.id)
      assert.deepEqual(r.exercise.caseIds, winner.exercise.caseIds)
    }
    // Valid read-only resume completes without blocking on lockTenant.
    const barrier2 = await barrierPool.connect()
    try {
      await barrier2.query('BEGIN')
      await lockTenant(barrier2, { tenant: env1A.tenant, scope: 'demo' })
      const nonBlocking = await desk1B.start(winner.token)
      assert.equal(nonBlocking.kind, 'ready')
      assert.equal(nonBlocking.exercise.id, winner.exercise.id)
      await barrier2.query('COMMIT')
    } catch (error) {
      await barrier2.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier2.release()
    }
    assert.deepEqual((await snapDesk()).rows, beforeDesk)
    assert.deepEqual((await snapSessions()).rows, beforeSessions)
    assert.deepEqual((await snapJobs()).rows, beforeJobs)
    assert.equal(await desk1A.end(winner.token, winner.exercise.id), true)
    assert.equal(await retireExpiredDesk(env1A.store), true)

    // 3. End or revocation racing pre-dispatch authorization (+ truthful reconciliation after dispatch).
    stage('sandbox_concur_end_vs_dispatch_setup')
    let hitBaseline = gate()
    let releaseBaseline = gate()
    let holdBaseline = false
    let hitPost = gate()
    let releasePost = gate()
    let holdPost = false
    let quota3 = 0
    const reserve3 = () => { quota3++ }
    const key3 = randomUUID()
    const cfg3 = makeConfig()
    const tms3 = createFakeSandboxTms({
      deskKey: key3, controlKey, prefix: 'RACE3_',
      async onReadShipment() {
        if (holdBaseline) {
          holdBaseline = false
          hitBaseline.open()
          await releaseBaseline.wait
        }
      },
      async onWriteReattempt() {
        if (holdPost) {
          holdPost = false
          hitPost.open()
          await releasePost.wait
        }
      },
    })
    const syncDiag3 = (extra: ConcurrencyDiagnostics = {}) => {
      const counts = tms3.getCounts()
      onDiagnostics?.({
        provider_gets: counts.gets,
        provider_posts: counts.posts,
        provider_fixture_posts: counts.fixturePosts,
        provider_logical_bookings: counts.logicalBookings,
        quota_reservations: quota3,
        ...extra,
      })
    }
    const env3A = makeEnv(poolA, cfg3, key3)
    const env3B = makeEnv(poolB, cfg3, key3)
    const desk3A = createSandboxDesk(env3A.store, deskValidator({ control: controlKey, request: tms3.request, transport: makeAdmittingTransport(reserve3) }))
    const desk3B = createSandboxDesk(env3B.store, deskValidator({ control: controlKey, request: tms3.request, transport: makeAdmittingTransport(reserve3) }))
    const turn3A = makeTurn(env3A.store, tms3.request, makeAdmittingTransport(reserve3))
    stage('sandbox_concur_end_vs_dispatch_provision')
    syncDiag3()
    const batch3a = randomUUID()
    assert.equal(await provisionDesk(env3A.store, batch3a, controlKey, tms3.request, makeAdmittingTransport(reserve3)), 'provisioned')
    const start3a = await desk3A.start()
    assert(start3a.kind === 'ready' && start3a.token)
    const case3a = start3a.exercise.id
    const caseToken3a = desk3A.caseToken(start3a.token, case3a)
    assert.equal((await turn3A.message(caseToken3a, 'Monday morning', case3a)).kind, 'accepted')
    // 3a: end() commits while baseline read is paused before pre-dispatch authorization -> 0 POSTs.
    stage('sandbox_concur_end_vs_dispatch_baseline')
    syncDiag3()
    holdBaseline = true
    const confirm3aPromise = turn3A.message(caseToken3a, 'Yes, Monday morning', case3a)
    await hitBaseline.wait
    stage('sandbox_concur_end_vs_dispatch_end')
    syncDiag3()
    assert.equal(await desk3B.end(start3a.token, case3a), true)
    stage('sandbox_concur_end_vs_dispatch_authorize')
    syncDiag3()
    releaseBaseline.open()
    const confirm3aResult = await confirm3aPromise
    stage('sandbox_concur_end_vs_dispatch_assert')
    syncDiag3()
    assert.equal(confirm3aResult.kind, 'accepted')
    assert.equal(tms3.posts.length, 0)
    const action3a = (await pool.query<{ action_id: string; state: string; outcome_code: string | null; block_reason: string | null; dispatch_started_at: Date | null }>(
      'SELECT action_id,state,outcome_code,block_reason,dispatch_started_at FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
      [env3A.tenant, case3a])).rows[0]!
    syncDiag3({
      action_state: action3a?.state ?? 'none',
      action_outcome: action3a?.outcome_code ?? 'none',
      action_block_reason: action3a?.block_reason ?? 'none',
      dispatch_started: action3a?.dispatch_started_at !== null,
    })
    assert.equal(action3a.dispatch_started_at, null)
    assert.equal(action3a.state, 'blocked')
    assert.equal(action3a.block_reason, 'authorization_required')
    assert.equal(await desk3A.resolve(start3a.token), null)
    assert.equal((await turn3A.message(caseToken3a, 'Yes, Monday morning', case3a)).kind, 'unauthorized')
    // Also prove trigger guard_sandbox_assignment() rejects UPDATE OF dispatch_started_at after end()
    // on a real processing action (passing guard_action() first).
    stage('sandbox_concur_end_vs_dispatch_trigger_provision')
    syncDiag3()
    const trigBatch = randomUUID()
    assert.equal(await provisionDesk(env3A.store, trigBatch, controlKey, tms3.request, makeAdmittingTransport(reserve3)), 'provisioned')
    const startTrig = await desk3A.start()
    assert(startTrig.kind === 'ready' && startTrig.token)
    const caseTrig = startTrig.exercise.id
    const refTrig: Ref = { tenant: env3A.tenant, scope: 'demo', id: caseTrig }
    const tokenTrig = desk3A.caseToken(startTrig.token, caseTrig)
    stage('sandbox_concur_end_vs_dispatch_trigger_prepare')
    syncDiag3()
    const trigActionId = await preparePendingReattempt(env3A.store, turn3A, refTrig, tokenTrig)
    stage('sandbox_concur_end_vs_dispatch_trigger_claim')
    syncDiag3({ action_state: 'pending', dispatch_started: false })
    const trigClaim = await claimAction({ ...env3B.store, budget: makeBudget() }, refTrig, { id: caseTrig, action: trigActionId })
    assert(trigClaim)
    stage('sandbox_concur_end_vs_dispatch_trigger_end')
    syncDiag3({ action_state: 'processing', dispatch_started: false })
    assert.equal(await desk3B.end(startTrig.token, caseTrig), true)
    stage('sandbox_concur_end_vs_dispatch_trigger_assert')
    syncDiag3({ action_state: 'processing', dispatch_started: false })
    await assert.rejects(
      pool.query(`UPDATE actions SET dispatch_started_at=clock_timestamp(),attempt_count=1
        WHERE action_id=$1 AND lease_token=$2`, [trigActionId, trigClaim.lease]),
      /Sandbox assignment unavailable/,
    )
    stage('sandbox_concur_end_vs_dispatch_trigger_retire')
    syncDiag3()
    assert.equal(await retireExpiredDesk(env3A.store), true)
    assert.equal(await retireExpiredDesk(env3A.store), true)

    // 3b: Legitimately dispatched POST before end() MUST reconcile truthfully after end().
    stage('sandbox_concur_end_vs_dispatch_inflight_provision')
    syncDiag3()
    hitPost = gate()
    releasePost = gate()
    const batch3b = randomUUID()
    assert.equal(await provisionDesk(env3A.store, batch3b, controlKey, tms3.request, makeAdmittingTransport(reserve3)), 'provisioned')
    const start3b = await desk3A.start()
    assert(start3b.kind === 'ready' && start3b.token)
    const case3b = start3b.exercise.id
    const caseToken3b = desk3A.caseToken(start3b.token, case3b)
    assert.equal((await turn3A.message(caseToken3b, 'Monday morning', case3b)).kind, 'accepted')
    stage('sandbox_concur_end_vs_dispatch_inflight_post')
    syncDiag3()
    holdPost = true
    const confirm3bPromise = turn3A.message(caseToken3b, 'Yes, Monday morning', case3b)
    await hitPost.wait
    // Provider request is already in flight and mutating the fake TMS; ending now cannot undo it.
    stage('sandbox_concur_end_vs_dispatch_inflight_end')
    syncDiag3({ dispatch_started: true })
    assert.equal(await desk3B.end(start3b.token, case3b), true)
    stage('sandbox_concur_end_vs_dispatch_inflight_reconcile')
    syncDiag3({ dispatch_started: true })
    releasePost.open()
    await confirm3bPromise
    stage('sandbox_concur_end_vs_dispatch_inflight_assert')
    syncDiag3()
    assert.equal(tms3.posts.filter(p => p.action === 'reattempt').length, 1)
    const action3b = (await pool.query<{ state: string; outcome_code: string | null; block_reason: string | null; dispatch_started_at: Date | null }>(
      'SELECT state,outcome_code,block_reason,dispatch_started_at FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
      [env3A.tenant, case3b])).rows[0]!
    syncDiag3({
      action_state: action3b?.state ?? 'none',
      action_outcome: action3b?.outcome_code ?? 'none',
      action_block_reason: action3b?.block_reason ?? 'none',
      dispatch_started: action3b?.dispatch_started_at !== null,
    })
    assert.equal(action3b.state, 'succeeded')
    assert.equal(action3b.outcome_code, 'confirmed')
    assert(action3b.dispatch_started_at !== null)
    assert.equal(await desk3A.resolve(start3b.token), null)
    assert.equal(await retireExpiredDesk(env3A.store), true)

    // 3c: Direct conversation revocation racing pre-dispatch -> 0 POSTs.
    stage('sandbox_concur_end_vs_dispatch_revoke_provision')
    syncDiag3()
    hitBaseline = gate()
    releaseBaseline = gate()
    const batch3c = randomUUID()
    assert.equal(await provisionDesk(env3A.store, batch3c, controlKey, tms3.request, makeAdmittingTransport(reserve3)), 'provisioned')
    const start3c = await desk3A.start()
    assert(start3c.kind === 'ready' && start3c.token)
    const case3c = start3c.exercise.id
    const caseToken3c = desk3A.caseToken(start3c.token, case3c)
    assert.equal((await turn3A.message(caseToken3c, 'Monday morning', case3c)).kind, 'accepted')
    stage('sandbox_concur_end_vs_dispatch_revoke_baseline')
    syncDiag3()
    holdBaseline = true
    const confirm3cPromise = turn3A.message(caseToken3c, 'Yes, Monday morning', case3c)
    await hitBaseline.wait
    await poolB.query('UPDATE conversations SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [case3c])
    stage('sandbox_concur_end_vs_dispatch_revoke_authorize')
    syncDiag3()
    releaseBaseline.open()
    const confirm3cResult = await confirm3cPromise
    stage('sandbox_concur_end_vs_dispatch_revoke_assert')
    syncDiag3()
    assert.equal(confirm3cResult.kind, 'accepted')
    const action3c = (await pool.query<{ state: string; outcome_code: string | null; block_reason: string | null; dispatch_started_at: Date | null }>(
      'SELECT state,outcome_code,block_reason,dispatch_started_at FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
      [env3A.tenant, case3c])).rows[0]!
    syncDiag3({
      action_state: action3c?.state ?? 'none',
      action_outcome: action3c?.outcome_code ?? 'none',
      action_block_reason: action3c?.block_reason ?? 'none',
      dispatch_started: action3c?.dispatch_started_at !== null,
    })
    assert.equal(action3c.dispatch_started_at, null)
    assert.equal(action3c.state, 'blocked')
    assert.equal((await turn3A.message(caseToken3c, 'Yes, Monday morning', case3c)).kind, 'unauthorized')
    assert.equal(tms3.posts.filter(p => p.awb.startsWith('RACE3_') && p.action === 'reattempt').length, 1) // Only 3b!
    await pool.query('UPDATE sandbox_desks SET ended_at=clock_timestamp() WHERE batch_id=$1', [batch3c])
    assert.equal(await retireExpiredDesk(env3A.store), true)

    // 4. Expiry racing assignment and retirement.
    stage('sandbox_concur_expiry_vs_assignment')
    const key4 = randomUUID()
    const cfg4 = makeConfig()
    const tms4 = createFakeSandboxTms({ deskKey: key4, controlKey, prefix: 'RACE4_' })
    const env4A = makeEnv(poolA, cfg4, key4)
    const env4B = makeEnv(poolB, cfg4, key4)
    const desk4A = createSandboxDesk(env4A.store, deskValidator({ control: controlKey, request: tms4.request, transport: makeAdmittingTransport() }))
    const batch4a = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch4a, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const barrier4a = await barrierPool.connect()
    let expiredStartResult: Awaited<ReturnType<typeof desk4A.start>>
    try {
      await barrier4a.query('BEGIN')
      await lockTenant(barrier4a, { tenant: env4A.tenant, scope: 'demo' })
      const startPending = desk4A.start()
      const startTracker = trackPending(startPending)
      await waitForBlockers(barrier4a, 1, {
        barrierId: 'barrier4a_expiry_vs_start',
        competing: [startTracker],
        onFailure: reportBarrier,
      })
      await barrier4a.query(`UPDATE sandbox_desks SET created_at=clock_timestamp()-interval '46 days' WHERE batch_id=$1`, [batch4a])
      await barrier4a.query('COMMIT')
      expiredStartResult = await startPending
    } catch (error) {
      await barrier4a.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier4a.release()
    }
    assert.equal(expiredStartResult.kind, 'busy')
    assert.equal((await pool.query('SELECT token_digest FROM sandbox_desks WHERE batch_id=$1', [batch4a])).rows[0].token_digest, null)
    assert.equal(await retireExpiredDesk(env4A.store), true)

    // 4b: Expiry racing spend() and retireExpiredDesk().
    stage('sandbox_concur_expiry_vs_spend_retire')
    const batch4b = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch4b, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const start4b = await desk4A.start()
    assert(start4b.kind === 'ready' && start4b.token)
    // Transition case 4 (FUTURE_DELIVERY_REQUESTED) into needs_review via the real
    // application persistence path (proposal + confirmed action + customer change intent)
    // so proposal version, action binding, and db/003 CHECK invariants all hold.
    const reviewCaseId = start4b.exercise.caseIds[3]!
    const ref4Review: Ref = { tenant: env4A.tenant, scope: 'demo', id: reviewCaseId }
    const turn4 = makeTurn(env4A.store, tms4.request, makeAdmittingTransport())
    const token4Review = desk4A.caseToken(start4b.token, reviewCaseId)
    const reviewActionId = await preparePendingReattempt(env4A.store, turn4, ref4Review, token4Review)
    const reviewInbound = await conversations(env4A.store.pool, env4A.store.config).inbound(
      ref4Review, 'Wait, I changed my mind', undefined, { pendingIntent: 'change' },
    )
    assert.equal(reviewInbound.accepted, true)
    assert.deepEqual(
      (await pool.query<{ state: string; current_proposal_version: number | null; action_version: string | null }>(
        'SELECT state,current_proposal_version,action_version FROM conversations WHERE conversation_id=$1',
        [reviewCaseId])).rows[0],
      { state: 'needs_review', current_proposal_version: 1, action_version: null },
    )
    assert.deepEqual(
      (await pool.query<{ state: string; outcome_code: string | null; dispatch_started_at: Date | null }>(
        'SELECT state,outcome_code,dispatch_started_at FROM actions WHERE action_id=$1',
        [reviewActionId])).rows[0],
      { state: 'failed', outcome_code: 'cancelled', dispatch_started_at: null },
    )
    const postsBefore4b = tms4.posts.length
    // Phase 4b-1: Hold an uncommitted expiry UPDATE on batch4b. Under READ COMMITTED,
    // spend() observes the committed unexpired row and blocks on barrier4bSpend's row lock,
    // while retireExpiredDesk() cannot observe the uncommitted expiry and returns false early.
    // After COMMIT, spend() re-evaluates expires_at>clock_timestamp() (EvalPlanQual) and
    // returns false without consuming allowance.
    const barrier4bSpend = await barrierPool.connect()
    let spentDuringExpiry: boolean
    let earlyRetired: boolean
    try {
      await barrier4bSpend.query('BEGIN')
      await barrier4bSpend.query(
        `UPDATE sandbox_desks SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND batch_id=$2`,
        [env4A.tenant, batch4b],
      )
      const spendPending = desk4A.spend(start4b.token)
      const spendTracker = trackPending(spendPending)
      await waitForBlockers(barrier4bSpend, 1, {
        barrierId: 'barrier4b_spend_uncommitted_expiry',
        competing: [spendTracker],
        onFailure: reportBarrier,
      })
      earlyRetired = await retireExpiredDesk(env4B.store)
      assert.equal(earlyRetired, false)
      await barrier4bSpend.query('COMMIT')
      spentDuringExpiry = await spendPending
    } catch (error) {
      await barrier4bSpend.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier4bSpend.release()
    }
    assert.equal(spentDuringExpiry, false)
    assert.deepEqual(
      (await pool.query<{ writes: number; recent: number; retired_at: Date | null }>(
        'SELECT writes,recent,retired_at FROM sandbox_desks WHERE batch_id=$1', [batch4b])).rows[0],
      { writes: 0, recent: 0, retired_at: null },
    )

    // Phase 4b-2: With expiry committed, spend() excludes the expired row in its WHERE
    // predicate before acquiring a row lock and returns false without blocking.
    // Two concurrent retireExpiredDesk() calls serialize behind barrier4bRetire's FOR UPDATE
    // lock (first waits on sandbox_desks; second waits transitively on lockTenant held by
    // the first -> 2 blockers). On COMMIT, exactly one retires batch4b.
    const barrier4bRetire = await barrierPool.connect()
    let spentAfterExpiry: boolean
    let retireResults: [boolean, boolean]
    try {
      await barrier4bRetire.query('BEGIN')
      await barrier4bRetire.query(
        'SELECT 1 FROM sandbox_desks WHERE tenant_id=$1 AND batch_id=$2 FOR UPDATE',
        [env4A.tenant, batch4b],
      )
      const spendAfterPending = desk4A.spend(start4b.token)
      const retirePendingA = retireExpiredDesk(env4A.store)
      const retirePendingB = retireExpiredDesk(env4B.store)
      const retireTrackers = [trackPending(retirePendingA), trackPending(retirePendingB)]
      spentAfterExpiry = await spendAfterPending
      assert.equal(spentAfterExpiry, false)
      await waitForBlockers(barrier4bRetire, 2, {
        barrierId: 'barrier4b_retire_committed_expiry',
        competing: retireTrackers,
        onFailure: reportBarrier,
      })
      await barrier4bRetire.query('COMMIT')
      retireResults = await Promise.all([retirePendingA, retirePendingB])
    } catch (error) {
      await barrier4bRetire.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier4bRetire.release()
    }
    assert.equal(retireResults.filter(Boolean).length, 1)
    assert.equal(retireResults.filter(r => !r).length, 1)
    const retiredRow4b = (await pool.query<{ writes: number; recent: number; ended_at: Date | null; retired_at: Date | null }>(
      'SELECT writes,recent,ended_at,retired_at FROM sandbox_desks WHERE batch_id=$1', [batch4b])).rows[0]!
    assert.equal(retiredRow4b.writes, 0)
    assert.equal(retiredRow4b.recent, 0)
    assert(retiredRow4b.ended_at !== null)
    assert(retiredRow4b.retired_at !== null)
    assert.equal(tms4.posts.length, postsBefore4b)
    assert.equal((await pool.query('SELECT state FROM conversations WHERE conversation_id=$1', [start4b.exercise.caseIds[0]])).rows[0].state, 'closed')
    assert.deepEqual(
      (await pool.query<{ state: string; current_proposal_version: number | null }>(
        'SELECT state,current_proposal_version FROM conversations WHERE conversation_id=$1',
        [reviewCaseId])).rows[0],
      { state: 'needs_review', current_proposal_version: 1 },
    )
    assert.deepEqual(
      (await pool.query<{ state: string; outcome_code: string | null; dispatch_started_at: Date | null }>(
        'SELECT state,outcome_code,dispatch_started_at FROM actions WHERE action_id=$1',
        [reviewActionId])).rows[0],
      { state: 'failed', outcome_code: 'cancelled', dispatch_started_at: null },
    )

    // 5. Concurrent spend accounting at 20/minute and 120/lifetime boundaries.
    stage('sandbox_concur_spend_limits_minute')
    const batch5 = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch5, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const desk4B = createSandboxDesk(env4B.store, deskValidator({ control: controlKey, request: tms4.request, transport: makeAdmittingTransport() }))
    const start5 = await desk4A.start()
    assert(start5.kind === 'ready' && start5.token)
    await pool.query(`UPDATE sandbox_desks SET writes=0,recent=17,reset_at=clock_timestamp()+interval '60 seconds' WHERE batch_id=$1`, [batch5])
    const burstMinute = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? desk4A : desk4B).spend(start5.token!)),
    )
    assert.equal(burstMinute.filter(Boolean).length, 3)
    assert.equal(burstMinute.filter(v => !v).length, 7)
    const afterMinute = (await pool.query<{ writes: number; recent: number }>(
      'SELECT writes,recent FROM sandbox_desks WHERE batch_id=$1', [batch5])).rows[0]!
    assert.deepEqual(afterMinute, { writes: 3, recent: 20 })
    // Window reset using explicit database timestamp update (no sleep).
    await pool.query(`UPDATE sandbox_desks SET reset_at=clock_timestamp()-interval '1 second' WHERE batch_id=$1`, [batch5])
    const afterResetBurst = await Promise.all([
      desk4A.spend(start5.token), desk4B.spend(start5.token),
      desk4A.spend(start5.token), desk4B.spend(start5.token),
    ])
    assert.equal(afterResetBurst.filter(Boolean).length, 4)
    assert.deepEqual((await pool.query<{ writes: number; recent: number }>(
      'SELECT writes,recent FROM sandbox_desks WHERE batch_id=$1', [batch5])).rows[0], { writes: 7, recent: 4 })
    // Lifetime 120 boundary.
    stage('sandbox_concur_spend_limits_lifetime')
    await pool.query(`UPDATE sandbox_desks SET writes=117,recent=0,reset_at=clock_timestamp()-interval '1 second' WHERE batch_id=$1`, [batch5])
    const burstLifetime = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? desk4A : desk4B).spend(start5.token!)),
    )
    assert.equal(burstLifetime.filter(Boolean).length, 3)
    assert.equal(burstLifetime.filter(v => !v).length, 7)
    await pool.query(`UPDATE sandbox_desks SET reset_at=clock_timestamp()-interval '1 second' WHERE batch_id=$1`, [batch5])
    assert.equal(await desk4A.spend(start5.token), false)
    assert.equal((await pool.query('SELECT writes FROM sandbox_desks WHERE batch_id=$1', [batch5])).rows[0].writes, 120)
    assert.equal(await desk4A.end(start5.token, start5.exercise.id), true)
    assert.equal(await retireExpiredDesk(env4A.store), true)

    // 6. SKIP LOCKED and reservation behavior (jobs + reserve_tms_attempt quota function).
    stage('sandbox_concur_skip_locked')
    const batch6 = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch6, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const start6 = await desk4A.start()
    assert(start6.kind === 'ready' && start6.token)
    const [case6a, case6b] = start6.exercise.caseIds as [string, string]
    await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '2 seconds'
      WHERE conversation_id=$1 AND kind='reminder'`, [case6a])
    await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE conversation_id=$1 AND kind='reminder'`, [case6b])
    const barrier6 = await barrierPool.connect()
    try {
      await barrier6.query('BEGIN')
      await barrier6.query(`SELECT 1 FROM scheduled_jobs WHERE conversation_id=$1 AND kind='reminder' FOR UPDATE`, [case6a])
      // Must NOT block on locked case6a; immediately leases case6b via SKIP LOCKED.
      const firstClaim = await claimNextJob(env4A.store, { tenant: env4A.tenant, scope: 'demo' },
        { source: 'due', credentialFingerprint: env4A.fp })
      assert(firstClaim.kind === 'leased' && firstClaim.job.id === case6b)
      // Second pool also skips locked case6a and leased case6b -> empty immediately.
      const emptyClaim = await claimNextJob(env4B.store, { tenant: env4B.tenant, scope: 'demo' },
        { source: 'due', credentialFingerprint: env4B.fp })
      assert.equal(emptyClaim.kind, 'empty')
      await barrier6.query('COMMIT')
    } catch (error) {
      await barrier6.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier6.release()
    }
    const unlockedClaim = await claimNextJob(env4B.store, { tenant: env4B.tenant, scope: 'demo' },
      { source: 'due', credentialFingerprint: env4B.fp })
    assert(unlockedClaim.kind === 'leased' && unlockedClaim.job.id === case6a)

    // Real concurrent reserve_tms_attempt accounting at background (24) and interactive (30) caps.
    stage('sandbox_concur_quota_reservations')
    let quota6 = 0
    const limiterA = postgresLimiter(poolA, cfg4)
    const limiterB = postgresLimiter(poolB, cfg4)
    const quotaId = limiterA.fingerprint('SYNTHETIC-QUOTA-CONCUR-' + randomUUID())
    await pool.query(
      `INSERT INTO tms_rate_limits(quota_ref,attempt_times,updated_at)
       VALUES (decode($1,'hex'),(SELECT array_agg(clock_timestamp()-interval '10 seconds') FROM generate_series(1,22)),clock_timestamp())`,
      [quotaId],
    )
    onDiagnostics?.({ quota_reservations: quota6 })
    const bgBurst = await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        quota6++
        return (i % 2 === 0 ? limiterA : limiterB).tryAcquire(quotaId, 'background')
      }),
    )
    onDiagnostics?.({ quota_reservations: quota6 })
    assert.equal(bgBurst.filter(r => r.kind === 'admitted').length, 2)
    assert.equal(bgBurst.filter(r => r.kind === 'deferred' && r.source === 'local').length, 4)
    const fgBurst = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        quota6++
        return (i % 2 === 0 ? limiterA : limiterB).tryAcquire(quotaId, 'interactive')
      }),
    )
    onDiagnostics?.({ quota_reservations: quota6 })
    assert.equal(fgBurst.filter(r => r.kind === 'admitted').length, 6)
    assert.equal(fgBurst.filter(r => r.kind === 'deferred' && r.source === 'local').length, 2)
    assert.equal(await desk4A.end(start6.token, start6.exercise.id), true)
    assert.equal(await retireExpiredDesk(env4A.store), true)

    // 7. STOP racing reminder execution (both deterministic orderings).
    stage('sandbox_concur_stop_vs_reminder_stop_first')
    const batch7 = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch7, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const start7 = await desk4A.start()
    assert(start7.kind === 'ready' && start7.token)
    const [case7a, case7b] = start7.exercise.caseIds as [string, string]
    const ref7a: Ref = { tenant: env4A.tenant, scope: 'demo', id: case7a }
    const ref7b: Ref = { tenant: env4A.tenant, scope: 'demo', id: case7b }
    await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE conversation_id=ANY($1::uuid[]) AND kind='reminder'`, [[case7a, case7b]])
    const claim7a = await claimJob(env4A.store, { tenant: env4A.tenant, scope: 'demo' })
    const claim7b = await claimJob(env4A.store, { tenant: env4A.tenant, scope: 'demo' })
    assert(claim7a && claim7b)
    // Ordering A: STOP commits first while completeJob waits on tenant lock -> reminder cancelled, zero reminder message.
    const barrier7a = await barrierPool.connect()
    let complete7a: boolean
    try {
      await barrier7a.query('BEGIN')
      await lockTenant(barrier7a, ref7a)
      const stopRes = await recordStop({ ...env4A.store, transactionClient: barrier7a }, ref7a)
      assert.equal(stopRes.suppressed, true)
      const pendingComplete = completeJob(env4B.store, claim7a)
      const completeTracker = trackPending(pendingComplete)
      await waitForBlockers(barrier7a, 1, {
        barrierId: 'barrier7a_complete_behind_stop',
        competing: [completeTracker],
        onFailure: reportBarrier,
      })
      await barrier7a.query('COMMIT')
      complete7a = await pendingComplete
    } catch (error) {
      await barrier7a.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier7a.release()
    }
    assert.equal(complete7a, false)
    assert.equal((await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE job_id=$1', [claim7a.job])).rows[0].cancel_reason, 'stop')
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [case7a])).rows[0].n, 1)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM actions WHERE tenant_id=$1 AND ndr_id=(SELECT ndr_id FROM conversations WHERE conversation_id=$2) AND kind='opt_out'`,
      [env4A.tenant, case7a])).rows[0].n, 1)

    // Ordering B: reminder completes first while STOP waits -> reminder saved, then STOP cancels newly scheduled silence_handoff.
    // completeJob() intentionally drops store.transactionClient and runs in its own transaction,
    // so barrier7b locks the scheduled_jobs row rather than tenants: completeJob acquires
    // lockTenant -> ndr_events/conversations FOR UPDATE -> blocks on scheduled_jobs; recordStop
    // then blocks transitively on completeJob's lockTenant (2 transitive blockers). On COMMIT,
    // completeJob saves the reminder and schedules silence_handoff before recordStop cancels it.
    stage('sandbox_concur_stop_vs_reminder_complete_first')
    const barrier7b = await barrierPool.connect()
    let complete7b: boolean
    let stop7b: Awaited<ReturnType<typeof recordStop>>
    try {
      await barrier7b.query('BEGIN')
      await barrier7b.query('SELECT 1 FROM scheduled_jobs WHERE job_id=$1 FOR UPDATE', [claim7b.job])
      const complete7bPending = completeJob(env4A.store, claim7b)
      const complete7bTracker = trackPending(complete7bPending)
      await waitForBlockers(barrier7b, 1, {
        barrierId: 'barrier7b_complete_holds_tenant',
        competing: [complete7bTracker],
        onFailure: reportBarrier,
      })
      const pendingStop = recordStop(env4B.store, ref7b)
      const stop7bTracker = trackPending(pendingStop)
      await waitForBlockers(barrier7b, 2, {
        barrierId: 'barrier7b_stop_behind_complete',
        competing: [complete7bTracker, stop7bTracker],
        onFailure: reportBarrier,
      })
      await barrier7b.query('COMMIT')
      ;[complete7b, stop7b] = await Promise.all([complete7bPending, pendingStop])
    } catch (error) {
      await barrier7b.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier7b.release()
    }
    assert.equal(complete7b, true)
    assert.equal(stop7b.suppressed, true)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [case7b])).rows[0].n, 2)
    assert.equal((await pool.query(`SELECT cancel_reason FROM scheduled_jobs WHERE conversation_id=$1 AND kind='silence_handoff'`, [case7b])).rows[0].cancel_reason, 'stop')
    assert.equal(await desk4A.end(start7.token, start7.exercise.id), true)
    assert.equal(await retireExpiredDesk(env4A.store), true)

    // 8. Human takeover racing automated completion (both reminder and pre-dispatch booking).
    stage('sandbox_concur_takeover_vs_reminder')
    const batch8 = randomUUID()
    assert.equal(await provisionDesk(env4A.store, batch8, controlKey, tms4.request, makeAdmittingTransport()), 'provisioned')
    const start8 = await desk4A.start()
    assert(start8.kind === 'ready' && start8.token)
    const [case8a, case8b] = start8.exercise.caseIds as [string, string]
    const ref8a: Ref = { tenant: env4A.tenant, scope: 'demo', id: case8a }
    const ref8b: Ref = { tenant: env4A.tenant, scope: 'demo', id: case8b }
    await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE conversation_id=$1 AND kind='reminder'`, [case8a])
    const claim8a = await claimJob(env4A.store, { tenant: env4A.tenant, scope: 'demo' })
    assert(claim8a && claim8a.id === case8a)
    const barrier8a = await barrierPool.connect()
    let complete8a: boolean
    try {
      await barrier8a.query('BEGIN')
      await lockTenant(barrier8a, ref8a)
      const row = await readConversation(barrier8a, ref8a, true)
      assert(row)
      await takeOver(barrier8a, row, start8.exercise.operatorId)
      const pendingComplete = completeJob(env4B.store, claim8a)
      const completeTracker = trackPending(pendingComplete)
      await waitForBlockers(barrier8a, 1, {
        barrierId: 'barrier8a_complete_behind_takeover',
        competing: [completeTracker],
        onFailure: reportBarrier,
      })
      await barrier8a.query('COMMIT')
      complete8a = await pendingComplete
    } catch (error) {
      await barrier8a.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier8a.release()
    }
    assert.equal(complete8a, false)
    assert.equal((await pool.query('SELECT cancel_reason FROM scheduled_jobs WHERE job_id=$1', [claim8a.job])).rows[0].cancel_reason, 'takeover')
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [case8a])).rows[0].n, 1)

    // 8b: Human takeover commits before automated booking authorizeDispatch -> action cancelled, 0 POSTs.
    stage('sandbox_concur_takeover_vs_dispatch_setup')
    const key8b = randomUUID()
    const cfg8b = makeConfig()
    const tms8b = createFakeSandboxTms({
      deskKey: key8b, controlKey, prefix: 'RACE8_',
      async onReadShipment() {
        // Not called here because we test authorizeDispatch directly under lock.
      },
    })
    const syncDiag8b = (extra: ConcurrencyDiagnostics = {}) => {
      const counts = tms8b.getCounts()
      onDiagnostics?.({
        provider_gets: counts.gets,
        provider_posts: counts.posts,
        provider_fixture_posts: counts.fixturePosts,
        provider_logical_bookings: counts.logicalBookings,
        ...extra,
      })
    }
    const env8bA = makeEnv(poolA, cfg8b, key8b)
    const env8bB = makeEnv(poolB, cfg8b, key8b)
    const desk8b = createSandboxDesk(env8bA.store, deskValidator({ control: controlKey, request: tms8b.request, transport: makeAdmittingTransport() }))
    assert.equal(await provisionDesk(env8bA.store, randomUUID(), controlKey, tms8b.request, makeAdmittingTransport()), 'provisioned')
    const start8b = await desk8b.start()
    assert(start8b.kind === 'ready' && start8b.token)
    const case8c = start8b.exercise.id
    const ref8c: Ref = { tenant: env8bA.tenant, scope: 'demo', id: case8c }
    const turn8b = makeTurn(env8bA.store, tms8b.request, makeAdmittingTransport())
    const token8c = desk8b.caseToken(start8b.token, case8c)
    // Persist a real v1 pending reattempt action via confirmProposal (no illegal UPDATE on pending row).
    const pendingActId = await preparePendingReattempt(env8bA.store, turn8b, ref8c, token8c)
    syncDiag8b({ action_state: 'pending', dispatch_started: false })
    const claimed8c = await claimAction({ ...env8bB.store, budget: makeBudget() }, ref8c, { id: case8c, action: pendingActId })
    assert(claimed8c)
    stage('sandbox_concur_takeover_vs_dispatch_barrier')
    syncDiag8b({ action_state: 'processing', dispatch_started: false })
    const barrier8b = await barrierPool.connect()
    let auth8c: Awaited<ReturnType<typeof authorizeDispatch>>
    try {
      await barrier8b.query('BEGIN')
      await lockTenant(barrier8b, ref8c)
      const row = await readConversation(barrier8b, ref8c, true)
      assert(row)
      await takeOver(barrier8b, row, start8b.exercise.operatorId)
      const pendingAuth = authorizeDispatch({ ...env8bB.store, budget: makeBudget() }, claimed8c)
      const authTracker = trackPending(pendingAuth)
      await waitForBlockers(barrier8b, 1, {
        barrierId: 'barrier8b_dispatch_behind_takeover',
        competing: [authTracker],
        onFailure: reportBarrier,
      })
      await barrier8b.query('COMMIT')
      auth8c = await pendingAuth
    } catch (error) {
      await barrier8b.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier8b.release()
    }
    stage('sandbox_concur_takeover_vs_dispatch_assert')
    syncDiag8b()
    assert.equal(auth8c, null)
    const actAfter8c = (await pool.query<{ state: string; outcome_code: string | null; block_reason: string | null; dispatch_started_at: Date | null }>(
      'SELECT state,outcome_code,block_reason,dispatch_started_at FROM actions WHERE action_id=$1', [pendingActId])).rows[0]!
    syncDiag8b({
      action_state: actAfter8c?.state ?? 'none',
      action_outcome: actAfter8c?.outcome_code ?? 'none',
      action_block_reason: actAfter8c?.block_reason ?? 'none',
      dispatch_started: actAfter8c?.dispatch_started_at !== null,
    })
    assert.equal(actAfter8c.state, 'failed')
    assert.equal(actAfter8c.outcome_code, 'cancelled')
    assert.equal(actAfter8c.dispatch_started_at, null)
    assert.equal(tms8b.posts.filter(p => p.action === 'reattempt').length, 0)
    assert.equal(await desk8b.end(start8b.token, start8b.exercise.id), true)
    assert.equal(await retireExpiredDesk(env8bA.store), true)
    assert.equal(await desk4A.end(start8.token, start8.exercise.id), true)
    assert.equal(await retireExpiredDesk(env4A.store), true)

    // 9. Concurrent admission accounting (4 recent / 10 min and 160 / 24 h).
    stage('sandbox_concur_admission_limits_recent')
    const key9a = randomUUID()
    const cfg9 = makeConfig()
    const env9aA = makeEnv(poolA, cfg9, key9a)
    const env9aB = makeEnv(poolB, cfg9, key9a)
    const tms9a = createFakeSandboxTms({ deskKey: key9a, controlKey, prefix: 'ADM9A_', failFixturePost: () => true })
    await inTransaction(pool, db => bindTenant(db, { tenant: env9aA.tenant, scope: 'demo' }, env9aA.fp))
    for (let i = 0; i < 2; i++) {
      await pool.query(`INSERT INTO sandbox_desks(tenant_id,batch_id,created_at) VALUES ($1,$2,clock_timestamp()-interval '2 minutes')`,
        [env9aA.tenant, randomUUID()])
    }
    const barrier9a = await barrierPool.connect()
    let adm9aResults: PromiseSettledResult<string>[]
    try {
      await barrier9a.query('BEGIN')
      await lockTenant(barrier9a, { tenant: env9aA.tenant, scope: 'demo' })
      const adm9aCalls = Array.from({ length: 5 }, (_, i) =>
        provisionDesk(i % 2 === 0 ? env9aA.store : env9aB.store, randomUUID(), controlKey, tms9a.request, makeAdmittingTransport()))
      const adm9aTrackers = adm9aCalls.map(trackPending)
      const pending = Promise.allSettled(adm9aCalls)
      await waitForBlockers(barrier9a, 5, {
        barrierId: 'barrier9a_admission_recent_limit',
        competing: adm9aTrackers,
        onFailure: reportBarrier,
      })
      await barrier9a.query('COMMIT')
      adm9aResults = await pending
    } catch (error) {
      await barrier9a.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier9a.release()
    }
    const adm9aReasons = adm9aResults.map(r => r.status === 'rejected' ? String(r.reason) : r.value)
    assert.equal(adm9aReasons.filter(r => r.includes('creation_unverified')).length, 2)
    assert.equal(adm9aReasons.filter(r => r.includes('inventory_limit')).length, 3)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sandbox_desks WHERE tenant_id=$1', [env9aA.tenant])).rows[0].n, 4)

    // 9b: 160 daily rolling 24h cap.
    stage('sandbox_concur_admission_limits_daily')
    const key9b = randomUUID()
    const env9bA = makeEnv(poolA, cfg9, key9b)
    const env9bB = makeEnv(poolB, cfg9, key9b)
    const tms9b = createFakeSandboxTms({ deskKey: key9b, controlKey, prefix: 'ADM9B_', failFixturePost: () => true })
    await inTransaction(pool, db => bindTenant(db, { tenant: env9bA.tenant, scope: 'demo' }, env9bA.fp))
    await pool.query(`INSERT INTO sandbox_desks(tenant_id,batch_id,created_at,ready_at,token_digest,operator_id,expires_at,ended_at,retired_at,reset_at)
      SELECT $1,gen_random_uuid(),clock_timestamp()-interval '2 hours',clock_timestamp()-interval '2 hours',
        sha256(convert_to(gen_random_uuid()::text,'utf8')),gen_random_uuid(),
        clock_timestamp()-interval '90 minutes',clock_timestamp()-interval '90 minutes',
        clock_timestamp()-interval '85 minutes',clock_timestamp()-interval '89 minutes'
      FROM generate_series(1,158)`, [env9bA.tenant])
    const barrier9b = await barrierPool.connect()
    let adm9bResults: PromiseSettledResult<string>[]
    try {
      await barrier9b.query('BEGIN')
      await lockTenant(barrier9b, { tenant: env9bA.tenant, scope: 'demo' })
      const adm9bCalls = Array.from({ length: 5 }, (_, i) =>
        provisionDesk(i % 2 === 0 ? env9bA.store : env9bB.store, randomUUID(), controlKey, tms9b.request, makeAdmittingTransport()))
      const adm9bTrackers = adm9bCalls.map(trackPending)
      const pending = Promise.allSettled(adm9bCalls)
      await waitForBlockers(barrier9b, 5, {
        barrierId: 'barrier9b_admission_daily_limit',
        competing: adm9bTrackers,
        onFailure: reportBarrier,
      })
      await barrier9b.query('COMMIT')
      adm9bResults = await pending
    } catch (error) {
      await barrier9b.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      barrier9b.release()
    }
    const adm9bReasons = adm9bResults.map(r => r.status === 'rejected' ? String(r.reason) : r.value)
    assert.equal(adm9bReasons.filter(r => r.includes('creation_unverified')).length, 2)
    assert.equal(adm9bReasons.filter(r => r.includes('inventory_limit')).length, 3)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sandbox_desks WHERE tenant_id=$1', [env9bA.tenant])).rows[0].n, 160)

    // 10a. Lost successful response under production immediateReplay (network drop after durable commit).
    // server/tms/sandbox.ts sets immediateReplay=true and canRetryAmbiguousWrite allows thrown fetch
    // ('unavailable'), so a 2nd HTTP POST with the exact same idempotency_key and body is legitimate.
    // The fake TMS commits and deduplicates by idempotency_key so exactly 1 logical booking exists.
    stage('sandbox_concur_lost_response_immediate_replay_setup')
    const key10a = randomUUID()
    const cfg10a = makeConfig()
    let dropPostOnce = true
    let failVerifyRead10a = false
    let quota10a = 0
    const reserve10a = () => { quota10a++ }
    const tms10a = createFakeSandboxTms({
      deskKey: key10a, controlKey, prefix: 'LOST10A_',
      async onReadShipment() {
        if (failVerifyRead10a) return new Response('', { status: 503 })
      },
      async onWriteReattempt() {
        if (dropPostOnce) {
          dropPostOnce = false
          failVerifyRead10a = true
          throw Error('Simulated network drop after TMS committed booking')
        }
      },
    })
    const syncDiag10a = (extra: ConcurrencyDiagnostics = {}) => {
      const counts = tms10a.getCounts()
      onDiagnostics?.({
        provider_gets: counts.gets,
        provider_posts: counts.posts,
        provider_fixture_posts: counts.fixturePosts,
        provider_logical_bookings: counts.logicalBookings,
        quota_reservations: quota10a,
        ...extra,
      })
    }
    const env10aA = makeEnv(poolA, cfg10a, key10a)
    const env10aB = makeEnv(poolB, cfg10a, key10a)
    const desk10a = createSandboxDesk(env10aA.store, deskValidator({ control: controlKey, request: tms10a.request, transport: makeAdmittingTransport(reserve10a) }))
    assert.equal(await provisionDesk(env10aA.store, randomUUID(), controlKey, tms10a.request, makeAdmittingTransport(reserve10a)), 'provisioned')
    const start10a = await desk10a.start()
    assert(start10a.kind === 'ready' && start10a.token)
    const case10a = start10a.exercise.id
    const ref10a: Ref = { tenant: env10aA.tenant, scope: 'demo', id: case10a }
    const token10a = desk10a.caseToken(start10a.token, case10a)
    const turn10a = makeTurn(env10aA.store, tms10a.request, makeAdmittingTransport(reserve10a))
    stage('sandbox_concur_lost_response_immediate_replay_write')
    syncDiag10a()
    assert.equal((await turn10a.message(token10a, 'Monday morning', case10a)).kind, 'accepted')
    const lostOutcome10a = await turn10a.message(token10a, 'Yes, Monday morning', case10a)
    syncDiag10a()
    assert.equal(lostOutcome10a.kind, 'accepted')
    const posts10a = tms10a.posts.filter(p => p.action === 'reattempt')
    assert.equal(posts10a.length, 2)
    assert.equal(posts10a[0]!.idempotencyKey, posts10a[1]!.idempotencyKey)
    assert.deepEqual(posts10a[0]!.body, posts10a[1]!.body)
    assert.equal(tms10a.getCounts().logicalBookings, 1)
    assert.equal(tms10a.shipments.get(posts10a[0]!.awb)!.timeline.length, 1)
    const uncertain10a = (await pool.query<{ action_id: string; state: string; outcome_code: string; attempt_count: number; result_message_seq: string | null }>(
      'SELECT action_id,state,outcome_code,attempt_count,result_message_seq FROM actions WHERE conversation_id=$1', [case10a])).rows[0]!
    syncDiag10a({
      action_state: uncertain10a.state,
      action_outcome: uncertain10a.outcome_code,
      dispatch_started: true,
    })
    assert.deepEqual(
      { state: uncertain10a.state, outcome_code: uncertain10a.outcome_code, attempt_count: uncertain10a.attempt_count, result_message_seq: uncertain10a.result_message_seq },
      { state: 'uncertain', outcome_code: 'unconfirmed', attempt_count: 2, result_message_seq: null },
    )
    assert.equal((await readAssistantMessages(pool, cfg10a, env10aA.tenant, case10a)).filter(m => /booked/i.test(m.text)).length, 0)

    // Restore shipment read-back and run two concurrent recovery passes on independent pools.
    stage('sandbox_concur_lost_response_immediate_replay_reconcile')
    failVerifyRead10a = false
    const recovery10aA = createDemoClients(tms10a.request, makeAdmittingTransport(reserve10a))
    const recovery10aB = createDemoClients(tms10a.request, makeAdmittingTransport(reserve10a))
    const [rec10aA, rec10aB] = await Promise.all([
      recoverAbandonedReattempts(env10aA.store, recovery10aA.reattempt, makeBudget()),
      recoverAbandonedReattempts(env10aB.store, recovery10aB.reattempt, makeBudget()),
    ])
    syncDiag10a()
    assert.equal(rec10aA.settled + rec10aB.settled, 1)
    assert.equal(tms10a.posts.filter(p => p.action === 'reattempt').length, 2)
    assert.equal(tms10a.getCounts().logicalBookings, 1)
    assert.equal(tms10a.shipments.get(posts10a[0]!.awb)!.timeline.length, 1)
    const settled10a = (await pool.query<{ state: string; outcome_code: string; attempt_count: number; result_message_seq: string | null }>(
      'SELECT state,outcome_code,attempt_count,result_message_seq FROM actions WHERE action_id=$1', [uncertain10a.action_id])).rows[0]!
    syncDiag10a({
      action_state: settled10a.state,
      action_outcome: settled10a.outcome_code,
      dispatch_started: true,
    })
    assert.deepEqual(
      { state: settled10a.state, outcome_code: settled10a.outcome_code, attempt_count: settled10a.attempt_count },
      { state: 'succeeded', outcome_code: 'confirmed', attempt_count: 2 },
    )
    assert(settled10a.result_message_seq !== null)
    const booked10a = (await readAssistantMessages(pool, cfg10a, env10aA.tenant, case10a)).filter(m => /booked/i.test(m.text))
    assert.equal(booked10a.length, 1)
    assert.equal(booked10a[0]!.seq, String(settled10a.result_message_seq))
    await advanceReattempt(env10aB.store, ref10a, uncertain10a.action_id, recovery10aB.reattempt, makeBudget())
    assert.equal(tms10a.posts.filter(p => p.action === 'reattempt').length, 2)
    assert.equal((await turn10a.message(token10a, 'Yes, Monday morning', case10a)).kind, 'unauthorized')
    assert.equal(tms10a.posts.filter(p => p.action === 'reattempt').length, 2)
    assert.equal(tms10a.getCounts().logicalBookings, 1)
    assert.equal(tms10a.shipments.get(posts10a[0]!.awb)!.timeline.length, 1)
    assert.equal(await desk10a.end(start10a.token, start10a.exercise.id), true)
    assert.equal(await retireExpiredDesk(env10aA.store), true)

    // 10b. Preserved abandoned-action recovery scenario (attempt_count=1, 1 POST only).
    // A corrupt 200 JSON body after durable commit yields 'malformed_response', for which
    // canRetryAmbiguousWrite is false even with sandboxEvidence.immediateReplay=true, so the
    // action enters state='uncertain', outcome_code='unconfirmed', attempt_count=1 for recovery.
    stage('sandbox_concur_lost_response_abandoned_recovery_setup')
    const key10b = randomUUID()
    const cfg10b = makeConfig()
    let corruptPostOnce = true
    let failVerifyRead10b = false
    let quota10b = 0
    const reserve10b = () => { quota10b++ }
    const tms10b = createFakeSandboxTms({
      deskKey: key10b, controlKey, prefix: 'LOST10B_',
      async onReadShipment() {
        if (failVerifyRead10b) return new Response('', { status: 503 })
      },
      async onWriteReattempt() {
        if (corruptPostOnce) {
          corruptPostOnce = false
          failVerifyRead10b = true
          return new Response('not-json', { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
      },
    })
    const syncDiag10b = (extra: ConcurrencyDiagnostics = {}) => {
      const counts = tms10b.getCounts()
      onDiagnostics?.({
        provider_gets: counts.gets,
        provider_posts: counts.posts,
        provider_fixture_posts: counts.fixturePosts,
        provider_logical_bookings: counts.logicalBookings,
        quota_reservations: quota10b,
        ...extra,
      })
    }
    const env10bA = makeEnv(poolA, cfg10b, key10b)
    const env10bB = makeEnv(poolB, cfg10b, key10b)
    const desk10b = createSandboxDesk(env10bA.store, deskValidator({ control: controlKey, request: tms10b.request, transport: makeAdmittingTransport(reserve10b) }))
    assert.equal(await provisionDesk(env10bA.store, randomUUID(), controlKey, tms10b.request, makeAdmittingTransport(reserve10b)), 'provisioned')
    const start10b = await desk10b.start()
    assert(start10b.kind === 'ready' && start10b.token)
    const case10b = start10b.exercise.id
    const ref10b: Ref = { tenant: env10bA.tenant, scope: 'demo', id: case10b }
    const token10b = desk10b.caseToken(start10b.token, case10b)
    const turn10b = makeTurn(env10bA.store, tms10b.request, makeAdmittingTransport(reserve10b))
    stage('sandbox_concur_lost_response_abandoned_recovery_write')
    syncDiag10b()
    assert.equal((await turn10b.message(token10b, 'Monday morning', case10b)).kind, 'accepted')
    const lostOutcome10b = await turn10b.message(token10b, 'Yes, Monday morning', case10b)
    syncDiag10b()
    assert.equal(lostOutcome10b.kind, 'accepted')
    const posts10b = tms10b.posts.filter(p => p.action === 'reattempt')
    assert.equal(posts10b.length, 1)
    assert.equal(tms10b.getCounts().logicalBookings, 1)
    assert.equal(tms10b.shipments.get(posts10b[0]!.awb)!.timeline.length, 1)
    const uncertain10b = (await pool.query<{ action_id: string; state: string; outcome_code: string; attempt_count: number; result_message_seq: string | null }>(
      'SELECT action_id,state,outcome_code,attempt_count,result_message_seq FROM actions WHERE conversation_id=$1', [case10b])).rows[0]!
    syncDiag10b({
      action_state: uncertain10b.state,
      action_outcome: uncertain10b.outcome_code,
      dispatch_started: true,
    })
    assert.deepEqual(
      { state: uncertain10b.state, outcome_code: uncertain10b.outcome_code, attempt_count: uncertain10b.attempt_count, result_message_seq: uncertain10b.result_message_seq },
      { state: 'uncertain', outcome_code: 'unconfirmed', attempt_count: 1, result_message_seq: null },
    )
    assert.equal((await readAssistantMessages(pool, cfg10b, env10bA.tenant, case10b)).filter(m => /booked/i.test(m.text)).length, 0)

    // Restore shipment read-back and run two concurrent recovery passes on independent pools.
    stage('sandbox_concur_lost_response_abandoned_recovery_reconcile')
    failVerifyRead10b = false
    const recovery10bA = createDemoClients(tms10b.request, makeAdmittingTransport(reserve10b))
    const recovery10bB = createDemoClients(tms10b.request, makeAdmittingTransport(reserve10b))
    const [rec10bA, rec10bB] = await Promise.all([
      recoverAbandonedReattempts(env10bA.store, recovery10bA.reattempt, makeBudget()),
      recoverAbandonedReattempts(env10bB.store, recovery10bB.reattempt, makeBudget()),
    ])
    syncDiag10b()
    assert.equal(rec10bA.settled + rec10bB.settled, 1)
    assert.equal(tms10b.posts.filter(p => p.action === 'reattempt').length, 1)
    assert.equal(tms10b.getCounts().logicalBookings, 1)
    assert.equal(tms10b.shipments.get(posts10b[0]!.awb)!.timeline.length, 1)
    const settled10b = (await pool.query<{ state: string; outcome_code: string; attempt_count: number; result_message_seq: string | null }>(
      'SELECT state,outcome_code,attempt_count,result_message_seq FROM actions WHERE action_id=$1', [uncertain10b.action_id])).rows[0]!
    syncDiag10b({
      action_state: settled10b.state,
      action_outcome: settled10b.outcome_code,
      dispatch_started: true,
    })
    assert.deepEqual(
      { state: settled10b.state, outcome_code: settled10b.outcome_code, attempt_count: settled10b.attempt_count },
      { state: 'succeeded', outcome_code: 'confirmed', attempt_count: 1 },
    )
    assert(settled10b.result_message_seq !== null)
    const booked10b = (await readAssistantMessages(pool, cfg10b, env10bA.tenant, case10b)).filter(m => /booked/i.test(m.text))
    assert.equal(booked10b.length, 1)
    assert.equal(booked10b[0]!.seq, String(settled10b.result_message_seq))
    await advanceReattempt(env10bB.store, ref10b, uncertain10b.action_id, recovery10bB.reattempt, makeBudget())
    assert.equal(tms10b.posts.filter(p => p.action === 'reattempt').length, 1)
    assert.equal((await turn10b.message(token10b, 'Yes, Monday morning', case10b)).kind, 'unauthorized')
    assert.equal(tms10b.posts.filter(p => p.action === 'reattempt').length, 1)
    assert.equal(tms10b.getCounts().logicalBookings, 1)
    assert.equal(tms10b.shipments.get(posts10b[0]!.awb)!.timeline.length, 1)
    assert.equal(await desk10b.end(start10b.token, start10b.exercise.id), true)
    assert.equal(await retireExpiredDesk(env10bA.store), true)

    // 11. Restricted-role operational verification against docs/SECURITY.md preflight SQL.
    stage('sandbox_concur_restricted_roles_preflight')
    const roleCaps = (await pool.query<{ rolsuper: boolean; rolcreaterole: boolean }>(
      'SELECT rolsuper,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0]
    if (!roleCaps?.rolsuper && !roleCaps?.rolcreaterole) {
      console.warn(JSON.stringify({ stage: 'sandbox_concur_restricted_roles', skipped: true, reason: 'role_management_unavailable' }))
    } else {
      await restrictedRoleAcceptance(pool, testOptions, roleCaps.rolsuper, controlKey, stage, onDiagnostics)
    }

    // Confirm zero leaked pool waiters across all independent pools.
    assert.equal(poolA.waitingCount + poolB.waitingCount + barrierPool.waitingCount, 0)
  } finally {
    await Promise.allSettled([poolA.end(), poolB.end(), barrierPool.end()])
  }
}

async function restrictedRoleAcceptance(
  pool: Pool,
  testOptions: PoolConfig,
  isSuperuser: boolean,
  controlKey: string,
  stage: (s: string) => void,
  onDiagnostics?: (d: ConcurrencyDiagnostics) => void,
) {
  const schemaName = (await pool.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const provRole = 'ndr_pv_acc_' + suffix
  const rtRole = 'ndr_rt_acc_' + suffix
  const provPass = randomBytes(24).toString('base64url')
  const rtPass = randomBytes(24).toString('base64url')
  const provPool = new Pool({ ...testOptions, user: provRole, password: provPass, max: 3 })
  const rtPool = new Pool({ ...testOptions, user: rtRole, password: rtPass, max: 3 })
  let createdRoles = false

  try {
    await pool.query(`CREATE ROLE ${provRole} LOGIN PASSWORD '${provPass}'`)
    await pool.query(`CREATE ROLE ${rtRole} LOGIN PASSWORD '${rtPass}'`)
    createdRoles = true
    if (!isSuperuser) {
      await pool.query(`GRANT ${provRole}, ${rtRole} TO CURRENT_USER WITH SET TRUE`)
    }

    // Exact migration-role preflight checks from docs/SECURITY.md.
    const migChecks = (await pool.query<{ check_name: string; allowed: boolean }>(`
      SELECT check_name, allowed FROM (VALUES
        ('schema_usage', has_schema_privilege(current_schema(), 'USAGE')),
        ('schema_create', has_schema_privilege(current_schema(), 'CREATE')),
        ('tenants_references', to_regclass('tenants') IS NOT NULL AND has_table_privilege('tenants', 'REFERENCES')),
        ('conversations_references', to_regclass('conversations') IS NOT NULL AND has_table_privilege('conversations', 'REFERENCES')),
        ('actions_trigger', to_regclass('actions') IS NOT NULL AND has_table_privilege('actions', 'TRIGGER')),
        ('guard_sandbox_assignment_exec', to_regprocedure('guard_sandbox_assignment()') IS NOT NULL
          AND has_function_privilege('guard_sandbox_assignment()', 'EXECUTE')),
        ('guard_sandbox_assignment_invoker', EXISTS (
          SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef
        ))
      ) AS checks(check_name, allowed) ORDER BY check_name`)).rows
    assert.equal(migChecks.length, 7)
    assert(migChecks.every(r => r.allowed), JSON.stringify(migChecks.filter(r => !r.allowed)))

    // Grant ONLY exact documented provisioner columns (including suppressions columns used by ingestNdrRecords/applySuppression).
    await pool.query(`GRANT USAGE ON SCHEMA ${schemaName} TO ${provRole}, ${rtRole}`)
    await pool.query(`
      GRANT SELECT (tenant_id,batch_id,created_at,ready_at,token_digest,ended_at,retired_at,inventory_seal,check_until),
            INSERT (tenant_id,batch_id),
            UPDATE (ready_at,inventory_seal) ON sandbox_desks TO ${provRole};
      GRANT SELECT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref),
            INSERT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref) ON sandbox_cases TO ${provRole};
      GRANT SELECT (tenant_id,scope,disabled_at,credential_fingerprint),
            INSERT (tenant_id,scope,credential_fingerprint),
            UPDATE (credential_fingerprint) ON tenants TO ${provRole};
      GRANT SELECT (tenant_id,ndr_id,awb,reason_code,status,brand,preferred_language,customer_ref,attempted_at),
            INSERT (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language),
            UPDATE (brand,status,preferred_language,customer_ref) ON ndr_events TO ${provRole};
      GRANT SELECT (tenant_id,scope,conversation_id,ndr_id,language,version,action_version,state,owner,owner_ref,current_proposal_version,next_message_seq,closed_at,close_reason,revoked_at,credential_expires_at,session_expires_at,last_inbound_at),
            INSERT (tenant_id,scope,conversation_id,ndr_id,language),
            UPDATE (next_message_seq,version,updated_at,language,last_inbound_at,owner,owner_ref,action_version,state) ON conversations TO ${provRole};
      GRANT SELECT (tenant_id,conversation_id,sequence_no,actor,content_ciphertext),
            INSERT (tenant_id,conversation_id,sequence_no,actor,content_ciphertext,proposal_version,language) ON messages TO ${provRole};
      GRANT INSERT (tenant_id,ndr_id,conversation_id,event_type,actor,proposal_version,action_id) ON timeline_events TO ${provRole};
      GRANT SELECT (suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id,created_at,ack_reserved_at) ON suppressions TO ${provRole};
      GRANT SELECT (tenant_id,conversation_id,status), UPDATE (status) ON proposals TO ${provRole};
      GRANT SELECT (tenant_id,conversation_id,state),
            UPDATE (state,cancel_reason,lease_token,lease_expires_at,completed_at) ON scheduled_jobs TO ${provRole};
      GRANT SELECT (tenant_id,ndr_id,conversation_id,action_id,kind,state,outcome_code,evidence_source,dispatch_started_at,payload_version,proposal_version,address_wire,delivery_wire,expected_version,idempotency_key,payload_ciphertext,attempt_count,result_message_seq),
            UPDATE (state,lease_token,lease_expires_at,outcome_code,updated_at,completed_at) ON actions TO ${provRole};
      GRANT SELECT (conversation_id) ON browser_customer_sessions TO ${provRole};
      GRANT SELECT (conversation_id) ON browser_customer_grants TO ${provRole};
      GRANT SELECT (quota_ref,attempt_times,cooldown_until_ms),
            INSERT (quota_ref,cooldown_until_ms),
            UPDATE (attempt_times,cooldown_until_ms,updated_at) ON tms_rate_limits TO ${provRole};
      GRANT EXECUTE ON FUNCTION reserve_tms_attempt(bytea,integer) TO ${provRole};
    `)

    // Grant exact documented runtime columns (plus ordinary tables needed for start/end/retire/jobs/guard trigger).
    await pool.query(`
      GRANT SELECT (tenant_id,batch_id,created_at,ready_at,token_digest,operator_id,expires_at,ended_at,retired_at,writes,recent,reset_at,inventory_seal,check_until),
            UPDATE (token_digest,operator_id,expires_at,ended_at,retired_at,writes,recent,reset_at,check_until) ON sandbox_desks TO ${rtRole};
      GRANT SELECT (tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref) ON sandbox_cases TO ${rtRole};
      GRANT SELECT (tenant_id,scope,disabled_at,credential_fingerprint),
            UPDATE (disabled_at) ON tenants TO ${rtRole};
      GRANT SELECT (tenant_id,ndr_id,awb,reason_code,status,brand,preferred_language,customer_ref,attempted_at),
            UPDATE (status) ON ndr_events TO ${rtRole};
      GRANT SELECT (tenant_id,scope,conversation_id,ndr_id,language,version,action_version,state,owner,owner_ref,current_proposal_version,next_message_seq,closed_at,close_reason,revoked_at,credential_ciphertext,credential_expires_at,session_expires_at,last_inbound_at,opt_out_grant_invalid),
            UPDATE (next_message_seq,version,updated_at,language,last_inbound_at,owner,owner_ref,action_version,state,closed_at,close_reason) ON conversations TO ${rtRole};
      GRANT SELECT (tenant_id,conversation_id,sequence_no,actor,content_ciphertext,proposal_version,purge_after),
            INSERT (tenant_id,conversation_id,sequence_no,actor,content_ciphertext,proposal_version,language),
            UPDATE (purge_after) ON messages TO ${rtRole};
      GRANT INSERT (tenant_id,ndr_id,conversation_id,event_type,actor,proposal_version,action_id) ON timeline_events TO ${rtRole};
      GRANT SELECT (suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id,created_at,ack_reserved_at) ON suppressions TO ${rtRole};
      GRANT SELECT (tenant_id,conversation_id,status,version,kind,payload_ciphertext,presented_message_seq,expires_at,consumed_at),
            UPDATE (status,consumed_at) ON proposals TO ${rtRole};
      GRANT SELECT (tenant_id,ndr_id,conversation_id,action_id,kind,state,outcome_code,evidence_source,dispatch_started_at,payload_version,proposal_version,address_wire,delivery_wire,expected_version,idempotency_key,payload_ciphertext,attempt_count,result_message_seq,lease_token,lease_expires_at,lease_recoveries,block_reason,next_retry_at,updated_at),
            INSERT (action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,expected_version,idempotency_key,payload_ciphertext,payload_version),
            UPDATE (state,lease_token,lease_expires_at,lease_recoveries,block_reason,outcome_code,updated_at,completed_at,dispatch_started_at,attempt_count) ON actions TO ${rtRole};
      GRANT SELECT (token_digest,tenant_id,conversation_id,revoked_at,expires_at),
            INSERT (token_digest,tenant_id,conversation_id,expires_at),
            UPDATE (revoked_at) ON browser_customer_sessions TO ${rtRole};
      GRANT SELECT (conversation_id) ON browser_customer_grants TO ${rtRole};
      GRANT SELECT (tenant_id,conversation_id,job_id,kind,state,expected_version,due_at,lease_token,lease_expires_at,attempt_count,completed_at),
            INSERT (tenant_id,conversation_id,job_id,kind,expected_version,due_at),
            UPDATE (state,due_at,lease_token,lease_expires_at,attempt_count,completed_at,cancel_reason) ON scheduled_jobs TO ${rtRole};
      GRANT SELECT (quota_ref,attempt_times,cooldown_until_ms),
            INSERT (quota_ref,cooldown_until_ms),
            UPDATE (attempt_times,cooldown_until_ms,updated_at) ON tms_rate_limits TO ${rtRole};
      GRANT EXECUTE ON FUNCTION guard_sandbox_assignment() TO ${rtRole};
      GRANT EXECUTE ON FUNCTION reserve_tms_attempt(bytea,integer) TO ${rtRole};
    `)

    const provPreflightSql = `WITH required_cols(rel, op, cols) AS (VALUES
      ('sandbox_desks','SELECT','tenant_id batch_id created_at ready_at token_digest ended_at retired_at inventory_seal check_until'),
      ('sandbox_desks','INSERT','tenant_id batch_id'),
      ('sandbox_desks','UPDATE','ready_at inventory_seal'),
      ('sandbox_cases','SELECT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
      ('sandbox_cases','INSERT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
      ('tenants','SELECT','tenant_id scope disabled_at credential_fingerprint'),
      ('tenants','INSERT','tenant_id scope credential_fingerprint'),
      ('tenants','UPDATE','credential_fingerprint'),
      ('ndr_events','SELECT','tenant_id ndr_id awb reason_code status brand preferred_language customer_ref attempted_at'),
      ('ndr_events','INSERT','tenant_id ndr_id awb reason_code attempted_at brand status preferred_language'),
      ('ndr_events','UPDATE','brand status preferred_language customer_ref'),
      ('conversations','SELECT','tenant_id scope conversation_id ndr_id language version action_version state owner owner_ref current_proposal_version next_message_seq closed_at close_reason revoked_at credential_expires_at session_expires_at last_inbound_at'),
      ('conversations','INSERT','tenant_id scope conversation_id ndr_id language'),
      ('conversations','UPDATE','next_message_seq version updated_at language last_inbound_at owner owner_ref action_version state'),
      ('messages','SELECT','tenant_id conversation_id sequence_no actor content_ciphertext'),
      ('messages','INSERT','tenant_id conversation_id sequence_no actor content_ciphertext proposal_version language'),
      ('timeline_events','INSERT','tenant_id ndr_id conversation_id event_type actor proposal_version action_id'),
      ('suppressions','SELECT','suppression_id tenant_id policy_scope target_type target_ref target_ndr_id created_at ack_reserved_at'),
      ('proposals','SELECT','tenant_id conversation_id status'),
      ('proposals','UPDATE','status'),
      ('scheduled_jobs','SELECT','tenant_id conversation_id state'),
      ('scheduled_jobs','UPDATE','state cancel_reason lease_token lease_expires_at completed_at'),
      ('actions','SELECT','tenant_id ndr_id conversation_id action_id kind state outcome_code evidence_source dispatch_started_at payload_version proposal_version address_wire delivery_wire expected_version idempotency_key payload_ciphertext attempt_count result_message_seq'),
      ('actions','UPDATE','state lease_token lease_expires_at outcome_code updated_at completed_at'),
      ('browser_customer_sessions','SELECT','conversation_id'),
      ('browser_customer_grants','SELECT','conversation_id'),
      ('tms_rate_limits','SELECT','quota_ref attempt_times cooldown_until_ms'),
      ('tms_rate_limits','INSERT','quota_ref cooldown_until_ms'),
      ('tms_rate_limits','UPDATE','attempt_times cooldown_until_ms updated_at')
    ),
    functions(sig) AS (VALUES ('reserve_tms_attempt(bytea,integer)')),
    forbidden_cols(rel, op, cols) AS (VALUES
      ('sandbox_desks','INSERT','created_at ready_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at inventory_seal check_until'),
      ('sandbox_desks','UPDATE','tenant_id batch_id created_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at check_until')
    ),
    forbidden_any(rel, op) AS (VALUES ('sandbox_cases','UPDATE')),
    forbidden_table(rel, op) AS (VALUES
      ('sandbox_desks','DELETE'), ('sandbox_desks','TRUNCATE'),
      ('sandbox_cases','DELETE'), ('sandbox_cases','TRUNCATE')
    )
    SELECT rel AS object, op, 'required' AS kind, CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE (SELECT bool_and(has_column_privilege(rel, col, op)) FROM unnest(string_to_array(cols, ' ')) AS col) END AS allowed
    FROM required_cols
    UNION ALL SELECT sig, 'EXECUTE', 'required',
      CASE WHEN to_regprocedure(sig) IS NULL THEN false ELSE has_function_privilege(sig, 'EXECUTE') END FROM functions
    UNION ALL SELECT rel, op || '_forbidden_cols', 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE (SELECT bool_and(NOT has_column_privilege(rel, col, op)) FROM unnest(string_to_array(cols, ' ')) AS col) END FROM forbidden_cols
    UNION ALL SELECT rel, op, 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE NOT has_any_column_privilege(rel, op) END FROM forbidden_any
    UNION ALL SELECT rel, op, 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE NOT has_table_privilege(rel, op) END FROM forbidden_table`

    const rtPreflightSql = `WITH required_cols(rel, op, cols) AS (VALUES
      ('sandbox_desks','SELECT','tenant_id batch_id created_at ready_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at inventory_seal check_until'),
      ('sandbox_desks','UPDATE','token_digest operator_id expires_at ended_at retired_at writes recent reset_at check_until'),
      ('sandbox_cases','SELECT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
      ('ndr_events','SELECT','tenant_id ndr_id awb customer_ref status attempted_at reason_code preferred_language brand'),
      ('browser_customer_sessions','SELECT','tenant_id conversation_id revoked_at expires_at'),
      ('browser_customer_sessions','INSERT','token_digest tenant_id conversation_id expires_at'),
      ('browser_customer_sessions','UPDATE','revoked_at'),
      ('scheduled_jobs','SELECT','tenant_id conversation_id job_id kind state expected_version due_at lease_token lease_expires_at attempt_count completed_at'),
      ('scheduled_jobs','INSERT','tenant_id conversation_id job_id kind expected_version due_at'),
      ('scheduled_jobs','UPDATE','state due_at lease_token lease_expires_at attempt_count completed_at cancel_reason'),
      ('tms_rate_limits','SELECT','quota_ref attempt_times cooldown_until_ms'),
      ('tms_rate_limits','INSERT','quota_ref cooldown_until_ms'),
      ('tms_rate_limits','UPDATE','attempt_times cooldown_until_ms updated_at')
    ),
    functions(sig) AS (VALUES ('guard_sandbox_assignment()'), ('reserve_tms_attempt(bytea,integer)')),
    forbidden_cols(rel, op, cols) AS (VALUES
      ('sandbox_desks','UPDATE','tenant_id batch_id created_at ready_at inventory_seal')
    ),
    forbidden_any(rel, op) AS (VALUES
      ('sandbox_desks','INSERT'), ('sandbox_cases','INSERT'), ('sandbox_cases','UPDATE')
    ),
    forbidden_table(rel, op) AS (VALUES
      ('sandbox_desks','DELETE'), ('sandbox_desks','TRUNCATE'),
      ('sandbox_cases','DELETE'), ('sandbox_cases','TRUNCATE')
    )
    SELECT rel AS object, op, 'required' AS kind, CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE (SELECT bool_and(has_column_privilege(rel, col, op)) FROM unnest(string_to_array(cols, ' ')) AS col) END AS allowed
    FROM required_cols
    UNION ALL SELECT sig, 'EXECUTE', 'required',
      CASE WHEN to_regprocedure(sig) IS NULL THEN false ELSE has_function_privilege(sig, 'EXECUTE') END FROM functions
    UNION ALL SELECT 'guard_sandbox_assignment()', 'SECURITY_INVOKER', 'required',
      EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef)
    UNION ALL SELECT rel, op || '_forbidden_cols', 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE (SELECT bool_and(NOT has_column_privilege(rel, col, op)) FROM unnest(string_to_array(cols, ' ')) AS col) END FROM forbidden_cols
    UNION ALL SELECT rel, op, 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE NOT has_any_column_privilege(rel, op) END FROM forbidden_any
    UNION ALL SELECT rel, op, 'must_deny', CASE WHEN to_regclass(rel) IS NULL THEN false
      ELSE NOT has_table_privilege(rel, op) END FROM forbidden_table`

    const provChecks = (await provPool.query<{ object: string; op: string; kind: string; allowed: boolean }>(provPreflightSql)).rows
    const rtChecks = (await rtPool.query<{ object: string; op: string; kind: string; allowed: boolean }>(rtPreflightSql)).rows
    assert.equal(provChecks.filter(r => r.kind === 'required').length, 30)
    assert.equal(provChecks.filter(r => r.kind === 'must_deny').length, 7)
    assert(provChecks.every(r => r.allowed), JSON.stringify(provChecks.filter(r => !r.allowed)))
    assert.equal(rtChecks.filter(r => r.kind === 'required').length, 16)
    assert.equal(rtChecks.filter(r => r.kind === 'must_deny').length, 8)
    assert(rtChecks.every(r => r.allowed), JSON.stringify(rtChecks.filter(r => !r.allowed)))

    // Exercise REAL provisioning, quota coordination, assignment, spend, reminder jobs,
    // end, retirement, and verification under the actual restricted LOGIN roles.
    const roleCfg = persistenceConfig({
      IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      SANDBOX_DESK_REMINDER_DELAY_MS: '5000',
      SANDBOX_DESK_HANDOFF_DELAY_MS: '7000',
    })
    const roleKey = randomUUID()
    const roleCred = deskCredential({ SANDBOX_DESK_API_KEY: roleKey }, roleCfg)!
    const roleTms = createFakeSandboxTms({ deskKey: roleKey, controlKey, prefix: 'ROLE_' })
    const provLimiter = createTmsReliability({ limiter: postgresLimiter(provPool, roleCfg) })
    const provStore: DeskStore = { pool: provPool, config: roleCfg, demoCredential: roleCred }
    const rtStore: DeskStore = { pool: rtPool, config: roleCfg, demoCredential: roleCred }
    const roleBatch = randomUUID()
    stage('sandbox_concur_restricted_roles_provision')
    assert.equal(await provisionDesk(provStore, roleBatch, controlKey, roleTms.request, provLimiter), 'provisioned')
    // Provisioning cannot set token_digest or mutate sandbox_cases.
    await assert.rejects(provPool.query(`UPDATE sandbox_desks SET token_digest=NULL WHERE batch_id=$1`, [roleBatch]), /permission denied/)
    await assert.rejects(provPool.query(`UPDATE sandbox_cases SET position=1 WHERE batch_id=$1`, [roleBatch]), /permission denied/)
    await assert.rejects(provPool.query(`DELETE FROM sandbox_desks WHERE batch_id=$1`, [roleBatch]), /permission denied/)

    await assert.rejects(rtPool.query('UPDATE sandbox_desks SET inventory_seal=NULL'), /permission denied/)
    await assert.rejects(provPool.query('UPDATE sandbox_desks SET check_until=NULL'), /permission denied/)
    // Runtime executes real start(), quota check, spend(), job claim/complete, end(), retireExpiredDesk().
    stage('sandbox_concur_restricted_roles_runtime')
    const rtDesk = createSandboxDesk(rtStore, deskValidator({ control: controlKey, request: roleTms.request, transport: makeAdmittingTransport() }))
    const rtStart = await rtDesk.start()
    assert(rtStart.kind === 'ready' && rtStart.token)
    assert.equal(await rtDesk.spend(rtStart.token), true)
    const rtQuota = postgresLimiter(rtPool, roleCfg)
    assert.equal((await rtQuota.tryAcquire(rtQuota.fingerprint(roleKey), 'background')).kind, 'admitted')
    await pool.query(`UPDATE scheduled_jobs SET due_at=clock_timestamp()-interval '1 second'
      WHERE conversation_id=$1 AND kind='reminder'`, [rtStart.exercise.id])
    const rtClaim = await claimJob(rtStore, { tenant: roleCred.tenant, scope: 'demo' })
    assert(rtClaim && rtClaim.id === rtStart.exercise.id)
    assert.equal(await completeJob(rtStore, rtClaim), true)
    // Runtime cannot insert inventory or modify ready_at or delete rows.
    await assert.rejects(rtPool.query(`INSERT INTO sandbox_desks(tenant_id,batch_id) VALUES ($1,$2)`, [roleCred.tenant, randomUUID()]), /permission denied/)
    await assert.rejects(rtPool.query(`UPDATE sandbox_desks SET ready_at=clock_timestamp() WHERE batch_id=$1`, [roleBatch]), /permission denied/)
    await assert.rejects(rtPool.query(`UPDATE sandbox_cases SET position=1 WHERE batch_id=$1`, [roleBatch]), /permission denied/)
    await assert.rejects(rtPool.query(`DELETE FROM sandbox_cases WHERE batch_id=$1`, [roleBatch]), /permission denied/)
    // Prepare a real pending action on case 4 (FUTURE_DELIVERY_REQUESTED) before end(),
    // claim it as rtRole, end the workspace, and prove guard_sandbox_assignment() executes
    // as SECURITY INVOKER under rtRole (passing guard_action() and failing with Sandbox assignment unavailable).
    stage('sandbox_concur_restricted_roles_trigger_setup')
    const rtCase4 = rtStart.exercise.caseIds[3]!
    const rtRef4: Ref = { tenant: roleCred.tenant, scope: 'demo', id: rtCase4 }
    const rtToken4 = rtDesk.caseToken(rtStart.token, rtCase4)
    const ownerDeskStore: DeskStore = { pool, config: roleCfg, demoCredential: roleCred, businessClock: () => new Date('2026-12-26T10:00:00+05:30') }
    const ownerTurn = createCustomerTurnAdapter(ownerDeskStore, {
      automatedCustomerTurns: true,
      demoClients: createDemoClients(roleTms.request, makeAdmittingTransport()),
    })
    const rtActId = await preparePendingReattempt(ownerDeskStore, ownerTurn, rtRef4, rtToken4)
    const rtActClaim = await claimAction({ ...rtStore, budget: makeBudget() },
      { tenant: roleCred.tenant, scope: 'demo' }, { id: rtCase4, action: rtActId })
    assert(rtActClaim)
    stage('sandbox_concur_restricted_roles_trigger_assert')
    const roleCounts = roleTms.getCounts()
    onDiagnostics?.({
      provider_gets: roleCounts.gets,
      provider_posts: roleCounts.posts,
      provider_fixture_posts: roleCounts.fixturePosts,
      provider_logical_bookings: roleCounts.logicalBookings,
      action_state: 'processing',
      dispatch_started: false,
    })
    assert.equal(await rtDesk.end(rtStart.token, rtStart.exercise.id), true)
    await assert.rejects(
      rtPool.query(`UPDATE actions SET dispatch_started_at=clock_timestamp(),attempt_count=1
        WHERE action_id=$1 AND lease_token=$2`, [rtActId, rtActClaim.lease]),
      /Sandbox assignment unavailable/,
    )
    assert.equal(await retireExpiredDesk(rtStore), true)
    // Run verifyDesk() query path under provRole (confirms read-only privileges; fails expectedly on missing actions).
    stage('sandbox_concur_restricted_roles_verify')
    await assert.rejects(verifyDesk(provStore, roleBatch, roleTms.request, provLimiter), /outcome_unverified/)
    // Also assert provisionDesk() does not silently succeed without the newly verified suppressions columns:
    // verify the provRole preflight catches missing ack_reserved_at when revoked, then leave clean in finally.
    await pool.query(`REVOKE SELECT (ack_reserved_at) ON suppressions FROM ${provRole}`)
    const provMissingSup = (await provPool.query<{ object: string; op: string; kind: string; allowed: boolean }>(provPreflightSql)).rows
    assert.equal(provMissingSup.find(r => r.object === 'suppressions' && r.op === 'SELECT')?.allowed, false)
    // Forbidden column-level grants MUST flip the exact preflight must_deny rows to false.
    await pool.query(`GRANT INSERT (batch_id), UPDATE (ready_at) ON sandbox_desks TO ${rtRole}`)
    await pool.query(`GRANT UPDATE (position) ON sandbox_cases TO ${provRole}`)
    const rtAfter = (await rtPool.query<{ object: string; op: string; kind: string; allowed: boolean }>(rtPreflightSql)).rows
    const provAfter = (await provPool.query<{ object: string; op: string; kind: string; allowed: boolean }>(provPreflightSql)).rows
    assert.equal(rtAfter.find(r => r.object === 'sandbox_desks' && r.op === 'INSERT')?.allowed, false)
    assert.equal(rtAfter.find(r => r.object === 'sandbox_desks' && r.op === 'UPDATE_forbidden_cols')?.allowed, false)
    assert.equal(provAfter.find(r => r.object === 'sandbox_cases' && r.op === 'UPDATE')?.allowed, false)
  } finally {
    await Promise.allSettled([provPool.end(), rtPool.end()])
    if (createdRoles) {
      await pool.query(`
        REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schemaName} FROM ${provRole}, ${rtRole};
        REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ${schemaName} FROM ${provRole}, ${rtRole};
        REVOKE USAGE ON SCHEMA ${schemaName} FROM ${provRole}, ${rtRole};
        ${isSuperuser ? '' : `REVOKE ${provRole}, ${rtRole} FROM CURRENT_USER;`}
        DROP ROLE IF EXISTS ${provRole}, ${rtRole};
      `).catch(() => {})
    }
  }
}
