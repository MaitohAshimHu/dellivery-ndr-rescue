import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool, type PoolConfig } from 'pg'
import { migrate } from '../scripts/db-init.ts'
import { createApp } from '../server/app.ts'
import { transaction } from '../server/db.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { confirmProposal, saveProposal } from '../server/persistence/proposals.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { lockTenant, locked, type Ref, type Store } from '../server/persistence/records.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { deliveryWindow } from '../server/window.ts'

const origin = 'https://ops.example.invalid'
const opCookie = '__Host-ndr_operator'
const customerCookie = '__Host-ndr_customer'
const passA = 'synthetic-ops-password-alpha-001'
const passB = 'synthetic-ops-password-bravo-002'
const passC = 'synthetic-ops-password-charlie-3'
type Http = ReturnType<typeof createApp>

function appFor(store: Store) {
  return createApp(undefined, { enabled: false }, { origin, secure: true, store })
}

function get(app: Http, path: string, cookie?: string) {
  return app.request(path, { headers: cookie ? { Cookie: cookie } : {} })
}

function post(app: Http, path: string, body: unknown, cookie?: string) {
  return app.request(path, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function signIn(app: Http, username: string, password: string) {
  const res = await post(app, '/api/ops/auth/login', { username, password })
  assert.equal(res.status, 200)
  const body = await res.json() as { operator_id: string; tenant_id: string }
  const setCookie = res.headers.get('Set-Cookie')
  assert(setCookie)
  return { cookie: setCookie.split(';')[0]!, ...body }
}

async function seedTenant(store: Store, tenant: string) {
  const credentialFingerprint = store.config.digest('tenant', `ops-synthetic-${tenant}`)
  await store.pool.query(
    `INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)`,
    [tenant, credentialFingerprint],
  )
  return { tenant, credentialFingerprint }
}

async function seedChat(
  store: Store,
  binding: Awaited<ReturnType<typeof seedTenant>>,
  {
    ndr,
    awb,
    brand = 'Kora Apparel',
    reasonCode = 'CUSTOMER_NOT_REACHABLE',
    language = 'en',
    phone = '+919876543210',
  }: {
    ndr: string
    awb: string
    brand?: string
    reasonCode?: string
    language?: string | null
    phone?: string
  },
): Promise<Ref> {
  const customerRef = store.config.customer(binding.tenant, phone)
  await store.pool.query(
    `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
     VALUES ($1,$2,$3,$4,clock_timestamp()-interval '15 minutes',$5,'open',$6,$7)`,
    [binding.tenant, ndr, awb, reasonCode, brand, language, customerRef],
  )
  assert.equal(await openDemoConversation(store, binding, ndr), 'created')
  const { rows: [row] } = await store.pool.query<{ id: string }>(
    'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
    [binding.tenant, ndr],
  )
  assert(row)
  return { tenant: binding.tenant, scope: 'demo', id: row.id }
}

async function waitForTenantLockQueue(pool: Pool, ref: Ref, requests: (() => Response | Promise<Response>)[], whileWaiting?: () => Promise<void>) {
  const client = await pool.connect()
  let pending: Promise<Response[]> | undefined
  try {
    await transaction(client, async () => {
      await lockTenant(client, ref)
      pending = Promise.all(requests.map(fn => fn()))
      void pending.catch(() => {})
      const deadline = performance.now() + 3000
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
      throw Error('Expected operations requests contending on tenant lock')
    })
    assert(pending)
    return await pending
  } finally {
    client.release()
    await pending?.catch(() => {})
  }
}

export async function opsChecks(pool: Pool, second: Pool, stage: (name: string) => void, basePoolOptions?: PoolConfig) {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const store: Store = { pool, config }
  const secondStore: Store = { pool: second, config }
  const app = appFor(store)
  const restarted = appFor(secondStore)
  const chat = conversations(pool, config)
  const customers = customerAuth(store)

  const realFetch = globalThis.fetch
  const realError = console.error
  const realWarn = console.warn
  const logs: unknown[][] = []
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls++
    throw Error('Unexpected TMS/external call during ops console checks')
  }
  console.error = (...args) => { logs.push(args) }
  console.warn = (...args) => { logs.push(args) }

  try {
    stage('ops_tenant_and_auth_isolation')
    // Clear login rate-limit buckets saturated by preceding browserAuthChecks in the shared test schema.
    await pool.query('DELETE FROM browser_login_limits')
    const tenantA = await seedTenant(store, 'ops-demo-a')
    const tenantB = await seedTenant(store, 'ops-demo-b')
    await provisionOperator(pool, tenantA.tenant, 'ops.alpha', passA)
    await provisionOperator(pool, tenantA.tenant, 'ops.bravo', passB)
    await provisionOperator(pool, tenantB.tenant, 'ops.charlie', passC)

    const alpha = await signIn(app, 'ops.alpha', passA)
    const bravo = await signIn(restarted, 'ops.bravo', passB)
    const charlie = await signIn(app, 'ops.charlie', passC)

    // Same AWB collision across two demo tenants + evaluator conversation exclusion.
    const refA = await seedChat(store, tenantA, {
      ndr: 'shared-1', awb: 'AWB-COLLISION', brand: 'Kora Apparel', reasonCode: 'ADDRESS_ISSUE', language: 'hi',
      phone: '+919800000001',
    })
    const refB = await seedChat(store, tenantB, {
      ndr: 'shared-1', awb: 'AWB-COLLISION', brand: 'Meridian Home', reasonCode: 'CUSTOMER_NOT_REACHABLE', language: 'ta',
      phone: '+919800000002',
    })
    const evalStart = await chat.start({
      lookupNdr: async ({ awb }) => ({
        kind: 'found',
        customerRef: config.digest('customer', 'eval-only'),
        ndr: {
          awb, ndrId: 'eval-hidden-ndr', reasonCode: 'CUSTOMER_NOT_REACHABLE', brand: 'HiddenBrand',
          status: 'open', attemptedAt: '2026-12-25T00:00:00Z', preferredLanguage: 'en',
        },
      }),
    }, { scope: 'evaluator', apiKey: 'SYNTHETIC-EVAL-OPS-KEY', awb: 'AWB-COLLISION' })
    assert(evalStart)

    // Unauthenticated, customer cookie, disabled operator, disabled tenant, expired session.
    assert.equal((await get(app, '/api/ops/conversations')).status, 401)
    const custGrant = await customers.issueGrant(refA)
    assert(custGrant)
    const custExchange = await post(app, '/api/customer/auth/exchange', { grant: custGrant })
    assert.equal(custExchange.status, 200)
    const custCookie = custExchange.headers.get('Set-Cookie')!.split(';')[0]!
    const custToken = custCookie.slice(custCookie.indexOf('=') + 1)
    assert.equal((await get(app, '/api/ops/conversations', `${opCookie}=${custToken}`)).status, 401)
    assert.equal((await get(app, '/api/ops/conversations', custCookie)).status, 401)

    // Disabled operator & disabled tenant & expired session checks.
    const tempOp = await signIn(app, 'ops.charlie', passC)
    await pool.query('UPDATE browser_operators SET disabled_at=clock_timestamp() WHERE operator_id=$1', [tempOp.operator_id])
    assert.equal((await get(app, '/api/ops/conversations', tempOp.cookie)).status, 401)
    await pool.query('UPDATE browser_operators SET disabled_at=NULL WHERE operator_id=$1', [tempOp.operator_id])
    await pool.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1', [tenantB.tenant])
    assert.equal((await get(app, '/api/ops/conversations', tempOp.cookie)).status, 401)
    await pool.query('UPDATE tenants SET disabled_at=NULL WHERE tenant_id=$1', [tenantB.tenant])
    const expToken = tempOp.cookie.slice(tempOp.cookie.indexOf('=') + 1)
    await pool.query(`UPDATE browser_operator_sessions SET expires_at=clock_timestamp()-interval '1 second'
      WHERE token_digest=$1`, [config.digest('browser-operator', expToken)])
    assert.equal((await get(app, '/api/ops/conversations', tempOp.cookie)).status, 401)

    // Cross-tenant detail, messages, timeline, takeover, reply and evaluator exclusion all return 404.
    const freshCharlie = await signIn(app, 'ops.charlie', passC)
    for (const target of [refB.id, evalStart.id, randomUUID()]) {
      assert.equal((await get(app, `/api/ops/conversations/${target}`, alpha.cookie)).status, 404)
      assert.equal((await get(app, `/api/ops/conversations/${target}/messages`, alpha.cookie)).status, 404)
      assert.equal((await get(app, `/api/ops/conversations/${target}/timeline`, alpha.cookie)).status, 404)
      assert.equal((await post(app, `/api/ops/conversations/${target}/takeover`, { expected_version: '2' }, alpha.cookie)).status, 404)
      assert.equal((await post(app, `/api/ops/conversations/${target}/messages`, {
        expected_version: '2', mode: 'text', text: 'Checking details now.',
      }, alpha.cookie)).status, 404)
    }

    // Same AWB list isolation + evaluator exclusion.
    const listA = await (await get(app, '/api/ops/conversations?awb=AWB-COLLISION', alpha.cookie)).json() as {
      conversations: { conversation_id: string; brand: string }[]
    }
    assert.deepEqual(listA.conversations.map(c => c.conversation_id), [refA.id])
    const listB = await (await get(app, '/api/ops/conversations?awb=AWB-COLLISION', freshCharlie.cookie)).json() as {
      conversations: { conversation_id: string; brand: string }[]
    }
    assert.deepEqual(listB.conversations.map(c => c.conversation_id), [refB.id])

    stage('ops_filters_pagination_and_secret_scrub')
    const filterMissing = await seedChat(store, tenantA, {
      ndr: 'lang-missing', awb: 'AWB-NO-LANG', brand: 'Nila Essentials', reasonCode: 'COD_NOT_READY', language: null,
      phone: '+919800000010',
    })
    const tiedIds: string[] = []
    for (let i = 0; i < 6; i++) {
      const ref = await seedChat(store, tenantA, {
        ndr: `page-${i}`, awb: `AWB-PAGE-${i}`, brand: 'Nila Essentials', reasonCode: 'FUTURE_DELIVERY_REQUESTED',
        language: 'hinglish', phone: `+91980000010${i}`,
      })
      tiedIds.push(ref.id)
    }
    // Force identical updated_at to verify deterministic conversation_id tie-breaker pagination.
    await pool.query(
      `UPDATE conversations SET updated_at='2026-12-25T10:00:00.123456Z' WHERE tenant_id=$1 AND conversation_id=ANY($2::uuid[])`,
      [tenantA.tenant, tiedIds],
    )
    const p1Res = await get(app, '/api/ops/conversations?brand=Nila%20Essentials&reason=FUTURE_DELIVERY_REQUESTED&language=hinglish&limit=4', alpha.cookie)
    assert.equal(p1Res.status, 200)
    const p1 = await p1Res.json() as { conversations: { conversation_id: string }[]; has_more: boolean; next_cursor: string | null }
    assert.equal(p1.conversations.length, 4)
    assert.equal(p1.has_more, true)
    assert(p1.next_cursor)
    const p2Res = await get(app, `/api/ops/conversations?brand=Nila%20Essentials&reason=FUTURE_DELIVERY_REQUESTED&language=hinglish&limit=4&cursor=${encodeURIComponent(p1.next_cursor)}`, alpha.cookie)
    const p2 = await p2Res.json() as { conversations: { conversation_id: string }[]; has_more: boolean; next_cursor: string | null }
    assert.equal(p2.conversations.length, 2)
    assert.equal(p2.has_more, false)
    const combined = [...p1.conversations, ...p2.conversations].map(c => c.conversation_id)
    assert.deepEqual(combined, [...tiedIds].sort().reverse())

    const missingLang = await (await get(app, '/api/ops/conversations?language=missing', alpha.cookie)).json() as {
      conversations: { conversation_id: string }[]
    }
    assert.deepEqual(missingLang.conversations.map(c => c.conversation_id), [filterMissing.id])

    // Secret / PII sentinel check on list + address proposal summary + timeline.
    const rawLineSentinel = 'HOUSE-99-PRIVATE-STREET-SENTINEL'
    const rowA = await chat.load(refA)
    assert(rowA)
    await chat.inbound(refA, 'My private address message', 'hi')
    await saveProposal(store, refA, {
      version: (await chat.load(refA))!.version,
      change: { kind: 'address_update', line: rawLineSentinel, landmark: 'LANDMARK-SENTINEL', city: 'CITY-SENTINEL', pin: '411001' },
      pinCheck: { pin: '411001', result: 'serviceable' },
      prompt: 'Address preview',
    })
    const listRaw = await (await get(app, '/api/ops/conversations', alpha.cookie)).text()
    const detailRaw = await (await get(app, `/api/ops/conversations/${refA.id}`, alpha.cookie)).text()
    const timelineRaw = await (await get(app, `/api/ops/conversations/${refA.id}/timeline`, alpha.cookie)).text()
    for (const secret of [rawLineSentinel, 'LANDMARK-SENTINEL', 'CITY-SENTINEL', '9800000001', 'idempotency_key', 'customer_ref', 'password_hash', 'password_salt', 'token_digest', 'content_ciphertext', 'payload_ciphertext']) {
      assert(!listRaw.includes(secret), `list leaked ${secret}`)
      assert(!detailRaw.includes(secret), `detail leaked ${secret}`)
      assert(!timelineRaw.includes(secret), `timeline leaked ${secret}`)
    }
    const detailJson = JSON.parse(detailRaw) as { conversation: { proposal: { has_line: boolean; pin: string } } }
    assert.equal(detailJson.conversation.proposal.has_line, true)
    assert.equal(detailJson.conversation.proposal.pin, '411001')

    // Message history ordering, actor labels, cursor pagination and purged messages.
    stage('ops_messages_and_timeline_cursors')
    const msgPage1 = await (await get(app, `/api/ops/conversations/${refA.id}/messages?limit=2`, alpha.cookie)).json() as {
      messages: { sequence: string; actor: string; actor_label: string; text: string | null; purged: boolean }[]
      has_older: boolean
      oldest_seq: string | null
    }
    assert.equal(msgPage1.messages.length, 2)
    assert.equal(msgPage1.has_older, true)
    assert(msgPage1.oldest_seq)
    const older = await (await get(app, `/api/ops/conversations/${refA.id}/messages?before_seq=${msgPage1.oldest_seq}&limit=5`, alpha.cookie)).json() as {
      messages: { sequence: string; actor: string; actor_label: string }[]
    }
    assert(older.messages.length >= 1)
    assert.equal(older.messages[0]!.actor, 'assistant')
    assert.equal(older.messages[0]!.actor_label, 'Automated assistant')

    // Purged message handling without attempting decryption.
    const purgeRef = await seedChat(store, tenantA, {
      ndr: 'purged-1', awb: 'AWB-PURGED', phone: '+919800000201',
    })
    await pool.query(
      `UPDATE messages SET purge_after=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND conversation_id=$2`,
      [tenantA.tenant, purgeRef.id],
    )
    const purgedMsgs = await (await get(app, `/api/ops/conversations/${purgeRef.id}/messages`, alpha.cookie)).json() as {
      messages: { text: string | null; purged: boolean }[]
    }
    assert.deepEqual(purgedMsgs.messages.map(m => ({ text: m.text, purged: m.purged })), [{ text: null, purged: true }])

    // E1: Numeric bigint ordering across digit boundaries (9 -> 10 for messages, <100 -> >=100 for timeline).
    stage('ops_numeric_ordering_and_cursors')
    const numRef = await seedChat(store, tenantA, {
      ndr: 'numeric-order-1', awb: 'AWB-NUM-ORDER', phone: '+919800000211',
    })
    for (let i = 2; i <= 12; i++) {
      assert.equal((await chat.inbound(numRef, `Message number ${i}`, 'en')).accepted, true)
    }
    const latest5Res = await get(app, `/api/ops/conversations/${numRef.id}/messages?limit=5`, alpha.cookie)
    assert.equal(latest5Res.status, 200)
    const latest5 = await latest5Res.json() as {
      messages: { sequence: string }[]
      oldest_seq: string | null
      newest_seq: string | null
      has_older: boolean
      has_more: boolean
    }
    assert.deepEqual(latest5.messages.map(m => m.sequence), ['8', '9', '10', '11', '12'])
    assert.equal(latest5.oldest_seq, '8')
    assert.equal(latest5.newest_seq, '12')
    assert.equal(latest5.has_older, true)
    assert.equal(latest5.has_more, false)

    const after5 = await (await get(app, `/api/ops/conversations/${numRef.id}/messages?after_seq=5&limit=5`, alpha.cookie)).json() as {
      messages: { sequence: string }[]
      oldest_seq: string | null
      newest_seq: string | null
      has_older: boolean
      has_more: boolean
    }
    assert.deepEqual(after5.messages.map(m => m.sequence), ['6', '7', '8', '9', '10'])
    assert.equal(after5.oldest_seq, '6')
    assert.equal(after5.newest_seq, '10')
    assert.equal(after5.has_older, false)
    assert.equal(after5.has_more, true)

    const before11 = await (await get(app, `/api/ops/conversations/${numRef.id}/messages?before_seq=11&limit=5`, alpha.cookie)).json() as {
      messages: { sequence: string }[]
      oldest_seq: string | null
      newest_seq: string | null
      has_older: boolean
      has_more: boolean
    }
    assert.deepEqual(before11.messages.map(m => m.sequence), ['6', '7', '8', '9', '10'])
    assert.equal(before11.oldest_seq, '6')
    assert.equal(before11.newest_seq, '10')
    assert.equal(before11.has_older, true)
    assert.equal(before11.has_more, false)

    // Incremental message poll at newest_seq returns empty without duplicating or refetching.
    const msgPollEmpty = await (await get(app, `/api/ops/conversations/${numRef.id}/messages?after_seq=12&limit=5`, alpha.cookie)).json() as {
      messages: { sequence: string }[]
      newest_seq: string | null
      has_more: boolean
    }
    assert.deepEqual(msgPollEmpty.messages, [])
    assert.equal(msgPollEmpty.newest_seq, null)
    assert.equal(msgPollEmpty.has_more, false)

    // Deterministic timeline fixture straddling event_id <100 and >=100 in a fresh isolated schema,
    // independent of how many timeline_events earlier suites inserted in the shared schema.
    const tlSchema = 'ops_tl_' + randomUUID().replaceAll('-', '')
    assert(basePoolOptions, 'basePoolOptions required for isolated timeline ordering check')
    const tlPool = new Pool({ ...basePoolOptions, options: `-c search_path=${tlSchema}`, max: 2 })
    try {
      await pool.query(`CREATE SCHEMA ${tlSchema}`)
      await migrate(tlPool)
      const tlStore: Store = { pool: tlPool, config }
      const tlApp = appFor(tlStore)
      const tlTenant = await seedTenant(tlStore, 'ops-tl-demo')
      await provisionOperator(tlPool, tlTenant.tenant, 'ops.tl', passA)
      const tlOp = await signIn(tlApp, 'ops.tl', passA)
      const tlRef = await seedChat(tlStore, tlTenant, {
        ndr: 'timeline-order-1', awb: 'AWB-TL-ORDER', phone: '+919800000212',
      })
      const currentMaxEvent = Number((await tlPool.query<{ max_id: string }>('SELECT coalesce(max(event_id),0)::text AS max_id FROM timeline_events')).rows[0]!.max_id)
      await tlPool.query(
        `INSERT INTO timeline_events(tenant_id,ndr_id,conversation_id,event_type,actor)
         SELECT $1,'timeline-order-1',$2,'message_received','customer' FROM generate_series(1,$3)`,
        [tlTenant.tenant, tlRef.id, Math.max(10, 105 - currentMaxEvent)],
      )
      const tlPage = await (await get(tlApp, `/api/ops/conversations/${tlRef.id}/timeline?limit=100`, tlOp.cookie)).json() as {
        events: { event_id: string }[]
        newest_event_id: string | null
        has_more: boolean
      }
      const tlPage2 = tlPage.has_more && tlPage.newest_event_id
        ? await (await get(tlApp, `/api/ops/conversations/${tlRef.id}/timeline?after_event_id=${tlPage.newest_event_id}&limit=100`, tlOp.cookie)).json() as {
          events: { event_id: string }[]
          newest_event_id: string | null
          has_more: boolean
        }
        : { events: [], newest_event_id: tlPage.newest_event_id, has_more: false }
      const tlIds = [...tlPage.events, ...tlPage2.events].map(e => BigInt(e.event_id))
      assert(tlIds.some(id => id < 100n) && tlIds.some(id => id >= 100n), 'expected event_ids spanning <100 and >=100')
      const sortedTlIds = [...tlIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      assert.deepEqual(tlIds, sortedTlIds)
      const latestEvId = String(sortedTlIds.at(-1))
      assert.equal(tlPage2.newest_event_id, latestEvId)
      const tlPollEmpty = await (await get(tlApp, `/api/ops/conversations/${tlRef.id}/timeline?after_event_id=${latestEvId}&limit=50`, tlOp.cookie)).json() as {
        events: { event_id: string }[]
        newest_event_id: string | null
        has_more: boolean
      }
      assert.deepEqual(tlPollEmpty.events, [])
      assert.equal(tlPollEmpty.newest_event_id, null)
      assert.equal(tlPollEmpty.has_more, false)
    } finally {
      await tlPool.end()
      await pool.query(`DROP SCHEMA IF EXISTS ${tlSchema} CASCADE`)
    }

    // E3: Shipment-level opt_out actions with NULL conversation_id must drive review consistency.
    stage('ops_shipment_level_optout_review')
    const optUncertainRef = await seedChat(store, tenantA, {
      ndr: 'optout-uncertain', awb: 'AWB-OPT-UNCERT', phone: '+919800000221',
    })
    const optBlockedRef = await seedChat(store, tenantA, {
      ndr: 'optout-blocked', awb: 'AWB-OPT-BLOCK', phone: '+919800000222',
    })
    const optSucceededRef = await seedChat(store, tenantA, {
      ndr: 'optout-succeeded', awb: 'AWB-OPT-OK', phone: '+919800000223',
    })
    const optOtherTenantRef = await seedChat(store, tenantB, {
      ndr: 'optout-uncertain', awb: 'AWB-OPT-OTHER', phone: '+919800000224',
    })
    const seedNullConvOptOut = async (tenant: string, ndr: string, awb: string, targetState: 'uncertain' | 'blocked' | 'succeeded') => {
      const supId = randomUUID()
      const actId = randomUUID()
      const body = config.seal('action', [tenant, actId, 'opt_out'], JSON.stringify({ kind: 'opt_out', awb }))
      await pool.query(
        `INSERT INTO suppressions(suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id)
         VALUES ($1,$2,'delivery-chat','ndr',$3,$4)`,
        [supId, tenant, config.digest('ndr', tenant, 'delivery-chat', ndr), ndr],
      )
      await pool.query(
        `INSERT INTO actions(action_id,tenant_id,ndr_id,conversation_id,kind,suppression_id,shipment_ref,idempotency_key,payload_ciphertext)
         VALUES ($1,$2,$3,NULL,'opt_out',$4,$5,$6,$7)`,
        [actId, tenant, ndr, supId, config.digest('shipment', tenant, awb), randomUUID(), body],
      )
      await pool.query(
        `UPDATE actions SET state='processing',lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',
          dispatch_started_at=CASE WHEN $3='blocked' THEN NULL ELSE clock_timestamp() END,
          attempt_count=CASE WHEN $3='blocked' THEN 0 ELSE 1 END WHERE action_id=$1`,
        [actId, randomUUID(), targetState],
      )
      if (targetState === 'uncertain') {
        await pool.query(`UPDATE actions SET state='uncertain',outcome_code='unconfirmed',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1`, [actId])
      } else if (targetState === 'blocked') {
        await pool.query(`UPDATE actions SET state='blocked',block_reason='review',lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1`, [actId])
      } else {
        await pool.query(`UPDATE actions SET state='succeeded',outcome_code='confirmed',completed_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL WHERE action_id=$1`, [actId])
      }
      await pool.query(
        `UPDATE conversations SET state='closed',close_reason='stop',closed_at=clock_timestamp()
         WHERE tenant_id=$1 AND ndr_id=$2`,
        [tenant, ndr],
      )
    }
    await seedNullConvOptOut(tenantA.tenant, 'optout-uncertain', 'AWB-OPT-UNCERT', 'uncertain')
    await seedNullConvOptOut(tenantA.tenant, 'optout-blocked', 'AWB-OPT-BLOCK', 'blocked')
    await seedNullConvOptOut(tenantA.tenant, 'optout-succeeded', 'AWB-OPT-OK', 'succeeded')
    await seedNullConvOptOut(tenantB.tenant, 'optout-uncertain', 'AWB-OPT-OTHER', 'uncertain')

    const reviewListA = await (await get(app, '/api/ops/conversations?queue=needs_review&limit=50', alpha.cookie)).json() as {
      conversations: { conversation_id: string; has_uncertain_or_blocked_action: boolean; needs_review: boolean }[]
      queue_counts: { needs_review: number }
    }
    const reviewIdsA = reviewListA.conversations.map(c => c.conversation_id)
    assert(reviewIdsA.includes(optUncertainRef.id), 'uncertain null-conv opt_out must appear in needs_review queue')
    assert(reviewIdsA.includes(optBlockedRef.id), 'blocked null-conv opt_out must appear in needs_review queue')
    assert(!reviewIdsA.includes(optSucceededRef.id), 'succeeded null-conv opt_out must not appear in needs_review queue')
    assert(!reviewIdsA.includes(optOtherTenantRef.id), 'other tenant opt_out must stay isolated')
    assert.equal(reviewListA.queue_counts.needs_review, reviewIdsA.length)
    for (const target of [optUncertainRef.id, optBlockedRef.id]) {
      const row = reviewListA.conversations.find(c => c.conversation_id === target)!
      assert.equal(row.has_uncertain_or_blocked_action, true)
      assert.equal(row.needs_review, true)
      const det = await (await get(app, `/api/ops/conversations/${target}`, alpha.cookie)).json() as {
        conversation: { has_uncertain_or_blocked_action: boolean; needs_review: boolean }
      }
      assert.equal(det.conversation.has_uncertain_or_blocked_action, true)
      assert.equal(det.conversation.needs_review, true)
    }
    const okDet = await (await get(app, `/api/ops/conversations/${optSucceededRef.id}`, alpha.cookie)).json() as {
      conversation: { has_uncertain_or_blocked_action: boolean; needs_review: boolean }
    }
    assert.equal(okDet.conversation.has_uncertain_or_blocked_action, false)
    assert.equal(okDet.conversation.needs_review, false)

    // E4: Invalid calendar date cursor must return HTTP 400 (never 503).
    const invalidDateCursor = Buffer.from(JSON.stringify({ t: '2026-02-31T00:00:00.000000Z', id: randomUUID() }), 'utf8').toString('base64url')
    const invalidCursorRes = await get(app, `/api/ops/conversations?cursor=${encodeURIComponent(invalidDateCursor)}`, alpha.cookie)
    assert.equal(invalidCursorRes.status, 400)
    assert.deepEqual(await invalidCursorRes.json(), { error: 'invalid_input' })

    // Takeover racing (two operators contending on tenant lock), reminder cancellation, stale bot reply.
    stage('ops_takeover_race_and_reminder_cancel')
    const raceRef = await seedChat(store, tenantA, { ndr: 'race-1', awb: 'AWB-RACE', phone: '+919800000301' })
    const raceVersion = (await chat.load(raceRef))!.version
    const raceResponses = await waitForTenantLockQueue(pool, raceRef, [
      () => post(app, `/api/ops/conversations/${raceRef.id}/takeover`, { expected_version: raceVersion }, alpha.cookie),
      () => post(restarted, `/api/ops/conversations/${raceRef.id}/takeover`, { expected_version: raceVersion }, bravo.cookie),
    ])
    assert.deepEqual(raceResponses.map(r => r.status).sort(), [200, 409])
    const winnerCookie = raceResponses[0]!.status === 200 ? alpha.cookie : bravo.cookie
    const loserCookie = raceResponses[0]!.status === 200 ? bravo.cookie : alpha.cookie
    const winnerVersion = (await chat.load(raceRef))!.version
    assert.notEqual(winnerVersion, raceVersion)

    // Reminder cancelled on takeover & stale bot reply rejected.
    const jobState = (await pool.query('SELECT state,cancel_reason FROM scheduled_jobs WHERE conversation_id=$1', [raceRef.id])).rows[0]
    assert.deepEqual(jobState, { state: 'cancelled', cancel_reason: 'takeover' })
    assert.equal(await chat.reply(raceRef, winnerVersion, 'Stale bot message'), false)

    // Fresh-version takeover of another operator's assigned conversation MUST fail!
    const stealAttempt = await post(app, `/api/ops/conversations/${raceRef.id}/takeover`,
      { expected_version: winnerVersion }, loserCookie)
    assert.equal(stealAttempt.status, 409)
    assert.deepEqual(await stealAttempt.json(), { error: 'already_assigned' })
    assert.equal(await chat.takeover(raceRef, winnerVersion, randomUUID()), false)

    // Unassigned human handoff CAN be taken over.
    const handoffRef = await seedChat(store, tenantA, { ndr: 'handoff-1', awb: 'AWB-HANDOFF', phone: '+919800000302' })
    await locked(store, handoffRef, (client, row) => takeOver(client, row, null))
    const handoffVersion = (await chat.load(handoffRef))!.version
    const claimHandoff = await post(app, `/api/ops/conversations/${handoffRef.id}/takeover`,
      { expected_version: handoffVersion }, alpha.cookie)
    assert.equal(claimHandoff.status, 200)
    assert.equal((await claimHandoff.json() as { changed: boolean }).changed, true)

    const release = `/api/ops/conversations/${handoffRef.id}/unassign`
    const owned = (await chat.load(handoffRef))!
    const body = { expected_version: owned.version, target: 'unassigned_human' }
    assert.equal((await post(app, release, body, bravo.cookie)).status, 403)
    assert.equal((await post(app, release, { ...body, expected_version: handoffVersion }, alpha.cookie)).status, 409)
    assert.equal((await post(app, release, body, alpha.cookie)).status, 200)
    const queued = (await chat.load(handoffRef))!
    assert.equal(queued.owner, 'human')
    assert.equal(queued.ownerRef, null)
    const queuedView = await get(app, `/api/ops/conversations/${handoffRef.id}`, bravo.cookie)
    const { conversation } = await queuedView.json() as { conversation: { permissions: { can_return_to_bot: boolean } } }
    assert.equal(conversation.permissions.can_return_to_bot, true)
    const direct = { expected_version: queued.version, target: 'bot' }
    assert.equal((await post(app, release, direct, bravo.cookie)).status, 200)
    assert.equal((await post(app, release, direct, alpha.cookie)).status, 409)
    const resumed = (await chat.load(handoffRef))!
    assert.equal(resumed.owner, 'bot')
    assert.equal(resumed.ownerRef, null)
    const claimed = await post(app, `/api/ops/conversations/${handoffRef.id}/takeover`,
      { expected_version: resumed.version }, bravo.cookie)
    assert.equal(claimed.status, 200)
    const again = (await chat.load(handoffRef))!
    assert.equal((await post(app, release, { expected_version: again.version, target: 'bot' }, bravo.cookie)).status, 200)
    const bot = (await chat.load(handoffRef))!
    assert.equal(bot.owner, 'bot')
    assert.equal(bot.ownerRef, null)
    assert.equal(BigInt(bot.version), BigInt(again.version) + 1n)

    // Already-dispatched action preserved while undispatched action is cancelled on takeover.
    stage('ops_takeover_action_preservation')
    const eligibleDate = deliveryWindow(new Date()).find(d => d.eligible)!.date
    const undispatchedRef = await seedChat(store, tenantA, { ndr: 'act-undisp', awb: 'AWB-UNDISP', phone: '+919800000401' })
    await chat.inbound(undispatchedRef, 'Tomorrow morning', 'en')
    const pUndisp = await saveProposal(store, undispatchedRef, {
      version: (await chat.load(undispatchedRef))!.version,
      change: { kind: 'reattempt', date: eligibleDate, slot: 'morning' },
      prompt: 'Confirm slot',
    })
    assert(pUndisp?.presented)
    const actionUndisp = await confirmProposal(store, undispatchedRef, {
      version: (await chat.load(undispatchedRef))!.version,
      proposal: pUndisp.version,
      decision: 'confirm',
    })
    assert(actionUndisp)
    await post(app, `/api/ops/conversations/${undispatchedRef.id}/takeover`,
      { expected_version: (await chat.load(undispatchedRef))!.version }, alpha.cookie)
    assert.equal((await chat.load(undispatchedRef))!.actionVersion, null)

    const dispatchedRef = await seedChat(store, tenantA, { ndr: 'act-disp', awb: 'AWB-DISP', phone: '+919800000402' })
    await chat.inbound(dispatchedRef, 'Tomorrow afternoon', 'en')
    const pDisp = await saveProposal(store, dispatchedRef, {
      version: (await chat.load(dispatchedRef))!.version,
      change: { kind: 'reattempt', date: eligibleDate, slot: 'afternoon' },
      prompt: 'Confirm slot',
    })
    assert(pDisp?.presented)
    const actionDisp = await confirmProposal(store, dispatchedRef, {
      version: (await chat.load(dispatchedRef))!.version,
      proposal: pDisp.version,
      decision: 'confirm',
    })
    assert(actionDisp)
    await pool.query(
      `UPDATE actions SET state='processing',lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',
        dispatch_started_at=clock_timestamp(),attempt_count=1 WHERE action_id=$1`,
      [actionDisp, randomUUID()],
    )
    const dispTakeover = await post(app, `/api/ops/conversations/${dispatchedRef.id}/takeover`,
      { expected_version: (await chat.load(dispatchedRef))!.version }, alpha.cookie)
    assert.equal(dispTakeover.status, 200)
    const dispActionAfter = (await pool.query('SELECT state,dispatch_started_at IS NOT NULL AS dispatched FROM actions WHERE action_id=$1', [actionDisp])).rows[0]
    assert.deepEqual(dispActionAfter, { state: 'processing', dispatched: true })

    // Human reply authorization, duplicate submission, stale version, template, customer inbound + STOP.
    stage('ops_reply_auth_duplicate_and_stop')
    // Bot-owned reply rejected with 409.
    const botRef = await seedChat(store, tenantA, { ndr: 'bot-only', awb: 'AWB-BOT', phone: '+919800000501' })
    assert.equal((await post(app, `/api/ops/conversations/${botRef.id}/messages`, {
      expected_version: (await chat.load(botRef))!.version, mode: 'text', text: 'Should fail.',
    }, alpha.cookie)).status, 409)

    // Another operator replying to winner's conversation gets 403.
    assert.equal((await post(app, `/api/ops/conversations/${raceRef.id}/messages`, {
      expected_version: winnerVersion, mode: 'text', text: 'Unauthorized operator reply.',
    }, loserCookie)).status, 403)

    // Rapid double-submit with same expected_version creates exactly one message.
    const doubleSend = await waitForTenantLockQueue(pool, raceRef, [
      () => post(app, `/api/ops/conversations/${raceRef.id}/messages`, {
        expected_version: winnerVersion, mode: 'template', template_id: 'checking_status', language: 'en',
      }, winnerCookie),
      () => post(restarted, `/api/ops/conversations/${raceRef.id}/messages`, {
        expected_version: winnerVersion, mode: 'template', template_id: 'checking_status', language: 'en',
      }, winnerCookie),
    ])
    assert.deepEqual(doubleSend.map(r => r.status).sort(), [201, 409])
    const staleReply = await post(app, `/api/ops/conversations/${raceRef.id}/messages`, {
      expected_version: winnerVersion, mode: 'text', text: 'Stale reply.',
    }, winnerCookie)
    assert.equal(staleReply.status, 409)
    assert.deepEqual(await staleReply.json(), { error: 'version_conflict' })

    // Customer-authenticated inbound message during human ownership is visible to the operator.
    const humanCustGrant = await customers.issueGrant(raceRef)
    assert(humanCustGrant)
    const humanCustCookie = (await post(app, '/api/customer/auth/exchange', { grant: humanCustGrant }))
      .headers.get('Set-Cookie')!.split(';')[0]!
    assert.equal((await post(app, '/api/customer/messages', { text: 'Please call before coming.' }, humanCustCookie)).status, 204)
    const afterInbound = await (await get(app, `/api/ops/conversations/${raceRef.id}/messages`, winnerCookie)).json() as {
      messages: { actor: string; text: string }[]
    }
    assert.equal(afterInbound.messages.at(-1)?.actor, 'customer')
    assert.equal(afterInbound.messages.at(-1)?.text, 'Please call before coming.')

    // Customer-authenticated inbound message on BOT-owned conversation is rejected (409) — no incomplete write-back.
    const botCustGrant = await customers.issueGrant(botRef)
    assert(botCustGrant)
    const botCustCookie = (await post(app, '/api/customer/auth/exchange', { grant: botCustGrant }))
      .headers.get('Set-Cookie')!.split(';')[0]!
    assert.equal((await post(app, '/api/customer/messages', { text: 'Hello bot' }, botCustCookie)).status, 409)

    // Customer STOP during human ownership suppresses immediately and blocks subsequent operator reply.
    assert.equal((await post(app, '/api/customer/stop', { text: 'STOP' }, humanCustCookie)).status, 204)
    const afterStopReply = await post(app, `/api/ops/conversations/${raceRef.id}/messages`, {
      expected_version: (await chat.load(raceRef))!.version, mode: 'text', text: 'Too late after STOP.',
    }, winnerCookie)
    assert.equal(afterStopReply.status, 409)
    assert.deepEqual(await afterStopReply.json(), { error: 'suppressed' })

    // STOP before takeover blocks takeover too.
    const preStopRef = await seedChat(store, tenantA, { ndr: 'pre-stop', awb: 'AWB-PRESTOP', phone: '+919800000509' })
    const preStopVersion = (await chat.load(preStopRef))!.version
    await recordStop(store, preStopRef)
    const suppressedTakeover = await post(app, `/api/ops/conversations/${preStopRef.id}/takeover`,
      { expected_version: preStopVersion }, alpha.cookie)
    assert.equal(suppressedTakeover.status, 409)
    assert.deepEqual(await suppressedTakeover.json(), { error: 'suppressed' })

    // Logout or disablement while waiting on tenant lock must return 401 with zero state change.
    stage('ops_logout_and_disable_while_waiting_on_lock')
    const lockRef = await seedChat(store, tenantA, { ndr: 'lock-logout', awb: 'AWB-LOCK', phone: '+919800000601' })
    const lockVersion = (await chat.load(lockRef))!.version
    const ephemOp = await signIn(app, 'ops.alpha', passA)
    const waitingTakeover = await waitForTenantLockQueue(
      pool,
      lockRef,
      [() => post(restarted, `/api/ops/conversations/${lockRef.id}/takeover`, { expected_version: lockVersion }, ephemOp.cookie)],
      async () => {
        assert.equal((await post(app, '/api/ops/auth/logout', {}, ephemOp.cookie)).status, 204)
      },
    )
    assert.equal(waitingTakeover[0]!.status, 401)
    assert.equal((await chat.load(lockRef))!.owner, 'bot')

    const disableOp = await signIn(app, 'ops.bravo', passB)
    const waitingDisabled = await waitForTenantLockQueue(
      pool,
      lockRef,
      [() => post(restarted, `/api/ops/conversations/${lockRef.id}/takeover`, { expected_version: lockVersion }, disableOp.cookie)],
      async () => {
        await pool.query("UPDATE browser_operators SET disabled_at=clock_timestamp() WHERE username='ops.bravo'")
      },
    )
    assert.equal(waitingDisabled[0]!.status, 401)
    assert.equal((await chat.load(lockRef))!.owner, 'bot')
    await pool.query("UPDATE browser_operators SET disabled_at=NULL WHERE username='ops.bravo'")

    // Verify customer cookie unused warning avoided & zero external TMS calls & zero unexpected logs.
    assert(custCookie.startsWith(customerCookie + '='))
    assert.equal(fetchCalls, 0)
    assert.deepEqual(logs, [])

    // EXPLAIN (ANALYZE, BUFFERS) read-only check on synthetic representative rows.
    stage('ops_explain_plans')
    await pool.query(`INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
      SELECT $1,'plan-'||g,'AWBPLAN-'||g,'CUSTOMER_NOT_REACHABLE',clock_timestamp()-g*interval '1 minute',
        'Kora Apparel','open','en',$2
      FROM generate_series(1,250) g`, [tenantA.tenant, config.digest('customer', tenantA.tenant, 'plan')])
    await pool.query(`INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,language,updated_at)
      SELECT $1,'demo',gen_random_uuid(),'plan-'||g,'en',clock_timestamp()-g*interval '1 minute'
      FROM generate_series(1,250) g`, [tenantA.tenant])
    await pool.query('ANALYZE ndr_events, conversations, suppressions, actions, scheduled_jobs, messages, timeline_events')
    const inboxPlan = await pool.query(`EXPLAIN (ANALYZE, BUFFERS)
      SELECT c.conversation_id FROM conversations c JOIN ndr_events n USING (tenant_id,ndr_id)
      WHERE c.tenant_id=$1 AND c.scope='demo'
      ORDER BY c.updated_at DESC,c.conversation_id DESC LIMIT 26`, [tenantA.tenant])
    const awbPlan = await pool.query(`EXPLAIN (ANALYZE, BUFFERS)
      SELECT c.conversation_id FROM conversations c JOIN ndr_events n USING (tenant_id,ndr_id)
      WHERE c.tenant_id=$1 AND c.scope='demo' AND n.awb='AWBPLAN-42'`, [tenantA.tenant])
    assert(inboxPlan.rows.length > 0 && awbPlan.rows.length > 0)
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
    console.warn = realWarn
  }
}
