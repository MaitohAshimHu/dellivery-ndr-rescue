import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { z } from 'zod'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { allowReattemptReplay, authorizeDispatch, claimAction, deferReattempt, recordOutcome } from '../server/persistence/actions.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import type { Config } from '../server/persistence/protection.ts'
import { confirmProposal, loadProposal } from '../server/persistence/proposals.ts'
import { locked } from '../server/persistence/records.ts'
import { advanceReattempt, inspectLatestUncertainReattempt, recoverAbandonedReattempts } from '../server/reattempt.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import type { ReattemptReliability } from '../server/tms/reliability.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { verifyEvaluator } from '../scripts/eval-verify.ts'
import { sandboxFixtureProvider } from '../scripts/eval-verify-sandbox.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

const path = '/api/eval/conversations'
const fixtureEvent = z.object({ event: z.literal('fixture_booked'), fixture_key: z.uuid(), date: z.iso.date(), slot: z.string() })

export async function reattemptChecks(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  stage('reattempt_lost_response')
  const key = 'SYNTHETIC_REATTEMPT_CREDENTIAL'
  const awb = '000824'
  const date = '2026-12-25'
  const booking = { date, slot: 'morning' }
  const calls: string[] = []
  const writes: { body: string; key: string }[] = []
  const bookings = new Map<string, typeof booking>()
  let visible = false
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), 'Bearer ' + key)
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    if (url.pathname === '/v1/ndr') {
      assert.equal(init?.method, 'GET')
      return Response.json({ data: [{ awb, ndr_id: 'fixture-reattempt', brand: 'fixture', status: 'open',
        reason_code: 'FUTURE_DELIVERY_REQUESTED', attempted_at: '2026-12-24T09:00:00Z',
        customer: { phone: '+919898989898', preferred_language: 'en' } }], next_page: null })
    }
    if (init?.method === 'POST') {
      assert.equal(url.pathname, '/v1/shipments/' + awb + '/reattempt')
      assert(typeof init.body === 'string')
      const idempotencyKey = headers.get('idempotency-key')
      assert(idempotencyKey)
      const persisted = await second.query('SELECT payload_version,idempotency_key FROM actions WHERE idempotency_key=$1', [idempotencyKey])
      assert.equal(persisted.rows[0]?.payload_version, 1)
      writes.push({ body: init.body, key: idempotencyKey })
      assert.deepEqual(JSON.parse(init.body), { ...booking, note: 'Customer confirmed delivery re-attempt' })
      bookings.set(idempotencyKey, booking)
      calls.push('write')
      throw Error('SYNTHETIC_RESPONSE_LOST')
    }
    assert.equal(url.pathname, '/v1/shipments/' + awb)
    calls.push('timeline')
    return Response.json({ awb, status: 'fixture_status', timeline: [
      { event: 'fixture_booked', fixture_key: '00000000-0000-4000-8000-000000000000', ...booking },
      ...(visible ? [...bookings].map(([fixture_key, appointment]) => ({ event: 'fixture_booked', fixture_key, ...appointment })) : []),
    ] })
  }
  function appFor(db: Pool) {
    const reliability = createTmsReliability()
    const fetch = request
    return createApp(undefined, { enabled: true, service: conversationService({
      pool: db, config, businessClock: () => new Date('2026-12-24T12:00:00Z'),
    }, createTmsClient({ fetch, reliability }), createReattemptClient({ fetch, reliability, evidence: {
      shipment(timeline, target) {
        const matches = timeline.map(item => fixtureEvent.safeParse(item)).filter(result =>
          result.success && result.data.fixture_key === target.idempotencyKey && result.data.date === target.date &&
          result.data.slot === target.slot)
        return matches.length === 1 ? 'confirmed' : 'unknown'
      },
    } })) })
  }
  async function json(app: ReturnType<typeof appFor>, url: string, body: object) {
    const response = await app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert(!text.includes(key) && !text.includes('SYNTHETIC_RESPONSE_LOST'))
    return JSON.parse(text)
  }
  const app = appFor(pool)
  const start = startOutput.parse(await json(app, path, { awb, tms_api_key: key }))
  const message = async (app: ReturnType<typeof appFor>, text: string) =>
    turnOutput.parse(await json(app, `${path}/${start.conversation_id}/messages`, { text })).messages[0]?.text ?? ''
  assert.match(await message(app, 'tomorrow morning'), /confirm/i)
  assert.equal(writes.length, 0)
  assert.match(await message(app, 'yes'), /verif/i)
  assert.deepEqual(calls, ['write', 'timeline'])
  visible = true
  const rebuilt = appFor(second)
  const verified = await message(rebuilt, 'please confirm 2026-12-25 morning')
  assert.equal(await message(rebuilt, 'yes'), verified)
  assert.equal(verified, 'Your delivery is booked for 2026-12-25 in the morning (IST).')
  assert.deepEqual(calls, ['write', 'timeline', 'timeline'])
  assert.equal(bookings.size, 1)
  const rows = (await pool.query(`SELECT a.state,a.attempt_count,a.result_message_seq
    FROM actions a WHERE a.idempotency_key=$1`, [writes[0]?.key])).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, 'succeeded')
  assert.equal(rows[0].attempt_count, 1)
  assert(rows[0].result_message_seq)
  await recoverCommittedLease(pool, second, config, stage)
  await reattemptScenarios(pool, second, config, stage)
  await auditBoundaries(pool, second, config, stage)
  await remediationChecks(pool, second, config, stage)
  await sandboxVerification(pool, config, stage)
  await immediateSandboxRetry(pool, second, config, stage)
}

async function sandboxVerification(pool: Pool, config: Config, stage: (name: string) => void) {
  const modes = ['lost', 'receipt', 'inconclusive', 'wrong_identity', 'no_schedule', 'delayed', 'semantic_rejection'] as const
  const clock = () => new Date('2026-12-24T12:00:00Z')
  for (const [index, mode] of modes.entries()) {
    stage('sandbox_verifier_' + mode)
    const tenants = { primary: 'SYNTHETIC-PRIMARY-' + mode, secondary: 'SYNTHETIC-SECONDARY-' + mode }
    const fixtures = new Map<string, { credential: string; events: object[] }>()
    const writes: string[] = []
    let pendingVisibility = false
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
      const headers = new Headers(init?.headers)
      const credential = headers.get('authorization')?.slice('Bearer '.length)
      assert(credential === tenants.primary || credential === tenants.secondary)
      if (url.pathname === '/v1/sandbox/ndr') {
        assert.equal(init?.method, 'POST')
        assert(headers.get('idempotency-key'))
        assert.equal(JSON.parse(String(init?.body)).reason_code, 'CUSTOMER_NOT_REACHABLE')
        const awb = '0009' + index + fixtures.size
        fixtures.set(awb, { credential, events: [{ event: 'ndr' }] })
        return Response.json({ awb, ndr_id: awb, attempted_at: clock().toISOString(),
          reason_code: 'CUSTOMER_NOT_REACHABLE' }, { status: 201 })
      }
      if (url.pathname === '/v1/ndr') {
        const awb = url.searchParams.get('awb')!
        return Response.json({ next_page: null, data: fixtures.get(awb)?.credential === credential ? [{
          awb, ndr_id: awb, brand: 'fixture', status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: clock().toISOString(),
        }] : [] })
      }
      const awb = url.pathname.split('/')[3]!
      const fixture = fixtures.get(awb)
      assert(fixture && fixture.credential === credential)
      if (init?.method === 'POST') {
        assert.equal(url.pathname, '/v1/shipments/' + awb + '/reattempt')
        const key = headers.get('idempotency-key')
        assert(key && (!writes.includes(key) || mode === 'inconclusive'))
        writes.push(key)
        if (mode === 'inconclusive' && writes.length === 2) throw Error('Synthetic replay response also lost')
        const { date, slot } = JSON.parse(String(init.body))
        const event = 'reattempt_scheduled'
        if (mode === 'no_schedule') return Response.json({ awb, status: 'unrecognized_status' })
        if (mode === 'delayed') {
          pendingVisibility = true
          return Response.json({ awb, status: 'unrecognized_status' })
        }
        if (mode !== 'lost') {
          fixture.events.push({ event: ' Reattempt-Scheduled ' })
          if (mode === 'inconclusive') throw Error('Synthetic response loss without action correlation')
          if (mode === 'semantic_rejection') return Response.json({ awb, status: 'FAILED', ok: false })
          return Response.json({ awb: mode === 'wrong_identity' ? '0009wrong' : awb, status: 'unrecognized_status' })
        }
        fixture.events.push({ event, date, slot, idempotency_key: key })
        throw Error('Synthetic response loss after provider commit')
      }
      const result = Response.json({ awb, status: 'fixture_status', timeline: fixture.events })
      if (pendingVisibility) {
        fixture.events.push({ event: 'reattempt_scheduled' })
        pendingVisibility = false
      }
      return result
    }
    const reliability = createTmsReliability()
    const app = createApp(undefined, { enabled: true, service: conversationService({ pool, config, businessClock: clock },
      createTmsClient({ fetch: request, reliability }), createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence })) })
    let token: string | undefined
    const result = await verifyEvaluator({ allowWrite: true, isolation: mode === 'lost' }, tenants, {
      provider: sandboxFixtureProvider(request, reliability), now: clock,
      request: async (url, init) => {
        const response = await app.request(String(url), init)
        if (!token && new URL(String(url)).pathname === path && response.ok)
          token = startOutput.parse(await response.clone().json()).conversation_id
        return response
      },
    })
    const succeeded = mode === 'lost' || mode === 'receipt' || mode === 'delayed'
    if (!succeeded) {
      assert.equal(result.failure, 'confirmation_unverified')
      assert.equal(result.reply_verified, false)
      assert.equal(result.booking_delta, mode === 'no_schedule' ? 0 : 1)
      const repeated = await app.request(path + '/' + token + '/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'booking status' }),
      })
      assert.match(turnOutput.parse(await repeated.json()).messages[0]?.text ?? '', /waiting to verify/)
    } else {
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.booking_delta, 1)
      assert.equal(result.booking_measure, 'shipment_schedule_event_count')
      assert.equal(result.bookings_after_repeat, 1)
      if (mode === 'lost') assert.equal(result.tenant_isolation_verified, true)
    }
    assert.equal(writes.length, mode === 'inconclusive' ? 2 : 1)
    const { rows } = await pool.query('SELECT state,attempt_count FROM actions WHERE idempotency_key=$1', [writes[0]])
    assert.deepEqual(rows, [{ state: succeeded ? 'succeeded' : 'uncertain', attempt_count: mode === 'inconclusive' ? 2 : 1 }])
    if (mode === 'semantic_rejection') {
      const snapshot = () => pool.query('SELECT updated_at,state,attempt_count FROM actions WHERE idempotency_key=$1', [writes[0]])
      const before = await snapshot()
      const inspector = createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence })
      assert.deepEqual(await inspectLatestUncertainReattempt({ pool, config }, inspector, tenants.primary, budget()),
        { status: 'inspected', attempt_count: 1, evidence: 'unknown' })
      assert.deepEqual((await snapshot()).rows, before.rows)
      assert.equal(writes.length, 1)
    }
  }
}

async function immediateSandboxRetry(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  const modes = ['lost', '500', 'timeout', 'quota', 'cancel', 'stop', 'takeover', 'concurrent', 'retry_rejected'] as const
  const clock = () => new Date('2026-12-24T12:00:00Z')
  for (const [index, mode] of modes.entries()) {
    stage('sandbox_immediate_retry_' + mode)
    const awb = '00621' + index
    const key = 'SYNTHETIC-SAME-TURN-' + mode
    const writes: { key: string; body: string }[] = []
    const bookings = new Set<string>()
    let probes = 0
    let interrupt: (() => Promise<void>) | undefined
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), 'Bearer ' + key)
      if (url.pathname === '/v1/ndr') return Response.json({ data: [{
        awb, ndr_id: awb, brand: 'fixture', status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: clock().toISOString(),
      }], next_page: null })
      if (init?.method === 'POST') {
        assert.equal(url.pathname, '/v1/shipments/' + awb + '/reattempt')
        const idempotencyKey = headers.get('idempotency-key')
        assert(idempotencyKey && typeof init.body === 'string')
        writes.push({ key: idempotencyKey, body: init.body })
        const history = (await second.query(`SELECT attempt_count FROM actions WHERE idempotency_key=$1`, [idempotencyKey])).rows
        assert.deepEqual(history, [{ attempt_count: writes.length }])
        if (writes.length === 1) {
          if (mode === '500') return new Response(null, { status: 500 })
          bookings.add(idempotencyKey)
          if (mode === 'timeout') {
            await new Promise<void>(resolve => init.signal?.addEventListener('abort', () => resolve(), { once: true }))
            throw Error('Synthetic timeout after booking')
          }
          throw Error('Synthetic connection loss after booking')
        }
        assert.deepEqual(writes[1], writes[0])
        assert(probes > 0)
        if (mode === 'retry_rejected') return new Response(null, { status: 422 })
        bookings.add(idempotencyKey)
        return Response.json({ awb, status: 'reattempt_scheduled' })
      }
      assert.equal(url.pathname, '/v1/shipments/' + awb)
      if (writes.length && ++probes === 1) await interrupt?.()
      return Response.json({ awb, status: 'fixture', timeline: [
        { event: 'ndr' }, ...Array.from(bookings, () => ({ event: 'Reattempt-Scheduled' })),
      ] })
    }
    const reliability = createTmsReliability({ limiter: {
      tryAcquire: () => mode === 'quota' && probes > 0
        ? { kind: 'deferred', delayMs: 60_000, source: 'local' } : { kind: 'admitted' },
      imposeCooldown() {},
    } })
    const appFor = (db: Pool) => createApp(undefined, { enabled: true, service: conversationService({
      pool: db, config, businessClock: clock,
    }, createTmsClient({ fetch: request, reliability }), createReattemptClient({ fetch: request, reliability,
      evidence: { ...sandboxEvidence, definitelyRejected: status => status === 422 } })) })
    const app = appFor(pool)
    const restarted = appFor(second)
    const post = (target: ReturnType<typeof appFor>, route: string, body: object) => target.request(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const started = await post(app, path, { awb, tms_api_key: key })
    assert.equal(started.status, 200)
    const token = startOutput.parse(await started.json()).conversation_id
    const route = path + '/' + token + '/messages'
    const message = async (target: ReturnType<typeof appFor>, text: string) => {
      const reply = await post(target, route, { text })
      assert.equal(reply.status, 200)
      return turnOutput.parse(await reply.json()).messages[0]?.text ?? ''
    }
    assert.match(await message(app, 'tomorrow morning'), /confirm/i)
    if (mode === 'cancel' || mode === 'stop') interrupt = async () => {
      await message(restarted, mode === 'stop' ? 'STOP' : 'cancel')
    }
    if (mode === 'concurrent') interrupt = async () => {
      assert.doesNotMatch(await message(restarted, 'yes'), /booked/)
      assert.equal(writes.length, 1)
    }
    if (mode === 'takeover') interrupt = async () => {
      const ref = await conversations(second, config).resume(token)
      assert(ref)
      await locked({ pool: second, config }, ref, (db, row) => takeOver(db, row, null))
    }
    const reply = await message(app, 'yes')
    const succeeded = mode === 'lost' || mode === '500' || mode === 'timeout' || mode === 'concurrent'
    const attempts = succeeded || mode === 'retry_rejected' ? 2 : 1
    assert.equal(/booked/.test(reply), succeeded)
    assert.equal(writes.length, attempts)
    assert.equal(bookings.size, 1)
    const state = (await pool.query('SELECT state,attempt_count FROM actions WHERE idempotency_key=$1', [writes[0]?.key])).rows
    assert.deepEqual(state, [{ state: succeeded ? 'succeeded' : 'uncertain', attempt_count: attempts }])
    if (mode !== 'stop') await message(restarted, 'booking status')
    assert.equal(writes.length, attempts)
  }
}

function fixture(pool: Pool, config: Config, label: string, reliability?: ReattemptReliability, awb = '000' + label) {
  const secret = 'SYNTHETIC-' + label
  const today = { now: new Date('2026-12-24T12:00:00Z') }
  const store = { pool, config, businessClock: () => today.now }
  const sessions = conversations(pool, config)
  const writes: { key: string; body: string }[] = []
  const bookings = new Map<string, string>()
  const reads: string[] = []
  const calls: string[] = []
  const responses: string[] = []
  let outcome: 'unknown' | 'confirmed' | 'retry' = 'unknown'
  let post = async () => new Response(null, { status: 202 })
  let readFailure: (() => Response) | undefined
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/ndr' && new Headers(init?.headers).get('authorization') !== 'Bearer ' + secret) {
      calls.push('invalid credential')
      return new Response('SYNTHETIC_UPSTREAM_PRIVATE_ERROR', { status: 401 })
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + secret)
    if (url.pathname === '/v1/ndr') {
      calls.push('ndr')
      return Response.json({ data: [{ awb, ndr_id: 'fixture-' + label, brand: 'test',
        status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-24T09:00:00Z',
        customer: { name: 'SYNTHETIC_PRIVATE_NAME', phone: '+919876543251', address: 'SYNTHETIC_PRIVATE_STREET', pin: '543218' },
      }], next_page: null })
    }
    if (init?.method === 'POST') {
      assert.equal(url.pathname, `/v1/shipments/${awb}/reattempt`)
      const key = new Headers(init.headers).get('idempotency-key')
      assert(key && typeof init.body === 'string')
      writes.push({ key, body: init.body })
      calls.push('post')
      return post()
    }
    assert.equal(url.pathname, `/v1/shipments/${awb}`)
    reads.push('shipment')
    calls.push('shipment')
    if (readFailure) return readFailure()
    const write = writes.at(-1)
    return Response.json({ awb, status: 'fixture_status', timeline: write && outcome !== 'unknown' ? [{
      event: outcome === 'confirmed' ? 'fixture_booked' : 'fixture_not_applied', key: write.key,
      date: JSON.parse(write.body).date, slot: JSON.parse(write.body).slot,
    }] : [{ event: 'fixture_other' }] })
  }
  const transport = reliability ?? createTmsReliability()
  const event = z.object({ event: z.enum(['fixture_booked', 'fixture_not_applied']), key: z.uuid(), date: z.iso.date(), slot: z.string() })
  const newClient = (reliability: ReattemptReliability = createTmsReliability()) => createReattemptClient({ fetch: request, reliability, evidence: {
    shipment(timeline, target) {
      const matches = timeline.map(item => event.safeParse(item)).flatMap(result => result.success &&
        result.data.key === target.idempotencyKey && result.data.date === target.date && result.data.slot === target.slot ? [result.data] : [])
      if (matches.length !== 1) return 'unknown'
      return matches[0]?.event === 'fixture_booked' ? 'confirmed' : 'retry_not_applied'
    },
    definitelyRejected: status => status === 422,
    replayRetentionMs: 60_000,
  } })
  const client = newClient(transport)
  function appFor(db: Pool) {
    return createApp(undefined, { enabled: true, service: conversationService({ ...store, pool: db },
      createTmsClient({ fetch: request, reliability: transport }), client) })
  }
  const app = appFor(pool)
  async function send(target: ReturnType<typeof appFor>, url: string, body: object) {
    return target.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  }
  async function start(credential = secret, expected = 200) {
    const response = await send(app, path, { awb, tms_api_key: credential })
    assert.equal(response.status, expected)
    const text = await response.text()
    responses.push(text)
    return expected === 200 ? startOutput.parse(JSON.parse(text)).conversation_id : ''
  }
  async function message(token: string, text: string, target = app, expected = 200) {
    const response = await send(target, `${path}/${token}/messages`, { text })
    assert.equal(response.status, expected)
    const body = await response.text()
    responses.push(body)
    assert(!body.includes(token))
    return expected === 200 ? turnOutput.parse(JSON.parse(body)).messages[0]?.text ?? '' : ''
  }
  return { start, message, appFor, store, client, newClient, sessions, writes, reads, today, bookings, calls, responses, secret,
    commit() {
      const write = writes.at(-1)
      assert(write)
      const previous = bookings.get(write.key)
      if (previous !== undefined) assert.equal(previous, write.body)
      bookings.set(write.key, write.body)
      outcome = 'confirmed'
    },
    setReadFailure: (behavior?: () => Response) => { readFailure = behavior },
    setPost: (behavior: typeof post) => { post = behavior },
    setOutcome: (kind: typeof outcome) => { outcome = kind } }
}

const budget = (ms = 22_000) => ({ signal: new AbortController().signal, deadlineMs: Date.now() + ms })

async function prepare(test: ReturnType<typeof fixture>, token: string) {
  assert.match(await test.message(token, 'tomorrow morning'), /confirm/i)
  const ref = await test.sessions.resume(token)
  assert(ref)
  const row = await test.sessions.load(ref)
  const saved = await loadProposal(test.store, ref)
  assert(row && saved)
  const action = await confirmProposal(test.store, ref, {
    version: row.version, proposal: saved.version, decision: 'confirm', shipmentReattempt: true,
  })
  assert(action)
  return { ref, action }
}

async function recoverCommittedLease(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  stage('audit_restart_committed_before_outcome')
  const test = fixture(pool, config, 'crash-committed')
  const token = await test.start()
  await test.message(token, 'tomorrow morning')
  test.setPost(async () => { test.commit(); throw Error('SYNTHETIC_COMMITTED_DISCONNECT') })
  await pool.query("ALTER TABLE actions ADD CONSTRAINT audit_fail_uncertain CHECK (state<>'uncertain') NOT VALID")
  try {
    assert.match(await test.message(token, 'yes'), /verif/i)
  } finally {
    await pool.query('ALTER TABLE actions DROP CONSTRAINT audit_fail_uncertain')
  }
  const key = test.writes[0]?.key
  assert(key)
  const marked = (await pool.query('SELECT * FROM actions WHERE idempotency_key=$1', [key])).rows[0]
  assert.equal(marked.state, 'processing')
  assert(marked.dispatch_started_at)
  assert.equal(marked.result_message_seq, null)
  assert.equal(test.reads.length, 0)
  await second.query('UPDATE actions SET lease_expires_at=clock_timestamp() WHERE action_id=$1', [marked.action_id])
  const restarted = await recoverAbandonedReattempts({ ...test.store, pool: second }, test.newClient(), budget())
  assert.equal(restarted.settled, 1)
  assert.match(await test.message(token, 'booking status', test.appFor(second)), /booked/)
  assert.deepEqual(test.calls, ['ndr', 'post', 'shipment'])
  assert.equal(test.bookings.size, 1)
}

async function auditBoundaries(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  for (const control of ['STOP', 'takeover', 'cancel', 'evening instead']) {
    for (const leased of [false, true]) {
      const label = control.replaceAll(' ', '-')
      stage('audit_predispatch_' + label + (leased ? '_leased' : '_pending'))
      const test = fixture(pool, config, `before-${label}-${leased}`)
      const token = await test.start()
      const { ref, action } = await prepare(test, token)
      const lease = leased ? await claimAction(test.store, ref, { id: ref.id, action }) : null
      if (leased) assert(lease)
      if (control === 'takeover') await locked({ ...test.store, pool: second }, ref, (db, row) => takeOver(db, row, null))
      else assert.equal(await test.message(token, control, test.appFor(second)), '')
      if (lease) assert.equal(await authorizeDispatch({ ...test.store, budget: budget() }, lease), null)
      assert.equal(await claimAction(test.store, ref, { id: ref.id, action }), null)
      assert.deepEqual((await pool.query('SELECT state,outcome_code,attempt_count FROM actions WHERE action_id=$1', [action])).rows[0],
        { state: 'failed', outcome_code: 'cancelled', attempt_count: 0 })
      assert.equal(test.writes.length, 0)
      if (control === 'cancel' || control === 'evening instead') {
        const state = await test.sessions.load(ref)
        assert.equal(state?.state, 'needs_review')
        assert.equal(state?.actionVersion, null)
      }
    }
  }

  stage('audit_write_scope_and_expiry')
  const a = fixture(pool, config, 'same-awb-a', undefined, '00024811')
  const b = fixture(second, config, 'same-awb-b', undefined, '00024811')
  await a.start('INVALID-KEY', 401)
  const tokenA = await a.start()
  const tokenB = await b.start()
  const aAction = await prepare(a, tokenA)
  const bAction = await prepare(b, tokenB)
  assert.notEqual(aAction.ref.tenant, bAction.ref.tenant)
  assert.equal(await claimAction(b.store, bAction.ref, { id: aAction.ref.id, action: aAction.action }), null)
  assert.equal(await claimAction(a.store, { ...aAction.ref, scope: 'demo' }, { id: aAction.ref.id, action: aAction.action }), null)
  const lease = await claimAction(a.store, aAction.ref, { id: aAction.ref.id, action: aAction.action })
  assert(lease)
  await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1', [aAction.ref.id])
  await a.message(tokenA, 'yes', undefined, 404)
  assert.equal(await authorizeDispatch({ ...a.store, budget: budget() }, lease), null)
  assert.equal(a.writes.length, 0)
  b.setPost(async () => { b.commit(); return new Response(null, { status: 204 }) })
  assert.match(await b.message(tokenB, 'yes'), /booked/)
  assert.equal(b.bookings.size, 1)
  assert.equal((await pool.query('SELECT attempt_count FROM actions WHERE action_id=$1', [aAction.action])).rows[0].attempt_count, 0)

  stage('audit_provider_revokes_credential_during_turn')
  const revoked = fixture(pool, config, 'denied-post')
  const revokedToken = await revoked.start()
  const revokedRef = await revoked.sessions.resume(revokedToken)
  assert(revokedRef)
  await revoked.message(revokedToken, 'tomorrow morning')
  revoked.setPost(async () => new Response('SYNTHETIC_PRIVATE_UPSTREAM_CREDENTIAL_ERROR', { status: 401 }))
  revoked.setReadFailure(() => new Response(null, { status: 403 }))
  assert.match(await revoked.message(revokedToken, 'yes'), /verif/i)
  assert.deepEqual(revoked.calls, ['ndr', 'post', 'shipment'])
  assert.equal(revoked.bookings.size, 0)
  assert(!JSON.stringify(revoked.responses).includes('SYNTHETIC_PRIVATE_UPSTREAM_CREDENTIAL_ERROR'))
  assert.equal((await pool.query('SELECT state FROM actions WHERE conversation_id=$1', [revokedRef.id])).rows[0].state, 'uncertain')

  stage('audit_malformed_ack_reconciliation_failure_and_privacy')
  const test = fixture(pool, config, 'privacy')
  const logs: unknown[][] = []
  const original = { log: console.log, error: console.error, warn: console.warn }
  console.log = (...args) => { logs.push(args) }
  console.error = (...args) => { logs.push(args) }
  console.warn = (...args) => { logs.push(args) }
  try {
    await test.start('WRONG-SYNTHETIC-KEY', 401)
    const token = await test.start()
    const ref = await test.sessions.resume(token)
    assert(ref)
    await test.message(token, 'SYNTHETIC_PRIVATE_NOTE')
    await test.message(token, 'tomorrow morning')
    test.setPost(async () => {
      test.commit()
      return new Response('{"SYNTHETIC_PRIVATE_RESPONSE', { status: 200 })
    })
    test.setReadFailure(() => new Response('SYNTHETIC_PRIVATE_TIMELINE', { status: 500 }))
    assert.match(await test.message(token, 'yes'), /verif/i)
    assert.deepEqual(test.calls.slice(-2), ['post', 'shipment'])
    test.setReadFailure()
    test.setOutcome('unknown')
    assert.match(await test.message(token, 'booking status'), /verif/i)
    test.setOutcome('confirmed')
    assert.match(await test.message(token, 'booking status'), /booked/)
    assert.equal(test.writes.length, 1)
    assert.equal(test.bookings.size, 1)
    const timeline = await test.sessions.timeline(ref, 'fixture-privacy')
    const output = JSON.stringify([test.responses, logs, timeline, test.writes.map(write => write.body)])
    for (const marker of [test.secret, test.writes[0]!.key, '+919876543251', '543218', 'WRONG-SYNTHETIC-KEY',
      'SYNTHETIC_PRIVATE_', 'SYNTHETIC_UPSTREAM_PRIVATE_ERROR']) assert(!output.includes(marker))
    const before = test.calls.length
    const app = test.appFor(second)
    const open = await app.request('/api/window')
    assert.equal(open.status, 200)
    const { date } = (await open.json()).find((day: { eligible: boolean }) => day.eligible)
    for (let i = 0; i < 2; i++) assert.equal((await app.request('/api/window')).status, 200)
    assert.equal((await app.request('/api/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, slot: 'morning' }) })).status, 200)
    assert.equal(test.calls.length, before)
  } finally {
    Object.assign(console, original)
  }

  stage('audit_combined_budget')
  let elapsed = 0
  let paced = false
  const testBudget = fixture(pool, config, 'overall-budget', createTmsReliability({ now: () => elapsed, limiter: {
    tryAcquire() { if (paced) elapsed += 3000; return { kind: 'admitted' } },
    imposeCooldown() {},
  } }))
  const token = await testBudget.start()
  const { ref, action } = await prepare(testBudget, token)
  testBudget.setPost(async () => { elapsed += 3900; return new Response(null, { status: 500 }) })
  testBudget.setReadFailure(() => {
    elapsed += 3900
    const write = testBudget.writes[0]!
    return Response.json({ awb: '000overall-budget', status: 'fixture', timeline: [
      { event: 'fixture_not_applied', key: write.key, ...JSON.parse(write.body) },
    ] })
  })
  paced = true
  await advanceReattempt(testBudget.store, ref, action, testBudget.client, { ...budget(), remainingMs: () => 22_000 - elapsed })
  assert.equal(elapsed, 16_800)
  assert.deepEqual(testBudget.calls, ['ndr', 'post', 'shipment'])
  const result = (await pool.query('SELECT state,attempt_count,result_message_seq FROM actions WHERE action_id=$1', [action])).rows[0]
  assert.deepEqual(result, { state: 'pending', attempt_count: 1, result_message_seq: null })

  stage('audit_confirmation_at_ist_year_boundary')
  const year = fixture(pool, config, 'year-boundary')
  const yearToken = await year.start()
  const yearRef = await year.sessions.resume(yearToken)
  assert(yearRef)
  year.today.now = new Date('2026-12-31T18:29:59Z')
  assert.match(await year.message(yearToken, 'today morning'), /2026-12-31.*morning/)
  year.today.now = new Date('2026-12-31T18:30:00Z')
  assert.match(await year.message(yearToken, 'yes'), /choose today/)
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [yearRef.id])).rowCount, 0)
  assert.equal(year.writes.length, 0)
}

async function reattemptScenarios(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  const rowFor = async (id: string) => (await pool.query('SELECT * FROM actions WHERE conversation_id=$1 AND kind=$2', [id, 'reattempt'])).rows[0]
  const conversation = async (id: string) => (await pool.query('SELECT state,action_version,owner,close_reason FROM conversations WHERE conversation_id=$1', [id])).rows[0]

  stage('reattempt_concurrent_confirmations')
  const concurrent = fixture(pool, config, 'concurrent')
  const token = await concurrent.start()
  const ref = await concurrent.sessions.resume(token)
  assert(ref)
  assert.match(await concurrent.message(token, 'tomorrow morning'), /confirm/i)
  let entered!: () => void
  let release!: () => void
  const posting = new Promise<void>(resolve => { entered = resolve })
  const releasePost = new Promise<void>(resolve => { release = resolve })
  concurrent.setPost(async () => { concurrent.commit(); entered(); await releasePost; return new Response(null, { status: 204 }) })
  const first = concurrent.message(token, 'yes')
  const secondYes = concurrent.message(token, 'please confirm 2026-12-25 morning', concurrent.appFor(second))
  const confirmations = Promise.all([first, secondYes])
  void confirmations.catch(() => {})
  try {
    await Promise.race([posting, confirmations.then(() => assert.fail('Neither confirmation dispatched'))])
    const original = await conversation(ref.id)
    assert.match(await concurrent.message(token, 'yes', concurrent.appFor(second)), /verif/i)
    assert.equal((await conversation(ref.id)).action_version, original.action_version)
  } finally {
    release()
  }
  assert((await confirmations).some(reply => /booked/.test(reply)))
  assert.equal(concurrent.writes.length, 1)
  assert.equal(concurrent.bookings.size, 1)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM actions WHERE conversation_id=$1', [ref.id])).rows[0].count, 1)
  assert.match(await concurrent.message(token, 'yes'), /booked/)
  assert.match(await concurrent.message(token, 'booking status'), /booked/)
  assert.equal(concurrent.writes.length, 1)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM messages m JOIN actions a
    ON a.tenant_id=m.tenant_id AND a.conversation_id=m.conversation_id
      AND m.sequence_no=a.result_message_seq WHERE a.conversation_id=$1`, [ref.id])).rows[0].count, 1)
  assert.equal(await concurrent.message(token, 'STOP'), '')
  await concurrent.message(token, 'booking status', undefined, 404)
  assert.equal((await rowFor(ref.id)).state, 'succeeded')

  stage('reattempt_restart_marked_lease')
  const restart = fixture(pool, config, 'restart')
  const restartToken = await restart.start()
  await restart.message(restartToken, 'tomorrow morning')
  const restartRef = await restart.sessions.resume(restartToken)
  assert(restartRef)
  const captured = await restart.sessions.load(restartRef)
  const proposal = await loadProposal(restart.store, restartRef)
  assert(captured && proposal)
  const action = await confirmProposal(restart.store, restartRef, {
    version: captured.version, proposal: proposal.version, decision: 'confirm', shipmentReattempt: true,
  })
  assert(action)
  assert.equal(await claimAction(restart.store, restartRef, { action, id: ref.id }), null)
  const lease = await claimAction(restart.store, restartRef, { action, id: restartRef.id })
  assert(lease)
  const block = await second.connect()
  try {
    await block.query('BEGIN')
    await block.query('SELECT 1 FROM tenants WHERE tenant_id=$1 FOR UPDATE', [restartRef.tenant])
    await assert.rejects(authorizeDispatch({ ...restart.store, budget: budget(70) }, lease))
    assert.equal((await rowFor(restartRef.id)).attempt_count, 0)
  } finally {
    await block.query('ROLLBACK')
    block.release()
  }
  assert(await authorizeDispatch({ ...restart.store, budget: budget() }, lease))
  assert.equal(await recordOutcome(restart.store, lease, 'confirmed'), false)
  await pool.query('UPDATE actions SET lease_expires_at=clock_timestamp() WHERE action_id=$1', [action])
  const recovery = await recoverAbandonedReattempts({ ...restart.store, pool: second }, restart.client, budget())
  assert.equal(recovery.inspected, 1)
  assert.equal(recovery.uncertain, 1)
  assert.equal(restart.reads.length, 1)
  assert.equal(restart.writes.length, 0)
  assert.equal((await rowFor(restartRef.id)).state, 'uncertain')
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM reattempt_attempts WHERE action_id=$1', [action])).rows[0].count, 1)
  assert.equal(await allowReattemptReplay(restart.store, restartRef, action, 1, 1), false)

  stage('reattempt_replay_proof')
  const replay = fixture(pool, config, 'replay')
  const replayToken = await replay.start()
  const replayRef = await replay.sessions.resume(replayToken)
  assert(replayRef)
  await replay.message(replayToken, 'tomorrow morning')
  replay.setPost(async () => new Response(null, { status: 500 }))
  assert.match(await replay.message(replayToken, 'yes'), /verif/i)
  const replayId = (await rowFor(replayRef.id)).action_id
  await assert.rejects(pool.query(`UPDATE actions SET state='pending',outcome_code='retry_safe',dispatch_started_at=NULL,
    next_retry_at=clock_timestamp() WHERE action_id=$1`, [replayId]))
  await assert.rejects(pool.query('UPDATE actions SET payload_version=0 WHERE action_id=$1', [replayId]))
  await assert.rejects(pool.query('UPDATE actions SET idempotency_key=gen_random_uuid() WHERE action_id=$1', [replayId]))
  await assert.rejects(pool.query("UPDATE actions SET payload_ciphertext='altered' WHERE action_id=$1", [replayId]))
  await assert.rejects(pool.query('DELETE FROM reattempt_attempts WHERE action_id=$1', [replayId]))
  replay.setOutcome('retry')
  replay.setPost(async () => { replay.commit(); return new Response(null, { status: 204 }) })
  assert.match(await replay.message(replayToken, 'booking status', replay.appFor(second)), /booked/)
  assert.equal(replay.writes.length, 2)
  assert.deepEqual(replay.writes[1], replay.writes[0])
  assert.equal(replay.bookings.size, 1)
  const history = (await pool.query('SELECT attempt_no FROM reattempt_attempts WHERE action_id=$1 ORDER BY attempt_no', [replayId])).rows
  assert.deepEqual(history.map(item => item.attempt_no), [1, 2])
  assert.equal(await allowReattemptReplay(replay.store, replayRef, replayId, 2, 60_000), false)

  for (const control of ['evening instead', 'cancel', 'STOP', 'takeover']) {
    stage('reattempt_veto_' + control.replaceAll(' ', '_'))
    const veto = fixture(pool, config, `veto-${control.replaceAll(' ', '-')}`)
    const vetoToken = await veto.start()
    const vetoRef = await veto.sessions.resume(vetoToken)
    assert(vetoRef)
    await veto.message(vetoToken, 'tomorrow morning')
    assert.match(await veto.message(vetoToken, 'yes'), /verif/i)
    const uncertain = await rowFor(vetoRef.id)
    assert.equal((await conversation(vetoRef.id)).state, 'needs_review')
    if (control === 'takeover') await locked(veto.store, vetoRef, (client, row) => takeOver(client, row, null))
    else await veto.message(vetoToken, control)
    assert.equal((await conversation(vetoRef.id)).action_version, null)
    assert.equal(await allowReattemptReplay(veto.store, vetoRef, uncertain.action_id, 1, 60_000), false)
    veto.setOutcome('retry')
    await veto.message(vetoToken, 'yes', undefined, control === 'STOP' ? 404 : 200)
    assert.equal(veto.writes.length, 1)
    assert.equal((await rowFor(vetoRef.id)).state, 'uncertain')
  }

  for (const control of ['STOP', 'takeover', 'correction']) {
    stage('reattempt_marked_' + control)
    const inflight = fixture(pool, config, 'marked-' + control)
    const inflightToken = await inflight.start()
    const inflightRef = await inflight.sessions.resume(inflightToken)
    assert(inflightRef)
    await inflight.message(inflightToken, 'tomorrow morning')
    inflight.setOutcome('confirmed')
    let received!: () => void
    let returned!: () => void
    const marked = new Promise<void>(resolve => { received = resolve })
    const complete = new Promise<void>(resolve => { returned = resolve })
    inflight.setPost(async () => { received(); await complete; return new Response(null, { status: 204 }) })
    const pending = inflight.message(inflightToken, 'yes')
    try {
      await Promise.race([marked, pending.then(() => assert.fail('Confirmation did not dispatch'))])
      if (control === 'takeover') {
        await locked({ ...inflight.store, pool: second }, inflightRef, (client, current) => takeOver(client, current, null))
      } else {
        const text = control === 'STOP' ? 'STOP and deliver tomorrow' : 'haan lekin shaam ko'
        assert.equal(await inflight.message(inflightToken, text, inflight.appFor(second)), '')
      }
    } finally {
      returned()
    }
    assert.equal(await pending, '')
    assert.equal((await rowFor(inflightRef.id)).state, 'succeeded')
    assert.equal((await rowFor(inflightRef.id)).result_message_seq, null)
    const state = await conversation(inflightRef.id)
    if (control === 'STOP') assert.equal(state.close_reason, 'stop')
    else if (control === 'takeover') assert.equal(state.owner, 'human')
    else {
      assert.equal(state.state, 'needs_review')
      assert.equal(state.action_version, null)
    }
    assert.equal(inflight.writes.length, 1)
    assert.equal(inflight.reads.length, 1)
  }

  stage('reattempt_quota_deferral')
  let saturated = false
  const limited = fixture(pool, config, 'quota', createTmsReliability({ limiter: {
    tryAcquire: () => saturated ? { kind: 'deferred', source: 'upstream', delayMs: 1e20 } : { kind: 'admitted' },
    imposeCooldown: () => {},
  } }))
  const limitedToken = await limited.start()
  const limitedRef = await limited.sessions.resume(limitedToken)
  assert(limitedRef)
  await limited.message(limitedToken, 'tomorrow morning')
  saturated = true
  assert.match(await limited.message(limitedToken, 'yes'), /verif/i)
  const deferred = await rowFor(limitedRef.id)
  assert.equal(deferred.state, 'pending')
  assert.equal(deferred.outcome_code, 'quota_deferred')
  assert.equal(deferred.attempt_count, 0)
  assert.equal(limited.writes.length, 0)
  assert(deferred.next_retry_at instanceof Date)
  await limited.message(limitedToken, 'STOP')
  assert.equal((await rowFor(limitedRef.id)).outcome_code, 'cancelled')

  stage('reattempt_terminal_reply_rollback')
  const atomic = fixture(pool, config, 'atom')
  const atomicToken = await atomic.start()
  const atomicRef = await atomic.sessions.resume(atomicToken)
  assert(atomicRef)
  await atomic.message(atomicToken, 'tomorrow morning')
  atomic.setOutcome('confirmed')
  await pool.query("ALTER TABLE messages ADD CONSTRAINT reject_test_assistant CHECK (actor<>'assistant') NOT VALID")
  try {
    assert.match(await atomic.message(atomicToken, 'yes'), /verif/i)
    const pending = await rowFor(atomicRef.id)
    assert.equal(pending.state, 'uncertain')
    assert.equal(pending.result_message_seq, null)
  } finally {
    await pool.query('ALTER TABLE messages DROP CONSTRAINT reject_test_assistant')
  }
  assert.match(await atomic.message(atomicToken, 'yes'), /booked/)
  assert.equal(atomic.writes.length, 1)
  await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1', [atomicRef.id])
  await atomic.message(atomicToken, 'booking status', undefined, 404)

  stage('reattempt_rejection_and_correction')
  const rejected = fixture(pool, config, 'rejected')
  const rejectedToken = await rejected.start()
  rejected.setPost(async () => new Response(null, { status: 422 }))
  await rejected.message(rejectedToken, 'tomorrow morning')
  await rejected.message(rejectedToken, 'evening instead')
  assert.match(await rejected.message(rejectedToken, 'please confirm 2026-12-25 morning'), /confirm.*evening/)
  assert.equal(rejected.writes.length, 0)
  assert.match(await rejected.message(rejectedToken, 'please confirm 2026-12-25 evening'), /rejected/)
  assert.equal(rejected.writes.length, 1)
  assert.equal(rejected.reads.length, 0)
  assert.match(await rejected.message(rejectedToken, 'yes'), /rejected/)
  assert.equal(rejected.writes.length, 1)

  stage('reattempt_date_at_dispatch')
  const midnight = fixture(pool, config, 'midnight')
  const midnightToken = await midnight.start()
  const midnightRef = await midnight.sessions.resume(midnightToken)
  assert(midnightRef)
  await midnight.message(midnightToken, 'today morning')
  const midnightRow = await midnight.sessions.load(midnightRef)
  const midnightProposal = await loadProposal(midnight.store, midnightRef)
  assert(midnightRow && midnightProposal)
  const midnightAction = await confirmProposal(midnight.store, midnightRef, {
    version: midnightRow.version, proposal: midnightProposal.version, decision: 'confirm', shipmentReattempt: true,
  })
  assert(midnightAction)
  midnight.today.now = new Date('2026-12-24T18:30:01Z')
  assert.equal(await midnight.message(midnightToken, 'booking status'), 'This appointment request was cancelled before dispatch.')
  assert.equal((await rowFor(midnightRef.id)).attempt_count, 0)
  assert.equal(midnight.writes.length, 0)
}

async function remediationChecks(pool: Pool, second: Pool, config: Config, stage: (name: string) => void) {
  const rowFor = async (id: string) => (await pool.query('SELECT * FROM actions WHERE action_id=$1', [id])).rows[0]
  const eventsFor = async (id: string) => (await pool.query(
    'SELECT event_type FROM timeline_events WHERE action_id=$1 ORDER BY event_id', [id],
  )).rows.map(r => r.event_type)

  stage('remediation_credential_expiry_after_claim')
  for (const mode of ['expired', 'revoked'] as const) {
    const test = fixture(pool, config, 'cred-' + mode)
    const token = await test.start()
    const { ref, action } = await prepare(test, token)
    let expiredAfterClaim = false
    const client = {
      ...test.client,
      async write(apiKey: string, authorize: () => Promise<never>, opts: { deadlineMs?: number; signal?: AbortSignal }) {
        return test.client.write(apiKey, async () => {
          expiredAfterClaim = true
          if (mode === 'expired') {
            await pool.query('UPDATE conversations SET credential_expires_at=clock_timestamp() WHERE conversation_id=$1', [ref.id])
          } else {
            await pool.query('UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL WHERE conversation_id=$1', [ref.id])
          }
          return authorize()
        }, opts)
      },
    }
    await advanceReattempt(test.store, ref, action, client as unknown as typeof test.client, budget())
    assert.equal(expiredAfterClaim, true)
    const row = await rowFor(action)
    assert.equal(row.state, 'blocked')
    assert.equal(row.block_reason, 'authorization_required')
    assert.equal(row.lease_token, null)
    assert.equal(row.lease_expires_at, null)
    assert.equal(row.attempt_count, 0)
    assert.equal(row.dispatch_started_at, null)
    assert.equal(test.writes.length, 0)
    assert(await claimAction(test.store, ref, { id: ref.id, action }) === null)
    assert((await eventsFor(action)).includes('action_blocked'))
  }

  stage('remediation_credential_missing_right_after_claim')
  {
    const test = fixture(pool, config, 'cred-right-after-claim')
    const token = await test.start()
    const { ref, action } = await prepare(test, token)
    const origQuery = pool.query.bind(pool)
    let triggered = false
    const interceptPool = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return async () => {
            const conn = await target.connect()
            const origConnQuery = conn.query.bind(conn)
            return new Proxy(conn, {
              get(c, p, r) {
                if (p === 'query') {
                  return async (...args: unknown[]) => {
                    const sql = typeof args[0] === 'string' ? args[0] : ''
                    if (!triggered && sql.includes('SELECT credential_ciphertext,credential_fingerprint')) {
                      triggered = true
                      await origQuery('UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL WHERE conversation_id=$1', [ref.id])
                    }
                    return (origConnQuery as (...a: unknown[]) => unknown)(...args)
                  }
                }
                const v = Reflect.get(c, p, r)
                return typeof v === 'function' ? v.bind(c) : v
              },
            })
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    await advanceReattempt({ ...test.store, pool: interceptPool }, ref, action, test.client, budget())
    assert.equal(triggered, true)
    const row = await rowFor(action)
    assert.equal(row.state, 'blocked')
    assert.equal(row.block_reason, 'authorization_required')
    assert.equal(row.lease_token, null)
    assert.equal(row.attempt_count, 0)
    assert.equal(row.lease_recoveries, 0)
    assert.equal(test.writes.length, 0)
  }

  stage('remediation_deferral_classification_and_recovery')
  const cases = [
    { name: 'db', outcome: { kind: 'database_unavailable' as const }, code: 'database_deferred', event: 'action_database_deferred' },
    { name: 'coord', outcome: { kind: 'quota_coordination_unavailable' as const }, code: 'database_deferred', event: 'action_database_deferred' },
    { name: 'cfg', outcome: { kind: 'missing_configuration' as const, variables: ['DATABASE_URL'] }, code: 'configuration_deferred', event: 'action_configuration_deferred' },
    { name: 'mig', outcome: { kind: 'migration_required' as const }, code: 'configuration_deferred', event: 'action_configuration_deferred' },
    { name: 'timeout', outcome: { kind: 'timeout' as const }, code: 'deadline_deferred', event: 'action_deadline_deferred' },
    { name: 'unavail', outcome: { kind: 'unavailable' as const }, code: 'dispatch_deferred', event: 'action_dispatch_deferred' },
    { name: 'quota', outcome: { kind: 'rate_limit' as const, retryAfterSeconds: 5 }, code: 'quota_deferred', event: 'action_quota_deferred' },
  ]
  for (const item of cases) {
    const test = fixture(pool, config, 'defer-' + item.name)
    const token = await test.start()
    const { ref, action } = await prepare(test, token)
    let fail = true
    const stubClient = {
      ...test.client,
      write: (apiKey: string, authorize: Parameters<typeof test.client.write>[1], opts: Parameters<typeof test.client.write>[2]) =>
        fail ? Promise.resolve(item.outcome) : test.client.write(apiKey, authorize, opts),
    }
    await advanceReattempt(test.store, ref, action, stubClient as typeof test.client, budget())
    const deferred = await rowFor(action)
    assert.equal(deferred.state, 'pending')
    assert.equal(deferred.outcome_code, item.code)
    assert.equal(deferred.lease_token, null)
    assert.equal(deferred.lease_expires_at, null)
    assert.equal(deferred.dispatch_started_at, null)
    assert.equal(deferred.attempt_count, 0)
    assert.equal(deferred.lease_recoveries, 0)
    assert((await eventsFor(action)).includes(item.event))
    assert(!(await eventsFor(action)).includes('action_quota_deferred') || item.code === 'quota_deferred')
    assert.equal(test.writes.length, 0)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM reattempt_attempts WHERE action_id=$1', [action])).rows[0].count, 0)

    // Verify clean recovery after the temporary pre-dispatch failure clears.
    if (item.name === 'db') {
      fail = false
      test.setPost(async () => { test.commit(); return new Response(null, { status: 204 }) })
      await new Promise(resolve => setTimeout(resolve, 1100))
      await advanceReattempt(test.store, ref, action, stubClient as typeof test.client, budget())
      const done = await rowFor(action)
      assert.equal(done.state, 'succeeded')
      assert.equal(done.attempt_count, 1)
      assert.equal(done.lease_recoveries, 0)
      assert.equal(test.writes.length, 1)
      assert.equal(test.bookings.size, 1)
    }
  }

  stage('remediation_overflow_safe_retry_scheduling')
  for (const [index, value] of [Infinity, -Infinity, NaN, -5, 0, 1e20].entries()) {
    const test = fixture(pool, config, 'defer-overflow-' + index)
    const token = await test.start()
    const { ref, action } = await prepare(test, token)
    const claim = await claimAction(test.store, ref, { id: ref.id, action })
    assert(claim)
    assert.equal(await deferReattempt(test.store, claim, 'quota_deferred', value), true)
    const row = await rowFor(action)
    assert.equal(row.state, 'pending')
    assert.equal(row.outcome_code, 'quota_deferred')
    assert.equal(row.attempt_count, 0)
    assert(row.next_retry_at instanceof Date)
    const deltaMs = row.next_retry_at.getTime() - row.updated_at.getTime()
    assert(deltaMs >= 900 && deltaMs <= 61_000)
  }

  stage('remediation_sql_transition_rejections')
  {
    const test = fixture(pool, config, 'sql-guards')
    const token = await test.start()
    const { ref, action } = await prepare(test, token)
    const claim = await claimAction(test.store, ref, { id: ref.id, action })
    assert(claim)
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='retry_safe',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [action]))
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='made_up',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [action]))
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='database_deferred',lease_token=NULL,lease_expires_at=NULL,attempt_count=1 WHERE action_id=$1", [action]))
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='database_deferred' WHERE action_id=$1", [action]))
    // Dispatched action cannot be deferred or blocked.
    assert(await authorizeDispatch({ ...test.store, budget: budget() }, claim))
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='database_deferred',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [action]))
    await assert.rejects(pool.query("UPDATE actions SET state='blocked',block_reason='authorization_required',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [action]))

    // Blocked reattempt actions cannot return to pending or processing.
    const blocked = fixture(pool, config, 'sql-guards-blocked')
    const blockedToken = await blocked.start()
    const blockedPrep = await prepare(blocked, blockedToken)
    const blockedClaim = await claimAction(blocked.store, blockedPrep.ref, { id: blockedPrep.ref.id, action: blockedPrep.action })
    assert(blockedClaim)
    await pool.query("UPDATE actions SET state='blocked',block_reason='authorization_required',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [blockedPrep.action])
    await assert.rejects(pool.query("UPDATE actions SET state='pending',block_reason=NULL,outcome_code='database_deferred' WHERE action_id=$1", [blockedPrep.action]))
    await assert.rejects(pool.query("UPDATE actions SET state='processing',block_reason=NULL,lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '30 seconds' WHERE action_id=$1", [blockedPrep.action]))

    // Legacy v0 actions reject v1 deferral outcome codes.
    const legacyTest = fixture(pool, config, 'sql-guards-v0')
    const legacyToken = await legacyTest.start()
    const legacyRef = await legacyTest.sessions.resume(legacyToken)
    assert(legacyRef)
    await legacyTest.message(legacyToken, 'tomorrow morning')
    const legacyRow = await legacyTest.sessions.load(legacyRef)
    const legacyProposal = await loadProposal(legacyTest.store, legacyRef)
    assert(legacyRow && legacyProposal)
    const legacyAction = await confirmProposal(legacyTest.store, legacyRef, {
      version: legacyRow.version, proposal: legacyProposal.version, decision: 'confirm',
    })
    assert(legacyAction)
    const legacyClaim = await claimAction(legacyTest.store, legacyRef)
    assert(legacyClaim?.action === legacyAction)
    await assert.rejects(pool.query("UPDATE actions SET state='pending',outcome_code='database_deferred',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1", [legacyAction]))
  }

  stage('remediation_cancel_or_takeover_after_replay_requeue')
  for (const control of ['STOP', 'takeover', 'cancel']) {
    const test = fixture(pool, config, 'replay-cancel-' + control)
    const token = await test.start()
    const ref = await test.sessions.resume(token)
    assert(ref)
    await test.message(token, 'tomorrow morning')
    test.setPost(async () => new Response(null, { status: 500 }))
    assert.match(await test.message(token, 'yes'), /verif/i)
    const action = (await pool.query('SELECT action_id FROM actions WHERE conversation_id=$1', [ref.id])).rows[0].action_id
    assert.equal(await allowReattemptReplay(test.store, ref, action, 1, 60_000), true)
    const requeued = await rowFor(action)
    assert.equal(requeued.state, 'pending')
    assert.equal(requeued.outcome_code, 'retry_safe')
    assert.equal(requeued.attempt_count, 1)
    assert.equal(requeued.dispatch_started_at, null)

    if (control === 'takeover') await locked({ ...test.store, pool: second }, ref, (db, row) => takeOver(db, row, null))
    else assert.equal(await test.message(token, control, test.appFor(second)), '')
    const after = await rowFor(action)
    assert.equal(after.state, 'failed')
    assert.equal(after.outcome_code, 'cancelled')
    assert.equal(after.attempt_count, 1)
    assert.equal(after.dispatch_started_at, null)
    assert.equal(await claimAction(test.store, ref, { id: ref.id, action }), null)
    assert.equal(test.writes.length, 1)
  }

  stage('remediation_recovery_starvation_h3')
  {
    const created: { action: string }[] = []
    for (let i = 0; i < 10; i++) {
      const test = fixture(pool, config, 'starve-' + i)
      const token = await test.start()
      const ref = await test.sessions.resume(token)
      assert(ref)
      await test.message(token, 'tomorrow morning')
      test.setPost(async () => new Response(null, { status: 500 }))
      assert.match(await test.message(token, 'yes'), /verif/i)
      const action = (await pool.query('SELECT action_id FROM actions WHERE conversation_id=$1', [ref.id])).rows[0].action_id
      created.push({ action })
    }
    // Clear prior reconciliation events so the 10 older poisoned uncertain actions sit at the front of the queue.
    for (let i = 0; i < 10; i++) {
      await pool.query(`DELETE FROM timeline_events WHERE action_id=$1 AND event_type='action_reconciliation_pending'`, [created[i]!.action])
    }
    const healthy = fixture(pool, config, 'starve-healthy')
    const healthyToken = await healthy.start()
    const healthyRef = await healthy.sessions.resume(healthyToken)
    assert(healthyRef)
    await healthy.message(healthyToken, 'tomorrow morning')
    healthy.setPost(async () => { healthy.commit(); return new Response(null, { status: 204 }) })
    healthy.setReadFailure(() => new Response(null, { status: 500 }))
    assert.match(await healthy.message(healthyToken, 'yes'), /verif/i)
    const healthyAction = (await pool.query('SELECT action_id FROM actions WHERE conversation_id=$1', [healthyRef.id])).rows[0].action_id
    await pool.query(`DELETE FROM timeline_events WHERE action_id=$1 AND event_type='action_reconciliation_pending'`, [healthyAction])
    healthy.setReadFailure()

    // Corrupt ciphertext? No — immutable trigger protects payload_ciphertext, so fail client.read with throw for the 10 poisoned ones!
    let calls = 0
    const flakyClient = {
      ...healthy.client,
      async read(apiKey: string, target: Parameters<typeof healthy.client.read>[1], opts: Parameters<typeof healthy.client.read>[2], before?: Parameters<typeof healthy.client.read>[3]) {
        calls++
        if (target.awb === '000starve-healthy') return healthy.client.read(apiKey, target, opts, before)
        throw Error('SYNTHETIC_POISONED_READ')
      },
    }
    const pass1 = await recoverAbandonedReattempts(healthy.store, flakyClient as typeof healthy.client, budget())
    assert.equal(pass1.inspected, 10)
    assert.equal(pass1.unavailable, 10)
    const pass2 = await recoverAbandonedReattempts(healthy.store, flakyClient as typeof healthy.client, budget())
    assert.equal(pass2.settled, 1)
    assert.equal((await rowFor(healthyAction)).state, 'succeeded')
    assert(calls >= 11)
  }
}
