import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { createDemoClients, createEvaluatorRuntime } from '../server/eval.ts'
import { transaction } from '../server/db.ts'
import { listReattemptRecovery, recoverAddress, recoverDeliveryAction, recoverReattempt } from '../server/persistence/actions.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { resolveConversationCredential } from '../server/persistence/credentials.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { confirmProposal, saveProposal } from '../server/persistence/proposals.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { lockTenant, type Ref, type Store } from '../server/persistence/records.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { opsMetricsResponseSchema } from '../shared/ops.ts'
import { deliveryWindow } from '../server/window.ts'

const origin = 'https://demo-parity.example.invalid'
const customerCookie = '__Host-ndr_customer'
const operatorCookie = '__Host-ndr_operator'
const secretA = 'SYNTHETIC-PARITY-DEMO-A-KEY-19B'
const secretB = 'SYNTHETIC-PARITY-DEMO-B-KEY-19B'
const rotatedKey = 'SYNTHETIC-PARITY-ROTATED-KEY-19B'
const evalKey = 'SYNTHETIC-PARITY-EVAL-KEY-19B'
const paymentUrlSentinel = 'https://pay.synthetic.invalid/secret-checkout-token-19B'
const streetSentinel = '42 Hidden Lane Secret Courtyard'

interface MockShipment {
  status: string
  paymentMode: 'cod' | 'prepaid_pending'
  paymentLink?: string
  paymentLinkSent?: boolean
  rtoInitiated?: boolean
  rtoCompleted?: boolean
  optedOut: boolean
  address?: { line1: string; landmark?: string; city: string; pincode: string }
  timeline: Array<Record<string, unknown>>
  reattemptPosts: number
  addressPosts: number
  addressGets: number
  prepaidPosts: number
  rtoPosts: number
  optOutPosts: number
  mode?: 'ok' | 'timeout_after_accept' | 'post_500' | 'ambiguous_200'
  baselineHook?: () => Promise<void>
  postHook?: () => Promise<void>
}

function defaultShipment(): MockShipment {
  return {
    status: 'ndr',
    paymentMode: 'cod',
    optedOut: false,
    timeline: [],
    reattemptPosts: 0,
    addressPosts: 0,
    addressGets: 0,
    prepaidPosts: 0,
    rtoPosts: 0,
    optOutPosts: 0,
  }
}

function postJson(app: ReturnType<typeof createApp>, path: string, body: unknown, cookie?: string, binding?: string) {
  return Promise.resolve(app.request(path, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(binding ? { 'X-Customer-Conversation': binding } : {}),
    },
    body: JSON.stringify(body),
  }))
}

function getJson(app: ReturnType<typeof createApp>, path: string, cookie: string, binding?: string) {
  return Promise.resolve(app.request(path, {
    method: 'GET',
    headers: { Cookie: cookie, ...(binding ? { 'X-Customer-Conversation': binding } : {}) },
  }))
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
      throw Error('Expected customer requests waiting on tenant lock')
    })
    assert(pending)
    return await pending
  } finally {
    client.release()
    await pending?.catch(() => {})
  }
}

export async function demoParityChecks(pool: Pool, second: Pool, stage: (name: string) => void) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const fixedNow = () => new Date('2026-12-25T10:00:00+05:30')
  const [today, tomorrow] = deliveryWindow(fixedNow()).filter(d => d.eligible).map(d => d.date)
  assert(today && tomorrow)

  const demoA = 'demo-19b-alpha'
  const demoB = 'demo-19b-beta'
  const demoUnbound = 'demo-19b-unbound'
  const demoDisabled = 'demo-19b-disabled'
  const bindingA = { tenant: demoA, apiKey: secretA }
  const bindingB = { tenant: demoB, apiKey: secretB }
  const fpA = config.digest('tenant', secretA)
  const fpB = config.digest('tenant', secretB)

  await pool.query(
    `INSERT INTO tenants(tenant_id,scope,credential_fingerprint,disabled_at) VALUES
     ($1,'demo',$2,NULL),
     ($3,'demo',$4,NULL),
     ($5,'demo',NULL,NULL),
     ($6,'demo',$7,clock_timestamp())`,
    [demoA, fpA, demoB, fpB, demoUnbound, demoDisabled, config.digest('tenant', 'SYNTHETIC-DISABLED-19B')],
  )

  const operatorPassword = 'Synthetic-Operator-Password-19B!'
  await provisionOperator(pool, demoA, 'ops.parity', operatorPassword)

  const shipments = new Map<string, MockShipment>()
  const pinModes = new Map<string, unknown>()
  let pinHook: (() => Promise<void>) | undefined
  const keyFor = (key: string, awb: string) => `${key}::${awb}`
  const shipmentOf = (key: string, awb: string) => {
    const k = keyFor(key, awb)
    let entry = shipments.get(k)
    if (!entry) {
      entry = defaultShipment()
      shipments.set(k, entry)
    }
    return entry
  }

  let providerCalls = 0
  const fakeFetch: typeof fetch = async (input, init) => {
    providerCalls++
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://d2fx6o52qv8n2b.cloudfront.net')
    assert.equal(init?.redirect, 'error')
    const key = new Headers(init?.headers).get('authorization')?.slice(7) ?? ''
    if (url.pathname === '/v1/ndr') {
      const awb = url.searchParams.get('awb') ?? ''
      return Response.json({
        data: [{
          awb,
          ndr_id: 'eval-19b-' + awb,
          reason_code: 'CUSTOMER_NOT_REACHABLE',
          brand: 'synthetic',
          status: 'open',
          attempted_at: '2026-12-25T00:00:00Z',
          customer: { preferred_language: 'en', phone: '+919822200001' },
        }],
        next_page: null,
      })
    }
    if (url.pathname.startsWith('/v1/pincodes/')) {
      const pin = decodeURIComponent(url.pathname.split('/')[3]!)
      if (pinHook) {
        const hook = pinHook
        pinHook = undefined
        await hook()
      }
      if (pinModes.has(pin)) {
        const custom = pinModes.get(pin)
        if (custom === 'http_503') return new Response(null, { status: 503 })
        return Response.json(custom)
      }
      if (pin === '600010') return Response.json({ pincode: '600010', serviceable: true })
      if (pin === '600020') return Response.json({ pincode: '600020', serviceable: true })
      if (pin === '600099') return Response.json({ pincode: '600099', serviceable: false })
      return Response.json({ pincode: pin, serviceable: false })
    }
    const parts = url.pathname.split('/')
    assert.equal(parts[2], 'shipments')
    const awb = decodeURIComponent(parts[3]!)
    const endpoint = parts[4]
    const st = shipmentOf(key, awb)
    if (init?.method === 'GET') {
      if (st.address !== undefined) st.addressGets++
      if (st.baselineHook) {
        const hook = st.baselineHook
        st.baselineHook = undefined
        await hook()
      }
      return Response.json({
        awb,
        status: st.status,
        payment_mode: st.paymentMode,
        ...(st.paymentLink ? { payment_link: st.paymentLink } : {}),
        ...(st.paymentLinkSent !== undefined ? { payment_link_sent: st.paymentLinkSent } : {}),
        ...(st.rtoInitiated !== undefined ? { rto_initiated: st.rtoInitiated } : {}),
        ...(st.rtoCompleted !== undefined ? { rto_completed: st.rtoCompleted } : {}),
        opted_out: st.optedOut,
        ...(st.address ? { address: st.address } : {}),
        timeline: st.timeline,
      })
    }
    const parsedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    const idemp = new Headers(init?.headers).get('idempotency-key') ?? undefined
    if (st.mode === 'post_500') return new Response(null, { status: 500 })
    if (endpoint === 'reattempt') {
      st.reattemptPosts++
      st.timeline.push({ event: 'reattempt_scheduled', date: parsedBody.date, slot: parsedBody.slot, idempotency_key: idemp })
      if (st.mode === 'timeout_after_accept') throw new TypeError('Simulated dropped reply after acceptance')
      if (st.mode === 'ambiguous_200') return Response.json({ awb, status: 'pending' })
      return Response.json({ awb, status: 'ok', date: parsedBody.date, slot: parsedBody.slot, idempotency_key: idemp })
    }
    if (endpoint === 'address') {
      st.addressPosts++
      const addr = parsedBody as { line1: string; landmark: string; city: string; pincode: string }
      st.address = { line1: addr.line1, landmark: addr.landmark, city: addr.city, pincode: addr.pincode }
      st.timeline.push({ event: 'address_updated' })
      if (st.postHook) {
        const hook = st.postHook
        st.postHook = undefined
        await hook()
      }
      if (st.mode === 'timeout_after_accept') throw new TypeError('Simulated dropped address reply')
      if (st.mode === 'ambiguous_200') return Response.json({ awb, status: 'accepted' })
      return Response.json({ awb, status: 'address_updated', address: st.address })
    }
    if (endpoint === 'payment-mode') {
      st.prepaidPosts++
      st.status = 'prepaid_pending'
      st.paymentMode = 'prepaid_pending'
      st.paymentLink = paymentUrlSentinel
      st.paymentLinkSent = true
      st.timeline.push({ event: 'payment_link_sent' })
      if (st.mode === 'timeout_after_accept') throw new TypeError('Simulated dropped prepaid reply')
      return Response.json({
        awb,
        status: 'prepaid_pending',
        payment_mode: 'prepaid_pending',
        payment_link: paymentUrlSentinel,
        payment_link_sent: true,
      })
    }
    if (endpoint === 'rto') {
      st.rtoPosts++
      st.status = 'rto_confirmed'
      st.rtoInitiated = true
      st.rtoCompleted = false
      st.timeline.push({ event: 'rto_confirmed' })
      if (st.mode === 'timeout_after_accept') throw new TypeError('Simulated dropped rto reply')
      return Response.json({ awb, status: 'rto_confirmed', rto_initiated: true, rto_completed: false })
    }
    if (endpoint === 'opt-out') {
      st.optOutPosts++
      st.status = 'opted_out'
      st.optedOut = true
      st.timeline.push({ event: 'opt_out_recorded' })
      return Response.json({ awb, status: 'opted_out', opted_out: true })
    }
    throw Error('Unexpected endpoint: ' + url.pathname)
  }

  const origFetch = globalThis.fetch
  const origWarn = console.warn
  const origError = console.error
  const warnLogs: string[] = []
  const errorLogs: string[] = []
  let unexpectedGlobalFetch = 0
  globalThis.fetch = async () => {
    unexpectedGlobalFetch++
    throw Error('Unexpected global fetch')
  }
  console.warn = (...args) => { warnLogs.push(args.map(String).join(' ')) }
  console.error = (...args) => { errorLogs.push(args.map(String).join(' ')) }

  const makeReliability = () => createTmsReliability({ limiter: postgresLimiter(pool, config) })
  const makeApp = (options: {
    binding?: typeof bindingA | null
    automated?: boolean
    withClients?: boolean
    reliability?: ReturnType<typeof makeReliability>
  } = {}) => {
    const binding = options.binding === undefined ? bindingA : options.binding
    const store: Store = {
      pool,
      config,
      businessClock: fixedNow,
      ...(binding ? { demoCredential: binding } : {}),
    }
    const demoClients = options.withClients === false
      ? undefined
      : createDemoClients(fakeFetch, options.reliability ?? makeReliability())
    return {
      store,
      demoClients,
      app: createApp(undefined, { enabled: false }, {
        origin,
        secure: true,
        store,
        demoClients,
        demoDelivery: demoClients?.delivery,
        automatedCustomerTurns: options.automated ?? true,
      }),
    }
  }

  const seedDemoChat = async (
    tenant: string,
    ndrId: string,
    awb: string,
    reason: string,
    phone = '+919822200010',
    language = 'en',
  ) => {
    const customerRef = phone ? config.digest('customer', tenant, 'delivery-chat', phone) : null
    await pool.query(
      `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,brand,status,attempted_at,preferred_language,customer_ref)
       VALUES ($1,$2,$3,$4,'synthetic','open',clock_timestamp(),$5,$6)`,
      [tenant, ndrId, awb, reason, language, customerRef],
    )
    const tenantFp = tenant === demoA ? fpA : fpB
    const opened = await openDemoConversation({ pool, config }, { tenant, credentialFingerprint: tenantFp }, ndrId)
    assert.equal(opened, 'created')
    const created = (await pool.query<{ id: string }>(
      `SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2`,
      [tenant, ndrId],
    )).rows[0]
    assert(created)
    return { tenant, scope: 'demo' as const, id: created.id }
  }

  const issueCustomerCookie = async (app: ReturnType<typeof createApp>, ref: Ref) => {
    const grant = await customerAuth({ pool, config }).issueGrant(ref)
    assert(grant)
    const res = await postJson(app, '/api/customer/auth/exchange', { grant })
    assert.equal(res.status, 200)
    const setCookie = res.headers.get('set-cookie') ?? ''
    const match = new RegExp(`${customerCookie}=([\\w-]{43})`).exec(setCookie)
    assert(match?.[1])
    return `${customerCookie}=${match[1]}`
  }

  const actionsFor = async (tenant: string, ndrId: string) =>
    (await pool.query<{
      action_id: string
      kind: string
      state: string
      outcome_code: string | null
      block_reason: string | null
      idempotency_key: string
      attempt_count: number
      evidence_source: string | null
      payload_version: number
      address_wire: boolean
      delivery_wire: boolean
    }>(
      `SELECT action_id,kind,state,outcome_code,block_reason,idempotency_key,attempt_count,
        evidence_source,payload_version,address_wire,delivery_wire
       FROM actions WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY created_at,action_id`,
      [tenant, ndrId],
    )).rows

  const resetQuotas = async () => {
    await pool.query('DELETE FROM tms_rate_limits')
  }

  try {
    const primary = makeApp()

    // 1. Authenticated demo customer end-to-end reattempt + 13. duplicate confirmation + 27. secret exclusion + 28. ops timeline.
    stage('demo_19b_reattempt_and_ops')
    const reattemptRef = await seedDemoChat(demoA, 'ndr-19b-reattempt', 'AWB-19B-REATTEMPT', 'CUSTOMER_NOT_REACHABLE', '+919822200011')
    const reattemptCookie = await issueCustomerCookie(primary.app, reattemptRef)
    // Demo conversation credential columns remain NULL per db/003.sql.
    const demoCols = (await pool.query(
      `SELECT num_nonnulls(credential_ciphertext,credential_expires_at,session_expires_at,token_digest) AS n
       FROM conversations WHERE conversation_id=$1`, [reattemptRef.id],
    )).rows[0]
    assert.equal(demoCols.n, 0)
    // Proposal turn (IST tomorrow morning).
    const propRes = await postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, reattemptCookie)
    assert.equal(propRes.status, 200)
    const propJson = await propRes.json() as { messages: { text: string }[] }
    assert(propJson.messages[0]?.text.includes(tomorrow))
    assert.equal(shipmentOf(secretA, 'AWB-19B-REATTEMPT').reattemptPosts, 0)
    // Confirm turn.
    const proposalHistory = await (await getJson(primary.app, '/api/customer/messages', reattemptCookie, reattemptRef.id)).json()
    assert.equal(proposalHistory.state, 'awaiting_confirmation')
    const confRes = await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` },
      reattemptCookie, reattemptRef.id)
    assert.equal(confRes.status, 200)
    const confText = JSON.stringify(await confRes.json())
    assert(confText.includes(tomorrow))
    assert(!confText.includes(secretA))
    assert(!confText.includes(demoA))
    assert.equal(shipmentOf(secretA, 'AWB-19B-REATTEMPT').reattemptPosts, 1)
    const reattemptActions = await actionsFor(demoA, 'ndr-19b-reattempt')
    assert.equal(reattemptActions.length, 1)
    const firstReattempt = reattemptActions[0]!
    assert.equal(firstReattempt.state, 'succeeded')
    assert.equal(firstReattempt.payload_version, 1)
    assert(!confText.includes(firstReattempt.idempotency_key))
    const providerCountAfterWrite = providerCalls
    const terminal = await getJson(primary.app, '/api/customer/messages', reattemptCookie, reattemptRef.id)
    assert.equal(terminal.status, 200)
    const terminalView = await terminal.json() as {
      state: string; can_send: boolean; messages: { sender: string; text: string | null }[]
    }
    assert.equal(terminalView.state, 'closed')
    assert.equal(terminalView.can_send, false)
    assert.equal(terminalView.messages.at(-1)?.sender, 'assistant')
    assert.equal(terminalView.messages.at(-1)?.text, JSON.parse(confText).messages[0].text)
    assert(!(JSON.stringify(terminalView).includes(firstReattempt.idempotency_key)))
    const boundDuplicate = await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` },
      reattemptCookie, reattemptRef.id)
    assert.equal(boundDuplicate.status, 401)
    assert.equal(providerCalls, providerCountAfterWrite)
    // Duplicate confirmation yields same receipt and zero additional POSTs.
    const dupRes = await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, reattemptCookie)
    assert.equal(dupRes.status, 200)
    assert.equal(shipmentOf(secretA, 'AWB-19B-REATTEMPT').reattemptPosts, 1)
    assert.equal((await actionsFor(demoA, 'ndr-19b-reattempt')).length, 1)

    // Verify ops login + accurate timeline and message attribution.
    await pool.query('DELETE FROM browser_login_limits')
    const loginRes = await postJson(primary.app, '/api/ops/auth/login', { username: 'ops.parity', password: operatorPassword })
    assert.equal(loginRes.status, 200)
    const opMatch = new RegExp(`${operatorCookie}=([\\w-]{43})`).exec(loginRes.headers.get('set-cookie') ?? '')
    assert(opMatch?.[1])
    const opCookie = `${operatorCookie}=${opMatch[1]}`
    const opsMsgs = await (await getJson(primary.app, `/api/ops/conversations/${reattemptRef.id}/messages`, opCookie)).json() as {
      messages: { actor: string; text: string }[]
    }
    assert(opsMsgs.messages.some(m => m.actor === 'customer' && m.text === 'Tomorrow morning'))
    assert(opsMsgs.messages.some(m => m.actor === 'assistant' && m.text.includes('booked')))
    const opsTl = await (await getJson(primary.app, `/api/ops/conversations/${reattemptRef.id}/timeline`, opCookie)).json() as {
      events: { event_type: string }[]
    }
    const tlTypes = new Set(opsTl.events.map(i => i.event_type))
    for (const expected of ['conversation_started', 'proposal_presented', 'action_created', 'dispatch_authorized', 'action_succeeded']) {
      assert(tlTypes.has(expected), `missing timeline event ${expected}`)
    }

    // 2. Address correction + 5. invalid/mismatched PIN + 6. PIN changed after presentation + 7. unserviceable/unavailable PIN.
    stage('demo_19b_address_and_pin')
    await resetQuotas()
    const addrAwb = 'AWB-19B-ADDR'
    shipmentOf(secretA, addrAwb).address = { line1: 'Old Road', city: 'Chennai', pincode: '600001' }
    const addrRef = await seedDemoChat(demoA, 'ndr-19b-addr', addrAwb, 'ADDRESS_ISSUE', '+919822200012')
    const addrCookie = await issueCustomerCookie(primary.app, addrRef)
    // Invalid mismatched PIN evidence returns unavailable and creates zero actions.
    pinModes.set('600011', { pincode: '999999', serviceable: true })
    const badPinRes = await postJson(primary.app, '/api/customer/messages', { text: `${streetSentinel}, Park, Chennai, 600011` }, addrCookie)
    assert.equal(badPinRes.status, 200)
    assert(JSON.stringify(await badPinRes.json()).includes('unavailable'))
    assert.equal((await actionsFor(demoA, 'ndr-19b-addr')).length, 0)
    // Contradictory non-boolean PIN flag rejected.
    pinModes.set('600012', { pincode: '600012', serviceable: true, pending: 'true' })
    const flagRes = await postJson(primary.app, '/api/customer/messages', { text: 'PIN: 600012' }, addrCookie)
    assert.equal(flagRes.status, 200)
    assert(JSON.stringify(await flagRes.json()).includes('unavailable'))
    // Unavailable HTTP 503 PIN lookup.
    pinModes.set('600013', 'http_503')
    const unavailRes = await postJson(primary.app, '/api/customer/messages', { text: 'PIN: 600013' }, addrCookie)
    assert.equal(unavailRes.status, 200)
    assert(JSON.stringify(await unavailRes.json()).includes('unavailable'))
    // Unserviceable PIN keeps other fields and rejects confirmation.
    const unservRes = await postJson(primary.app, '/api/customer/messages', { text: 'PIN: 600099' }, addrCookie)
    assert.equal(unservRes.status, 200)
    assert(JSON.stringify(await unservRes.json()).includes('another PIN'))
    assert.equal((await actionsFor(demoA, 'ndr-19b-addr')).length, 0)
    // Valid PIN 600010 presents proposal.
    const goodPinRes = await postJson(primary.app, '/api/customer/messages', { text: 'PIN: 600010' }, addrCookie)
    assert.equal(goodPinRes.status, 200)
    const presentedAddrText = JSON.stringify(await goodPinRes.json())
    const revMatch = /Confirm #(\d+)/.exec(presentedAddrText)
    assert(revMatch?.[1])
    const oldRev = revMatch[1]
    // Change PIN after presentation — old confirmation cannot authorize the changed PIN.
    const changedRes = await postJson(primary.app, '/api/customer/messages', { text: 'PIN: 600020' }, addrCookie)
    assert.equal(changedRes.status, 200)
    const newRevMatch = /Confirm #(\d+)/.exec(JSON.stringify(await changedRes.json()))
    assert(newRevMatch?.[1] && newRevMatch[1] !== oldRev)
    const staleConfirm = await postJson(primary.app, '/api/customer/messages', { text: `Confirm #${oldRev}` }, addrCookie)
    assert.equal(staleConfirm.status, 200)
    assert.equal(shipmentOf(secretA, addrAwb).addressPosts, 0)
    assert.equal((await actionsFor(demoA, 'ndr-19b-addr')).length, 0)
    // Confirm the current revision for 600020.
    const addrDone = await postJson(primary.app, '/api/customer/messages', { text: `Confirm #${newRevMatch[1]}` }, addrCookie)
    assert.equal(addrDone.status, 200)
    assert(JSON.stringify(await addrDone.json()).includes('Address updated'))
    assert.equal(shipmentOf(secretA, addrAwb).addressPosts, 1)
    assert.equal(shipmentOf(secretA, addrAwb).address?.pincode, '600020')
    assert.equal((await actionsFor(demoA, 'ndr-19b-addr'))[0]!.evidence_source, 'sync_corroborated')
    // Timeline excludes raw street address sentinel.
    const addrTl = await (await getJson(primary.app, `/api/ops/conversations/${addrRef.id}/timeline`, opCookie)).text()
    assert(!addrTl.includes(streetSentinel))

    // 3. COD-to-prepaid conversion (payment link owned by TMS, excluded from replies and logs).
    stage('demo_19b_prepaid_and_rto')
    await resetQuotas()
    const prepaidAwb = 'AWB-19B-PREPAID'
    const prepaidRef = await seedDemoChat(demoA, 'ndr-19b-prepaid', prepaidAwb, 'COD_NOT_READY', '+919822200013')
    const prepaidCookie = await issueCustomerCookie(primary.app, prepaidRef)
    const preProp = await postJson(primary.app, '/api/customer/messages', { text: 'Switch to prepaid' }, prepaidCookie)
    assert.equal(preProp.status, 200)
    const preMatch = /Confirm prepaid #(\d+)/.exec(JSON.stringify(await preProp.json()))
    assert(preMatch?.[1])
    assert.equal(shipmentOf(secretA, prepaidAwb).prepaidPosts, 0)
    const preConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm prepaid #${preMatch[1]}` }, prepaidCookie)
    assert.equal(preConf.status, 200)
    const preDoneText = JSON.stringify(await preConf.json())
    assert(preDoneText.includes('Payment is still pending'))
    assert(!preDoneText.includes(paymentUrlSentinel))
    assert.equal(shipmentOf(secretA, prepaidAwb).prepaidPosts, 1)
    const preState = (await pool.query('SELECT close_reason FROM conversations WHERE conversation_id=$1', [prepaidRef.id])).rows[0]
    assert.equal(preState.close_reason, 'payment_pending')

    // 4. Explicit RTO confirmation (dispute clarification first, STOP never authorizes RTO).
    const rtoAwb = 'AWB-19B-RTO'
    const rtoRef = await seedDemoChat(demoA, 'ndr-19b-rto', rtoAwb, 'CUSTOMER_REFUSED', '+919822200014')
    const rtoCookie = await issueCustomerCookie(primary.app, rtoRef)
    const dispRes = await postJson(primary.app, '/api/customer/messages', { text: "I didn't order this" }, rtoCookie)
    assert.equal(dispRes.status, 200)
    assert(JSON.stringify(await dispRes.json()).includes('did not place this order'))
    assert.equal(shipmentOf(secretA, rtoAwb).rtoPosts, 0)
    const rtoProp = await postJson(primary.app, '/api/customer/messages', { text: 'Return to sender' }, rtoCookie)
    assert.equal(rtoProp.status, 200)
    const rtoMatch = /Confirm return #(\d+)/.exec(JSON.stringify(await rtoProp.json()))
    assert(rtoMatch?.[1])
    const rtoConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm return #${rtoMatch[1]}` }, rtoCookie)
    assert.equal(rtoConf.status, 200)
    assert(JSON.stringify(await rtoConf.json()).includes('return to sender'))
    assert.equal(shipmentOf(secretA, rtoAwb).rtoPosts, 1)
    const rtoConv = (await pool.query('SELECT close_reason FROM conversations WHERE conversation_id=$1', [rtoRef.id])).rows[0]
    assert.equal(rtoConv.close_reason, 'rto')

    stage('metrics_after_demo_dispatch')
    const callsBeforeMetrics = providerCalls
    const response = await getJson(primary.app, '/api/ops/metrics', opCookie)
    assert.equal(response.status, 200)
    const metrics = opsMetricsResponseSchema.parse(await response.json())
    assert.equal(metrics.total_cases, 4)
    assert.equal(metrics.contacted_cases, 4)
    assert.equal(metrics.resolved_cases, 3)
    assert.equal(metrics.confirmed_rto_cases, 1)
    assert.equal(metrics.provisionally_rescued_cases, 2)
    assert.equal(metrics.pending_cases, 0)
    assert.equal(metrics.median_resolution.sample_size, 3)
    assert.deepEqual(metrics.provisional_rescue_rate, { numerator: 2, denominator: 4, percentage: 50 })
    assert.equal(providerCalls, callsBeforeMetrics)

    // 8. Wrong tenant with identical AWB + 9. evaluator/demo credential separation.
    stage('demo_19b_isolation_and_credentials')
    await resetQuotas()
    const sharedAwb = 'AWB-19B-SHARED'
    const tenantARef = await seedDemoChat(demoA, 'ndr-19b-shared-a', sharedAwb, 'CUSTOMER_NOT_REACHABLE', '+919822200020')
    const tenantBRef = await seedDemoChat(demoB, 'ndr-19b-shared-b', sharedAwb, 'CUSTOMER_NOT_REACHABLE', '+919822200021')
    const cookieA = await issueCustomerCookie(primary.app, tenantARef)
    assert.equal((await postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, cookieA)).status, 200)
    assert.equal((await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, cookieA)).status, 200)
    assert.equal(shipmentOf(secretA, sharedAwb).reattemptPosts, 1)
    assert.equal(shipmentOf(secretB, sharedAwb).reattemptPosts, 0)
    assert.equal((await actionsFor(demoB, 'ndr-19b-shared-b')).length, 0)
    // Demo A binding cannot resolve Tenant B conversation; evaluator cannot fall back to demo.
    assert.equal((await resolveConversationCredential(tenantBRef, pool, config, bindingA)).kind, 'invalid')
    let evalClock = new Date('2026-12-25T21:22:00+05:30')
    const schedulingTime = () => evalClock
    const naturalRequest = { text: 'Can you deliver my parcel tomorrow evening?' }
    const eveningPrompt = { messages: [{ text: 'Would you like another delivery attempt on Saturday, 26 December in the evening (IST)? Reply “confirm 2026-12-26 evening” or “Yes, correct”.' }] }
    const evalRt = createEvaluatorRuntime({ pool, config, demoCredential: bindingA, businessClock: schedulingTime },
      fakeFetch, makeReliability())
    const both = createApp(undefined, { enabled: true, service: evalRt.service }, {
      origin, secure: true, store: { pool, config },
    })
    const evalResponse = await postJson(both, '/api/eval/conversations', { awb: 'AWB-19B-EVAL', tms_api_key: evalKey })
    assert.equal(evalResponse.status, 200)
    const evalStart = await evalResponse.json()
    assert.deepEqual(Object.keys(evalStart).sort(), ['conversation_id', 'messages'])
    assert.match(evalStart.conversation_id, /^[A-Za-z0-9_-]{43}$/)
    stage('customer_20c_evaluator_scheduling')
    const beforeSchedule = providerCalls
    const evalTurn = await postJson(both, '/api/eval/conversations/' + evalStart.conversation_id + '/messages', naturalRequest)
    assert.equal(evalTurn.status, 200)
    assert.deepEqual(await evalTurn.json(), eveningPrompt)
    evalClock = new Date('2026-12-26T21:22:00+05:30')
    const evalSunday = await postJson(both, '/api/eval/conversations/' + evalStart.conversation_id + '/messages', naturalRequest)
    assert.equal(evalSunday.status, 200)
    assert.match((await evalSunday.json()).messages[0].text, /excluding Sundays/)
    evalClock = new Date('2026-12-25T21:22:00+05:30')
    assert.equal(providerCalls, beforeSchedule)
    const evalConv = (await pool.query<{ tenant_id: string; conversation_id: string }>(
      `SELECT tenant_id,conversation_id FROM conversations WHERE scope='evaluator' LIMIT 1`,
    )).rows[0]!
    assert.equal((await getJson(both, '/api/customer/messages', customerCookie + '=' + evalStart.conversation_id)).status, 401)
    assert.equal((await getJson(both, '/api/customer/messages', cookieA, evalConv.conversation_id)).status, 409)
    assert.equal(await customerAuth({ pool, config }).issueGrant({
      scope: 'evaluator', tenant: evalConv.tenant_id, id: evalConv.conversation_id,
    }), null)
    const customerToken = cookieA.split('=')[1]!
    const deniedEvalMessage = await postJson(both, '/api/eval/conversations/' + customerToken + '/messages', { text: 'hello' })
    assert.equal(deniedEvalMessage.status, 404)
    assert.deepEqual(await deniedEvalMessage.json(), { error: 'missing' })
    await pool.query(
      `UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL WHERE conversation_id=$1`,
      [evalConv.conversation_id],
    )
    assert.equal((await resolveConversationCredential(
      { tenant: evalConv.tenant_id, scope: 'evaluator', id: evalConv.conversation_id }, pool, config, bindingA,
    )).kind, 'missing')
    // Ops tenant A cannot see tenant B conversation with identical AWB.
    assert.equal((await getJson(primary.app, `/api/ops/conversations/${tenantBRef.id}`, opCookie)).status, 404)

    // 10. Disabled tenant & revoked session (during lock wait, PIN lookup, and baseline GET before dispatch).
    stage('demo_19b_revocation_and_rotation')
    await resetQuotas()
    const lockRef = await seedDemoChat(demoA, 'ndr-19b-lock-rev', 'AWB-19B-LOCK-REV', 'CUSTOMER_NOT_REACHABLE', '+919822200030')
    const lockCookie = await issueCustomerCookie(primary.app, lockRef)
    const [revokedLockRes] = await waitForTenantLockQueue(pool, lockRef, [
      () => postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, lockCookie),
    ], async () => {
      await customerAuth({ pool, config }).logout(lockCookie.split('=')[1])
    })
    assert(revokedLockRes)
    assert.equal(revokedLockRes.status, 401)

    // Revocation during PIN lookup prevents proposal presentation and action creation.
    const pinRevRef = await seedDemoChat(demoA, 'ndr-19b-pin-rev', 'AWB-19B-PIN-REV', 'ADDRESS_ISSUE', '+919822200031')
    shipmentOf(secretA, 'AWB-19B-PIN-REV').address = { line1: 'Old', city: 'Chennai', pincode: '600001' }
    const pinRevCookie = await issueCustomerCookie(primary.app, pinRevRef)
    pinHook = async () => { await customerAuth({ pool, config }).logout(pinRevCookie.split('=')[1]) }
    const pinRevRes = await postJson(primary.app, '/api/customer/messages', { text: '12 Main St, Park, Chennai, 600010' }, pinRevCookie)
    assert.equal(pinRevRes.status, 401)
    assert.equal((await actionsFor(demoA, 'ndr-19b-pin-rev')).length, 0)

    // Revocation during baseline GET before dispatch blocks dispatch without sending POST.
    const baseRevAwb = 'AWB-19B-BASE-REV'
    const baseRevRef = await seedDemoChat(demoA, 'ndr-19b-base-rev', baseRevAwb, 'COD_NOT_READY', '+919822200032')
    const baseRevCookie = await issueCustomerCookie(primary.app, baseRevRef)
    const brProp = await postJson(primary.app, '/api/customer/messages', { text: 'Switch to prepaid' }, baseRevCookie)
    const brRev = /Confirm prepaid #(\d+)/.exec(JSON.stringify(await brProp.json()))![1]!
    shipmentOf(secretA, baseRevAwb).baselineHook = async () => {
      await customerAuth({ pool, config }).logout(baseRevCookie.split('=')[1])
    }
    const brConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm prepaid #${brRev}` }, baseRevCookie)
    assert.equal(brConf.status, 200)
    assert.equal(shipmentOf(secretA, baseRevAwb).prepaidPosts, 0)
    const brAct = (await actionsFor(demoA, 'ndr-19b-base-rev'))[0]
    assert(brAct)
    assert.equal(brAct.state, 'blocked')
    assert.equal(brAct.block_reason, 'authorization_required')

    // Address pre-dispatch logout (baseline GET) blocks dispatch with zero POSTs.
    const addrBaseRevAwb = 'AWB-19B-ADDR-BASE-REV'
    const addrBaseRevRef = await seedDemoChat(demoA, 'ndr-19b-addr-base-rev', addrBaseRevAwb, 'ADDRESS_ISSUE', '+919822200036')
    shipmentOf(secretA, addrBaseRevAwb).address = { line1: 'Old', city: 'Chennai', pincode: '600001' }
    const addrBaseRevCookie = await issueCustomerCookie(primary.app, addrBaseRevRef)
    const abProp = await postJson(primary.app, '/api/customer/messages', { text: '12 Main St, Park, Chennai, 600010' }, addrBaseRevCookie)
    assert.equal(abProp.status, 200)
    const abRev = /Confirm #(\d+)/.exec(JSON.stringify(await abProp.json()))![1]!
    shipmentOf(secretA, addrBaseRevAwb).baselineHook = async () => {
      await customerAuth({ pool, config }).logout(addrBaseRevCookie.split('=')[1])
    }
    const abConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm #${abRev}` }, addrBaseRevCookie)
    assert.equal(abConf.status, 200)
    assert.equal(shipmentOf(secretA, addrBaseRevAwb).addressPosts, 0)
    const abAct = (await actionsFor(demoA, 'ndr-19b-addr-base-rev'))[0]
    assert(abAct)
    assert.equal(abAct.state, 'blocked')
    assert.equal(abAct.block_reason, 'authorization_required')

    // Address post-dispatch logout (inside POST before HTTP 200) must still run read-back GET and settle succeeded.
    const addrPostRevAwb = 'AWB-19B-ADDR-POST-REV'
    const addrPostRevRef = await seedDemoChat(demoA, 'ndr-19b-addr-post-rev', addrPostRevAwb, 'ADDRESS_ISSUE', '+919822200037')
    const addrPostRevSt = shipmentOf(secretA, addrPostRevAwb)
    addrPostRevSt.address = { line1: 'Old', city: 'Chennai', pincode: '600001' }
    const addrPostRevCookie = await issueCustomerCookie(primary.app, addrPostRevRef)
    const apProp = await postJson(primary.app, '/api/customer/messages', { text: '12 Main St, Park, Chennai, 600010' }, addrPostRevCookie)
    assert.equal(apProp.status, 200)
    const apRev = /Confirm #(\d+)/.exec(JSON.stringify(await apProp.json()))![1]!
    let getsAtPost = 0
    addrPostRevSt.postHook = async () => {
      getsAtPost = addrPostRevSt.addressGets
      await customerAuth({ pool, config }).logout(addrPostRevCookie.split('=')[1])
    }
    const apConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm #${apRev}` }, addrPostRevCookie)
    assert.equal(apConf.status, 200)
    assert.equal(addrPostRevSt.addressPosts, 1)
    assert.equal(addrPostRevSt.addressGets, getsAtPost + 1)
    const apAct = (await actionsFor(demoA, 'ndr-19b-addr-post-rev'))[0]
    assert(apAct)
    assert.equal(apAct.state, 'succeeded')
    assert.equal(apAct.evidence_source, 'sync_corroborated')

    // 11. Missing, mismatched and rotated credentials fail closed.
    const rotApp = makeApp({ binding: { tenant: demoA, apiKey: rotatedKey } })
    const rotRef = await seedDemoChat(demoA, 'ndr-19b-rot', 'AWB-19B-ROT', 'CUSTOMER_NOT_REACHABLE', '+919822200033')
    const rotCookie = await issueCustomerCookie(rotApp.app, rotRef)
    await postJson(rotApp.app, '/api/customer/messages', { text: 'Tomorrow morning' }, rotCookie)
    const rotConf = await postJson(rotApp.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, rotCookie)
    assert.equal(rotConf.status, 200)
    assert.equal((await actionsFor(demoA, 'ndr-19b-rot')).length, 0)
    assert.equal(shipmentOf(rotatedKey, 'AWB-19B-ROT').reattemptPosts, 0)

    // 12. Expired proposal confirmation creates zero actions.
    const expRef = await seedDemoChat(demoA, 'ndr-19b-exp', 'AWB-19B-EXP', 'COD_NOT_READY', '+919822200034')
    const expCookie = await issueCustomerCookie(primary.app, expRef)
    const expLoaded = await conversations(pool, config).load(expRef)
    assert(expLoaded)
    assert((await conversations(pool, config).inbound(expRef, 'Switch to prepaid')).accepted)
    const expAfterIn = await conversations(pool, config).load(expRef)
    assert(expAfterIn)
    const expSaved = await saveProposal(primary.store, expRef, {
      version: expAfterIn.version,
      change: { kind: 'prepaid' },
      prompt: 'Switch this shipment from cash on delivery to prepaid? Reply with “Confirm prepaid #1”.',
      expiresAt: new Date(Date.now() + 250),
    })
    assert(expSaved?.presented)
    await delay(300)
    const expConf = await postJson(primary.app, '/api/customer/messages', { text: `Confirm prepaid #${expSaved.version}` }, expCookie)
    assert.equal(expConf.status, 200)
    assert.equal((await actionsFor(demoA, 'ndr-19b-exp')).length, 0)

    // 14. Concurrent duplicate customer message submission -> one succeeds, loser gets 409.
    const concRef = await seedDemoChat(demoA, 'ndr-19b-conc', 'AWB-19B-CONC', 'CUSTOMER_NOT_REACHABLE', '+919822200035')
    const concCookie = await issueCustomerCookie(primary.app, concRef)
    const concApp = makeApp()
    const [c1, c2] = await Promise.all([
      postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, concCookie),
      postJson(concApp.app, '/api/customer/messages', { text: 'Tomorrow morning' }, concCookie),
    ])
    const statuses = [c1.status, c2.status].sort()
    assert.deepEqual(statuses, [200, 409])

    // 15. Human takeover before confirmation + 19. STOP during human ownership + 16. takeover before dispatch.
    stage('demo_19b_takeover_and_stop')
    await resetQuotas()
    const humanRef = await seedDemoChat(demoA, 'ndr-19b-human', 'AWB-19B-HUMAN', 'CUSTOMER_NOT_REACHABLE', '+919822200040')
    const humanCookie = await issueCustomerCookie(primary.app, humanRef)
    await postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, humanCookie)
    const humanLoaded = await conversations(pool, config).load(humanRef)
    assert(humanLoaded)
    const opSession = (await pool.query<{ operator_id: string }>(`SELECT operator_id FROM browser_operators WHERE username='ops.parity'`)).rows[0]!
    assert(await conversations(pool, config).takeover(humanRef, humanLoaded.version, opSession.operator_id))
    const afterTakeover = await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, humanCookie)
    assert.equal(afterTakeover.status, 200)
    assert.deepEqual(await afterTakeover.json(), { messages: [] })
    assert.equal((await actionsFor(demoA, 'ndr-19b-human')).length, 0)
    // STOP during human ownership returns silent 204 and suppresses linked shipments.
    const linkedRef = await seedDemoChat(demoA, 'ndr-19b-linked', 'AWB-19B-LINKED', 'COD_NOT_READY', '+919822200040')
    const stopDuringHuman = await postJson(primary.app, '/api/customer/stop', { text: 'STOP' }, humanCookie)
    assert.equal(stopDuringHuman.status, 204)
    const linkedCookie = await issueCustomerCookie(primary.app, linkedRef).catch(() => null)
    assert.equal(linkedCookie, null)
    assert.equal(shipmentOf(secretA, 'AWB-19B-LINKED').prepaidPosts, 0)

    // Takeover while waiting on baseline GET cancels undispatched action (zero POST).
    const toDispAwb = 'AWB-19B-TO-DISP'
    const toDispRef = await seedDemoChat(demoA, 'ndr-19b-to-disp', toDispAwb, 'COD_NOT_READY', '+919822200041')
    const toDispCookie = await issueCustomerCookie(primary.app, toDispRef)
    const tdProp = await postJson(primary.app, '/api/customer/messages', { text: 'Switch to prepaid' }, toDispCookie)
    const tdRev = /Confirm prepaid #(\d+)/.exec(JSON.stringify(await tdProp.json()))![1]!
    shipmentOf(secretA, toDispAwb).baselineHook = async () => {
      const cur = await conversations(pool, config).load(toDispRef)
      assert(cur)
      await conversations(pool, config).takeover(toDispRef, cur.version, opSession.operator_id)
    }
    assert.equal((await postJson(primary.app, '/api/customer/messages', { text: `Confirm prepaid #${tdRev}` }, toDispCookie)).status, 200)
    assert.equal(shipmentOf(secretA, toDispAwb).prepaidPosts, 0)
    const tdAct = (await actionsFor(demoA, 'ndr-19b-to-disp'))[0]!
    assert.equal(tdAct.state, 'failed')
    assert.equal(tdAct.outcome_code, 'cancelled')

    // 17. STOP before confirmation and before dispatch (cancels undispatched action, never triggers RTO).
    const stopPreAwb = 'AWB-19B-STOP-PRE'
    const stopPreRef = await seedDemoChat(demoA, 'ndr-19b-stop-pre', stopPreAwb, 'CUSTOMER_REFUSED', '+919822200042')
    const stopPreCookie = await issueCustomerCookie(primary.app, stopPreRef)
    const spProp = await postJson(primary.app, '/api/customer/messages', { text: 'Return to sender' }, stopPreCookie)
    const spRev = /Confirm return #(\d+)/.exec(JSON.stringify(await spProp.json()))![1]!
    shipmentOf(secretA, stopPreAwb).baselineHook = async () => {
      assert.equal((await postJson(primary.app, '/api/customer/stop', { text: 'STOP' }, stopPreCookie)).status, 204)
    }
    assert.equal((await postJson(primary.app, '/api/customer/messages', { text: `Confirm return #${spRev}` }, stopPreCookie)).status, 200)
    assert.equal(shipmentOf(secretA, stopPreAwb).rtoPosts, 0)
    const spActions = await actionsFor(demoA, 'ndr-19b-stop-pre')
    assert.equal(spActions.find(a => a.kind === 'rto')?.outcome_code, 'cancelled')

    stage('customer_20c_browser_scheduling')
    const scheduled = makeApp()
    scheduled.store.businessClock = schedulingTime
    const ref = await seedDemoChat(demoA, 'ndr-20c', 'AWB-20C', 'CUSTOMER_NOT_REACHABLE')
    const cookie = await issueCustomerCookie(scheduled.app, ref)
    const ask = () => postJson(scheduled.app, '/api/customer/messages', naturalRequest, cookie, ref.id)
    const callsBeforeQuestion = providerCalls
    for (let i = 0; i < 2; i++) {
      const question = await ask()
      assert.equal(question.status, 200)
      assert.deepEqual(await question.json(), eveningPrompt)
    }
    scheduled.store.businessClock = () => new Date('2026-12-26T21:22:00+05:30')
    const sunday = await ask()
    assert.equal(sunday.status, 200)
    assert.match((await sunday.json()).messages[0].text, /excluding Sundays/)
    assert.equal((await (await getJson(scheduled.app, '/api/customer/messages', cookie, ref.id)).json()).state, 'open')
    assert.equal((await actionsFor(demoA, 'ndr-20c')).length, 0)
    assert.equal(providerCalls, callsBeforeQuestion)

    // 20. Disabled DEMO_TMS_ENABLED with DEMO_CHAT_ENABLED=true: deterministic replies/proposals, zero actions, zero TMS calls.
    stage('demo_19b_capability_disabled')
    const disabledApp = makeApp({ binding: null, withClients: false })
    disabledApp.store.businessClock = schedulingTime
    const offline = await postJson(disabledApp.app, '/api/customer/messages', naturalRequest, cookie, ref.id)
    assert.deepEqual(await offline.json(), eveningPrompt)
    const unavailable = await postJson(disabledApp.app, '/api/customer/messages',
      { text: 'confirm 2026-12-26 evening' }, cookie, ref.id)
    assert.equal(unavailable.status, 200)
    assert.match((await unavailable.json()).messages[0].text, /currently unavailable.*No delivery appointment/)
    assert.equal((await actionsFor(demoA, 'ndr-20c')).length, 0)
    assert.equal(providerCalls, callsBeforeQuestion)
    const disReRef = await seedDemoChat(demoA, 'ndr-19b-dis-re', 'AWB-19B-DIS-RE', 'CUSTOMER_NOT_REACHABLE', '+919822200050')
    const disReCookie = await issueCustomerCookie(disabledApp.app, disReRef)
    assert.equal((await postJson(disabledApp.app, '/api/customer/messages', { text: 'Tomorrow morning' }, disReCookie)).status, 200)
    const disConf = await postJson(disabledApp.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, disReCookie)
    assert.equal(disConf.status, 200)
    assert(JSON.stringify(await disConf.json()).includes('unavailable'))
    assert.equal((await actionsFor(demoA, 'ndr-19b-dis-re')).length, 0)
    const disAddrRef = await seedDemoChat(demoA, 'ndr-19b-dis-addr', 'AWB-19B-DIS-ADDR', 'ADDRESS_ISSUE', '+919822200051')
    const disAddrCookie = await issueCustomerCookie(disabledApp.app, disAddrRef)
    const disAddrRes = await postJson(disabledApp.app, '/api/customer/messages', { text: '12 Main Rd, Park, Chennai, 600010' }, disAddrCookie)
    assert.equal(disAddrRes.status, 200)
    assert(JSON.stringify(await disAddrRes.json()).includes('unavailable'))
    assert.equal((await actionsFor(demoA, 'ndr-19b-dis-addr')).length, 0)
    assert.equal(shipmentOf(secretA, 'AWB-19B-DIS-ADDR').addressPosts, 0)

    // 21. Timeout, ambiguous response and recovery + 22. restart-safe expired processing + 23. no duplicate writes.
    stage('demo_19b_recovery_and_restart')
    await resetQuotas()
    const ambAddrAwb = 'AWB-19B-AMB-ADDR'
    shipmentOf(secretA, ambAddrAwb).address = { line1: 'Old', city: 'Chennai', pincode: '600001' }
    shipmentOf(secretA, ambAddrAwb).mode = 'ambiguous_200'
    const ambAddrRef = await seedDemoChat(demoA, 'ndr-19b-amb-addr', ambAddrAwb, 'ADDRESS_ISSUE', '+919822200060')
    const ambAddrCookie = await issueCustomerCookie(primary.app, ambAddrRef)
    const aaProp = await postJson(primary.app, '/api/customer/messages', { text: '12 Main St, Park, Chennai, 600010' }, ambAddrCookie)
    const aaRev = /Confirm #(\d+)/.exec(JSON.stringify(await aaProp.json()))![1]!
    const aaDone = await postJson(primary.app, '/api/customer/messages', { text: `Confirm #${aaRev}` }, ambAddrCookie)
    assert.equal(aaDone.status, 200)
    assert(JSON.stringify(await aaDone.json()).includes('unverified'))
    assert.equal(shipmentOf(secretA, ambAddrAwb).addressPosts, 1)
    assert.equal((await actionsFor(demoA, 'ndr-19b-amb-addr'))[0]!.state, 'uncertain')

    // Reattempt timeout after acceptance settles safely via immediate read-back or stays uncertain with zero blind replay.
    const toReAwb = 'AWB-19B-TO-RE'
    shipmentOf(secretA, toReAwb).mode = 'timeout_after_accept'
    const toReRef = await seedDemoChat(demoA, 'ndr-19b-to-re', toReAwb, 'CUSTOMER_NOT_REACHABLE', '+919822200061')
    const toReCookie = await issueCustomerCookie(primary.app, toReRef)
    await postJson(primary.app, '/api/customer/messages', { text: 'Tomorrow morning' }, toReCookie)
    const toReRes = await postJson(primary.app, '/api/customer/messages', { text: `confirm ${tomorrow} morning` }, toReCookie)
    assert.equal(toReRes.status, 200)
    assert.equal(shipmentOf(secretA, toReAwb).reattemptPosts, 1)
    const toReAction = (await actionsFor(demoA, 'ndr-19b-to-re'))[0]
    assert(toReAction)
    assert.equal(toReAction.state, 'succeeded')
    assert.equal(toReAction.attempt_count, 1)

    // Restart-safe recovery of expired marked processing rows for reattempt, address and delivery_wire.
    const rstRef = await seedDemoChat(demoA, 'ndr-19b-rst', 'AWB-19B-RST', 'COD_NOT_READY', '+919822200062')
    assert((await conversations(pool, config).inbound(rstRef, 'Switch to prepaid')).accepted)
    const rstAfterIn = await conversations(pool, config).load(rstRef)
    assert(rstAfterIn)
    const rstSaved = await saveProposal(primary.store, rstRef, {
      version: rstAfterIn.version,
      change: { kind: 'prepaid' },
      prompt: 'Switch this shipment from cash on delivery to prepaid? Reply with “Confirm prepaid #1”.',
      expiresAt: new Date(Date.now() + 15 * 60_000),
    })
    assert(rstSaved?.presented)
    const rstPres = await conversations(pool, config).load(rstRef)
    assert(rstPres)
    const rstAction = await confirmProposal(primary.store, rstRef, {
      version: rstPres.version,
      proposal: rstSaved.version,
      decision: 'confirm',
      deliveryAction: 'prepaid',
    })
    assert(rstAction)
    const rstLease = randomUUID()
    await pool.query(
      `UPDATE actions SET state='processing',lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds' WHERE action_id=$1`,
      [rstAction, rstLease],
    )
    await pool.query(
      `UPDATE actions SET dispatch_started_at=clock_timestamp(),attempt_count=1 WHERE action_id=$1`,
      [rstAction],
    )
    await pool.query(
      `UPDATE actions SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE action_id=$1`,
      [rstAction],
    )
    assert.equal(await recoverDeliveryAction(primary.store, rstRef, 'prepaid', rstAction), true)
    assert.equal((await actionsFor(demoA, 'ndr-19b-rst'))[0]!.state, 'uncertain')
    // Helpers also accept demo scope cleanly.
    assert.equal(await recoverReattempt(primary.store, rstRef, rstAction), false)
    assert.equal(await recoverAddress(primary.store, rstRef, rstAction), false)

    // 24. Direct SQL trigger rejection of unauthorized demo mutations (db/013.sql).
    stage('demo_19b_sql_guards')
    const seedSqlCase = async (tenant: string, ndrId: string, awb: string, reason: string, opts: {
      revoked?: boolean; owner?: 'bot' | 'human'; suppressed?: boolean
    } = {}) => {
      const custRef = config.digest('customer', tenant, 'delivery-chat', '+919822200099-' + ndrId)
      await pool.query(
        `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,brand,status,attempted_at,preferred_language,customer_ref)
         VALUES ($1,$2,$3,$4,'synthetic','open',clock_timestamp(),'en',$5)`,
        [tenant, ndrId, awb, reason, custRef],
      )
      const cId = randomUUID()
      await pool.query(
        `INSERT INTO conversations(conversation_id,tenant_id,ndr_id,scope,state,owner,revoked_at)
         VALUES ($1,$2,$3,'demo','open',$4,CASE WHEN $5 THEN clock_timestamp() ELSE NULL END)`,
        [cId, tenant, ndrId, opts.owner ?? 'bot', opts.revoked ?? false],
      )
      if (opts.suppressed) {
        await pool.query(
          `INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ndr_id,target_ref)
           VALUES (gen_random_uuid(),$1,'delivery-chat','ndr',$2,$3)`,
          [tenant, ndrId, config.digest('ndr', tenant, 'delivery-chat', ndrId)],
        )
      }
      return { cId, custRef }
    }
    const seedConsumedProposal = async (
      db: Pick<Pool, 'query'>,
      tenant: string,
      cId: string,
      kind: 'prepaid' | 'address_update' | 'reattempt',
      payload: string,
    ) => {
      await db.query(
        `INSERT INTO proposals(tenant_id,conversation_id,version,kind,status,payload_ciphertext,presented_message_seq,expires_at)
         VALUES ($1,$2,1,$3,'presented',$4,1,clock_timestamp()+interval '15 minutes')`,
        [tenant, cId, kind, config.seal('proposal', [tenant, cId, '1', kind], payload)],
      )
      await db.query(
        `INSERT INTO messages(tenant_id,conversation_id,sequence_no,actor,content_ciphertext,proposal_version)
         VALUES ($1,$2,1,'assistant',$3,1)`,
        [tenant, cId, config.seal('message', [tenant, cId, '1', 'assistant'], 'Synthetic prompt')],
      )
      await db.query(
        `UPDATE proposals SET status='consumed',consumed_at=clock_timestamp() WHERE tenant_id=$1 AND conversation_id=$2 AND version=1`,
        [tenant, cId],
      )
    }
    const tryInsertDelivery = async (tenant: string, ndrId: string, cId: string, kind: 'prepaid' | 'address_update' | 'reattempt') => {
      const payload = kind === 'prepaid'
        ? JSON.stringify({ kind: 'prepaid', awb: 'AWB-SQL' })
        : kind === 'address_update'
          ? JSON.stringify({ kind: 'address_update', awb: 'AWB-SQL', body: { line1: 'A', landmark: 'B', city: 'C', pincode: '600010' }, identity: 'id' })
          : JSON.stringify({ kind: 'reattempt', awb: 'AWB-SQL', body: { date: tomorrow, slot: 'morning' } })
      const aId = randomUUID()
      const client = await second.connect()
      try {
        await client.query('BEGIN')
        await seedConsumedProposal(client, tenant, cId, kind, payload)
        await client.query(
          `UPDATE conversations SET current_proposal_version=1,state='awaiting_confirmation',next_message_seq=2 WHERE conversation_id=$1`, [cId],
        )
        const v = (await client.query<{ version: string }>('SELECT version FROM conversations WHERE conversation_id=$1', [cId])).rows[0]!.version
        await client.query(
          `INSERT INTO actions(action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,idempotency_key,payload_ciphertext,expected_version,payload_version,address_wire,delivery_wire)
           VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8::bigint+1,$9,$10,$11)`,
          [aId, tenant, ndrId, cId, kind, randomUUID(), config.seal('action', [tenant, aId, kind], payload), v,
            kind === 'reattempt' ? 1 : 0, kind === 'address_update', kind === 'prepaid'],
        )
        await client.query('COMMIT')
      } finally {
        await client.query('ROLLBACK').catch(() => {})
        client.release()
      }
    }
    const unbound = await seedSqlCase(demoUnbound, 'sql-unbound', 'AWB-SQL', 'CUSTOMER_NOT_REACHABLE')
    await assert.rejects(tryInsertDelivery(demoUnbound, 'sql-unbound', unbound.cId, 'reattempt'), /Authorized re-attempt required/)
    const dis = await seedSqlCase(demoDisabled, 'sql-disabled', 'AWB-SQL', 'COD_NOT_READY')
    await assert.rejects(tryInsertDelivery(demoDisabled, 'sql-disabled', dis.cId, 'prepaid'), /Unauthorized delivery action/)
    const rev = await seedSqlCase(demoA, 'sql-revoked', 'AWB-SQL', 'ADDRESS_ISSUE', { revoked: true })
    await assert.rejects(tryInsertDelivery(demoA, 'sql-revoked', rev.cId, 'address_update'), /Unauthorized address/)
    const sup = await seedSqlCase(demoA, 'sql-suppressed', 'AWB-SQL', 'COD_NOT_READY', { suppressed: true })
    await assert.rejects(tryInsertDelivery(demoA, 'sql-suppressed', sup.cId, 'prepaid'), /Unauthorized delivery action/)
    const hum = await seedSqlCase(demoA, 'sql-human', 'AWB-SQL', 'CUSTOMER_NOT_REACHABLE', { owner: 'human' })
    await assert.rejects(tryInsertDelivery(demoA, 'sql-human', hum.cId, 'reattempt'), /Unconfirmed proposal/)
    const wrongReason = await seedSqlCase(demoA, 'sql-wrong-reason', 'AWB-SQL', 'CUSTOMER_NOT_REACHABLE')
    await assert.rejects(tryInsertDelivery(demoA, 'sql-wrong-reason', wrongReason.cId, 'prepaid'), /Unauthorized delivery action/)

    // 26. Cross-scope fairness in listReattemptRecovery (6 older demo uncertain rows + 1 newer evaluator row).
    stage('demo_19b_reattempt_recovery_fairness')
    const makeUncertainReattempt = async (tenant: string, scope: 'demo' | 'evaluator', ndrId: string, awb: string) => {
      await pool.query(
        `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,brand,status,attempted_at,preferred_language)
         VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE','synthetic','open',clock_timestamp(),'en')`,
        [tenant, ndrId, awb],
      )
      const cId = randomUUID()
      const evalCred = scope === 'evaluator' ? {
        ct: config.seal('credential', [tenant, cId], evalKey),
        digest: config.digest('lookup', 'eval-rec-' + ndrId),
      } : null
      await pool.query(
        `INSERT INTO conversations(conversation_id,tenant_id,ndr_id,scope,state,owner,credential_ciphertext,credential_expires_at,session_expires_at,token_digest)
         VALUES ($1,$2,$3,$4,'open','bot',$5,
           CASE WHEN $4='evaluator' THEN clock_timestamp()+interval '1 hour' END,
           CASE WHEN $4='evaluator' THEN clock_timestamp()+interval '1 hour' END,$6)`,
        [cId, tenant, ndrId, scope, evalCred?.ct ?? null, evalCred?.digest ?? null],
      )
      const payload = JSON.stringify({ date: tomorrow, slot: 'morning' })
      const c = await pool.connect()
      try {
        await transaction(c, async () => {
          await seedConsumedProposal(c, tenant, cId, 'reattempt', payload)
          await c.query(`UPDATE conversations SET current_proposal_version=1,state='awaiting_confirmation',next_message_seq=2 WHERE conversation_id=$1`, [cId])
        })
      } finally {
        c.release()
      }
      const v = (await pool.query<{ version: string }>('SELECT version FROM conversations WHERE conversation_id=$1', [cId])).rows[0]!.version
      const aId = randomUUID()
      await pool.query(
        `INSERT INTO actions(action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,idempotency_key,payload_ciphertext,expected_version,payload_version)
         VALUES ($1,$2,$3,$4,1,'reattempt',$5,$6,$7::bigint+1,1)`,
        [aId, tenant, ndrId, cId, randomUUID(), config.seal('action', [tenant, aId, 'reattempt'], JSON.stringify({ awb, body: { date: tomorrow, slot: 'morning' } })), v],
      )
      await pool.query(`UPDATE conversations SET state='action_pending',action_version=version+1,version=version+1 WHERE conversation_id=$1`, [cId])
      await pool.query(`UPDATE actions SET state='processing',lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '30 seconds' WHERE action_id=$1`, [aId])
      await pool.query(`UPDATE actions SET dispatch_started_at=clock_timestamp(),attempt_count=1 WHERE action_id=$1`, [aId])
      await pool.query(`UPDATE actions SET state='uncertain',outcome_code='unconfirmed',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1`, [aId])
      return aId
    }
    for (let i = 0; i < 6; i++) {
      await makeUncertainReattempt(demoA, 'demo', 'rec-demo-' + i, 'AWB-REC-D' + i)
      await delay(3)
    }
    const evalRecAction = await makeUncertainReattempt(evalConv.tenant_id, 'evaluator', 'rec-eval-0', 'AWB-REC-E0')
    const fairRecovery = await listReattemptRecovery({ pool, config, demoCredential: bindingA }, { evaluator: true, demo: true })
    assert(fairRecovery.some(r => r.action === evalRecAction && r.scope === 'evaluator'))
    assert.equal(fairRecovery.filter(r => r.scope === 'demo').length, 5)

    // Final sentinel check across all captured logs.
    const logs = JSON.stringify({ warnLogs, errorLogs })
    for (const sentinel of [secretA, secretB, rotatedKey, evalKey, paymentUrlSentinel, streetSentinel, operatorPassword]) {
      assert(!logs.includes(sentinel), 'secret leaked in logs')
    }
    assert.equal(unexpectedGlobalFetch, 0)
  } finally {
    globalThis.fetch = origFetch
    console.warn = origWarn
    console.error = origError
  }
}
