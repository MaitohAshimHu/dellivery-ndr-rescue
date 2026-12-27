import { createAddressClient, createAddressPinClient } from '../server/tms/address.ts'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { conversationService, ConversationError } from '../server/conversation.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import type { Config } from '../server/persistence/protection.ts'
import { authorizeDispatch, claimAction, recoverActions } from '../server/persistence/actions.ts'
import { locked } from '../server/persistence/records.ts'
import { confirmProposal, loadProposal, saveProposal } from '../server/persistence/proposals.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { openingReasons, reattemptReasons } from '../server/ndr-policy.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

const path = '/api/eval/conversations'
const secret = 'SYNTHETIC_EVAL_SENTINEL'
const privateText = 'SYNTHETIC_CUSTOMER_SENTINEL'
const reader = createTmsClient({
  reliability: createTmsReliability(),
  fetch: async (url, options) => {
    assert(options?.method === 'GET')
    const auth = new Headers(options.headers).get('authorization')
    if (auth === 'Bearer rejected') return new Response(secret, { status: 403 })
    assert(auth?.startsWith('Bearer ' + secret) || auth === 'Bearer second-test-key')
    const awb = new URL(String(url)).searchParams.get('awb')
    if (awb === 'limited') return new Response(secret, { status: 429, headers: { 'Retry-After': '90' } })
    const [_, reasonIndex, language] = awb?.split('-') ?? []
    const matrixReason = awb?.startsWith('matrix-') ? openingReasons[Number(reasonIndex)] : undefined
    const item = {
      awb: awb === 'wrong' ? 'elsewhere' : awb, ndr_id: 'fixture-' + awb,
      status: awb === 'closed' ? 'closed' : 'open', reason_code: awb === 'unsupported' ? 'OTHER' : matrixReason ?? 'CUSTOMER_NOT_REACHABLE',
      attempted_at: '2026-12-21T12:00:00Z', brand: 'test',
      customer: { phone: awb === 'unknown' ? null : '+919898989898', preferred_language: matrixReason ? language : awb === 'tamil' ? 'ta' : awb === 'no-language' ? null : 'en', name: privateText },
    }
    return Response.json({ data: awb === 'ambiguous' ? [item, item] : [item], next_page: null })
  },
})

export async function conversationChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  let now = new Date('2026-12-24T18:29:59Z')
  const store = { pool, config, businessClock: () => now }
  const sessions = conversations(pool, config)
  function appFor(db: Pool, writer?: ReturnType<typeof createReattemptClient>) {
    return createApp(undefined, { enabled: true, service: conversationService({ ...store, pool: db }, reader, writer) })
  }
  const app = appFor(pool)
  async function post(app: ReturnType<typeof createApp>, url: string, body: unknown, status = 200) {
    const response = await app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const data = await response.text()
    assert(!data.includes(secret) && !data.includes(privateText))
    if (response.status !== status) stage('eval_http_' + status + '_got_' + response.status)
    assert.equal(response.status, status)
    return JSON.parse(data)
  }
  const start = async (awb: string, key = secret, server = app) =>
    startOutput.parse(await post(server, path, { awb, tms_api_key: key }))
  const message = async (id: string, text: string, server = app) => {
    const data = await post(server, path + '/' + id + '/messages', { text })
    assert(!JSON.stringify(data).includes(id))
    return turnOutput.parse(data).messages.map(m => m.text).join('')
  }
  const missing = (id: string) => post(app, path + '/' + id + '/messages', { text: 'yes' }, 404)
  stage('eval_weekday_correction')
  {
    const clock = now
    now = new Date('2026-12-26T18:57:00+05:30')
    const awb = 'weekday-correction'
    const key = secret + '-weekday'
    const writes: { date: string; slot: string }[] = []
    let reads = 0
    const writer = createReattemptClient({
      reliability: createTmsReliability(), evidence: sandboxEvidence,
      fetch: async (input, init) => {
        assert.equal(new Headers(init?.headers).get('authorization') === 'Bearer ' + key, true)
        const path = new URL(String(input)).pathname
        if (init?.method === 'POST') {
          assert.equal(path, '/v1/shipments/' + awb + '/reattempt')
          const { date, slot } = JSON.parse(String(init.body))
          writes.push({ date, slot })
          return Response.json({ awb, status: 'success', date, slot })
        }
        reads++
        assert.equal(path, '/v1/shipments/' + awb)
        return Response.json({ awb, status: 'open', timeline: writes.map(item => ({ event: 'reattempt_scheduled', ...item })) })
      },
    })
    const server = appFor(pool, writer)
    const token = (await start(awb, key, server)).conversation_id
    const ref = await sessions.resume(token)
    assert(ref)
    const actions = async () => (await pool.query('SELECT kind,state,attempt_count FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
      [ref.tenant, ref.id])).rows
    const say = (text: string) => message(token, text, server)
    assert.match(await say('Why was my delivery unsuccessful?'), /couldn’t reach you/)
    assert.equal(await loadProposal(store, ref), null)
    assert.match(await say('Can you deliver on Monday morning?'), /confirm 2026-12-28.*morning/)
    assert.match(await say('Actually Monday evening would be better.'), /confirm 2026-12-28.*evening/)
    const latest = await loadProposal(store, ref)
    assert(latest?.corrected)
    assert.deepEqual(latest.value, { kind: 'reattempt', date: '2026-12-28', slot: 'evening' })
    assert.deepEqual(await actions(), [])
    assert.deepEqual(writes, [])
    assert.equal(reads, 0)
    const receipt = await say('Yes, Monday evening.')
    assert.match(receipt, /booked.*2026-12-28.*evening/)
    assert.equal(await message(token, 'Yes, Monday evening.', appFor(second, writer)), receipt)
    assert.equal(await say('yes'), receipt)
    assert.deepEqual(writes, [{ date: '2026-12-28', slot: 'evening' }])
    assert.deepEqual(await actions(), [{ kind: 'reattempt', state: 'succeeded', attempt_count: 1 }])

    const another = (await start('weekday-switch', key, server)).conversation_id
    const other = await sessions.resume(another)
    assert(other)
    const ask = (text: string) => message(another, text, server)
    assert.match(await ask('Please deliver it in the evening.'), /choose today/)
    assert.match(await ask('Monday'), /2026-12-28.*evening/)
    assert.match(await ask('Make it Tuesday instead.'), /2026-12-29.*evening/)
    const corrected = await loadProposal(store, other)
    const before = reads
    assert.match(await ask('Mera parcel kab aayega?'), /live tracking.*nahi/)
    assert.match(await ask('मुझे मेरा सामान कब मिलेगा?'), /लाइव ट्रैकिंग/)
    assert.match(await ask('எனது பார்சல் எப்போது வரும்?'), /சரியான நேரமோ/)
    assert.match(await ask('Where is my package?'), /live tracking/)
    assert.match(await ask('Yes, Monday evening.'), /2026-12-29 evening/)
    assert.match(await ask('Yes'), /2026-12-29 evening/)
    assert.deepEqual(await loadProposal(store, other), corrected)
    assert.equal(reads, before)
    assert.equal(writes.length, 1)
    assert.equal((await pool.query('SELECT FROM actions WHERE conversation_id=$1', [other.id])).rowCount, 0)
    now = clock
  }
  stage('address_pin_only_evaluator')
  const pinOnlyKey = secret + '-pin-only'
  const pinOnlyReads: string[] = []
  const pinOnly = createAddressPinClient(async (url, init) => {
    assert.equal(init?.method, 'GET')
    assert(new Headers(init.headers).get('authorization') === 'Bearer ' + pinOnlyKey)
    const pin = new URL(String(url)).pathname.split('/').at(-1)!
    pinOnlyReads.push(pin)
    return Response.json({ pincode: pin, serviceable: pin === '222222', extra: privateText })
  }, createTmsReliability())
  const pinOnlyApp = createApp(undefined, { enabled: true, service: conversationService(store, reader, undefined, pinOnly) })
  const pinOnlyStart = await start('matrix-2-en-pinonly', pinOnlyKey, pinOnlyApp)
  assert.match(pinOnlyStart.messages[0]!.text, /landmark/i)
  const pinOnlyId = pinOnlyStart.conversation_id
  const edit = 'Line: 12 Test Lane; Landmark: Fixture Gate; City: Testville; PIN: '
  assert.match(await message(pinOnlyId, edit + '111111', pinOnlyApp), /another PIN/i)
  const preview = await message(pinOnlyId, '222222', pinOnlyApp)
  assert.match(preview, /Testville.*222222.*Address changes are unavailable here/s)
  assert.doesNotMatch(preview, /Confirm #/)
  assert.match(await message(pinOnlyId, 'Why did the delivery fail?', pinOnlyApp), /problem with the address/)
  assert.match(await message(pinOnlyId, 'What is my order status?', pinOnlyApp), /live tracking/)
  assert.deepEqual(pinOnlyReads, ['111111', '222222'])
  const pinOnlyRef = await sessions.resume(pinOnlyId)
  assert(pinOnlyRef)
  const savedPreview = await loadProposal(store, pinOnlyRef)
  assert(savedPreview?.status === 'presented')
  const attemptedConfirmation = 'Confirm #' + savedPreview.version
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.match(await message(pinOnlyId, attemptedConfirmation, pinOnlyApp), /Address changes are unavailable here/)
  }
  assert.deepEqual(pinOnlyReads, ['111111', '222222', '222222', '222222'])
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [pinOnlyRef.id])).rowCount, 0)

  const checks: string[] = []
  let posts = 0
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const waiting = gate()
  const release = gate()
  const addressFetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.startsWith('/v1/pincodes/')) {
      const pincode = path.split('/').at(-1)
      assert(pincode)
      checks.push(pincode)
      if (pincode === '444444') {
        waiting.resolve()
        await release.promise
      }
      return Response.json({ pincode, serviceable: pincode !== '111111' })
    }
    assert.equal(path, '/v1/shipments/matrix-2-en-a/address')
    assert.equal(init?.method, 'POST')
    posts++
    const address = JSON.parse(String(init.body))
    assert.deepEqual(address, { line1: '12 Test Lane', landmark: 'Fixture Gate', city: 'Testville', pincode: '222222' })
    return Response.json({ awb: 'matrix-2-en-a', address, updated: true,
      idempotency_key: new Headers(init.headers).get('idempotency-key') })
  }
  const addressApp = () => createApp(undefined, { enabled: true, service: conversationService(store, reader,
    undefined, createAddressClient(addressFetch, createTmsReliability())) })
  const addressServer = addressApp()
  stage('address_switch_to_scheduling')
  for (const [offset, text] of ['tomorrow evening', 'confirm tomorrow evening'].entries()) {
    const switched = (await start('matrix-2-en-switch-' + offset, secret + '-address-switch-' + offset, addressServer)).conversation_id
    const switchRef = await sessions.resume(switched)
    assert(switchRef)
    const switchPrompt = await message(switched, edit + '222222', addressServer)
    const oldAddress = switchPrompt.match(/Confirm #\d+/iu)?.[0]
    assert(oldAddress)
    await message(switched, text, addressServer)
    assert.equal(await loadProposal(store, switchRef), null)
    await message(switched, oldAddress, addressServer)
    assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [switchRef.id])).rowCount, 0)
  }
  assert.equal(posts, 0)
  checks.length = 0

  stage('address_pin_correction')
  const addressId = (await start('matrix-2-en-a', secret + '-address', addressServer)).conversation_id
  const send = (text: string) => message(addressId, text, addressServer)
  const fields = 'Line: 12 Test Lane; Landmark: Fixture Gate; City: Testville; PIN: '
  assert.match(await send(fields + '111111'), /another PIN/i)
  const prompt = await send('222222')
  assert.match(prompt, /12 Test Lane.*Fixture Gate.*Testville.*222222/s)
  const phrase = prompt.match(/confirm #\d+/i)?.[0]
  assert(phrase)
  await send('ok')
  await send('maybe')
  await send('Confirm #999')
  assert.deepEqual(checks, ['111111', '222222'])
  assert.equal(posts, 0)
  const receipt = await send(phrase)
  assert.match(receipt, /address updated/i)
  assert.equal(await message(addressId, phrase, addressApp()), receipt)
  assert.deepEqual(checks, ['111111', '222222', '222222'])
  assert.equal(posts, 1)
  stage('address_closed_status')
  assert.equal(await message(addressId, 'booking status', addressApp()), receipt)
  assert.equal(posts, 1)

  stage('address_normalization')
  const normId = (await start('matrix-2-en-trim', secret + '-trim', addressServer)).conversation_id
  const normRef = await sessions.resume(normId)
  assert(normRef)
  let confirmedReads = 0
  const normalizationClient = createAddressClient(async (url, init) => {
    assert.equal(init?.method, 'GET')
    // One successful preview, then two confirmations that each exhaust three attempts.
    if (String(url).endsWith('/222222') && ++confirmedReads > 1 && confirmedReads <= 7)
      return new Response(null, { status: 503 })
    return addressFetch(url, init)
  }, createTmsReliability({ sleep: async () => true }))
  const service = conversationService(store, reader, undefined, normalizationClient)
  const turnBudget = () => ({ signal: new AbortController().signal, deadlineMs: Date.now() + 5000 })
  const direct = async (text: string) => turnOutput.parse(await service.turn(normRef, text, turnBudget())).messages[0]?.text ?? ''
  await direct('Line: 12 Test Lane')
  const positional = await direct(' 12 Test Lane, Fixture Gate, Testville, 222222 ')
  assert.match(positional, /Testville.*Confirm #3/s)
  const presentedAddress = await loadProposal(store, normRef)
  assert(presentedAddress?.status === 'presented')
  const unclear = await direct('where is my order?')
  assert(/address/i.test(unclear), 'clarification')
  assert.equal(await direct('   '), '')
  assert.equal(await direct(' Confirm #999. '), positional)
  assert.deepEqual(await loadProposal(store, normRef), presentedAddress)
  assert.match(await direct('Confirm #3 '), /unavailable/)
  assert.equal(confirmedReads, 4)
  assert.match(await direct('Confirm #3.'), /unavailable/)
  assert.equal(confirmedReads, 7)
  assert.deepEqual(await loadProposal(store, normRef), presentedAddress)
  const priorReads = checks.length
  await direct('City: Newtown; PIN: 012345')
  const partial = await loadProposal(store, normRef)
  assert(partial?.status === 'draft' && partial.value.kind === 'address_update' &&
    partial.value.city === 'Newtown' && !partial.value.pin, 'partial_pin')
  assert.equal(checks.length, priorReads)
  assert((await direct(' 222222 ')).includes('Newtown'), 'pin_trim')
  const hindi = await direct('hi: पता: १२ रोड; लैंडमार्क: गेट; शहर: दिल्ली; पिन: 123456')
  assert(/१२ रोड.*गेट.*दिल्ली.*123456.*पुष्टि/su.test(hindi), 'prefix')
  const readsBeforeInvalid = checks.length
  await direct('PIN: 012345')
  assert.equal((await loadProposal(store, normRef))?.status, 'draft')
  assert.equal(checks.length, readsBeforeInvalid)

  stage('address_direct_confirmation')
  const directId = (await start('matrix-2-en-direct', secret + '-direct', addressServer)).conversation_id
  const directRef = await sessions.resume(directId)
  assert(directRef)
  await message(directId, fields + '222222', addressServer)
  const proposal = await loadProposal(store, directRef)
  const directRow = await sessions.load(directRef)
  assert(directRow && proposal?.value.kind === 'address_update' && proposal.value.binding)
  const confirmation = { version: directRow.version, proposal: proposal.version, decision: 'confirm' as const,
    pinCheck: { pin: '222222', result: 'serviceable' as const }, addressIdentity: proposal.value.binding }
  const [left, right] = await Promise.all([confirmProposal(store, directRef, confirmation),
    confirmProposal({ ...store, pool: second }, directRef, confirmation)])
  assert(left && left === right, 'direct_idempotency')
  assert.equal(await confirmProposal(store, directRef, { ...confirmation, addressIdentity: 'wrong' }), null)
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [directRef.id])).rowCount, 1)

  stage('address_stale_version')
  // Hold the lifecycle lock until the other pool releases its unlocked snapshot.
  const captured = gate()
  let staleTurn!: Promise<string>
  await locked(store, directRef, async db => {
    second.once('release', captured.resolve)
    staleTurn = conversationService({ ...store, pool: second }, reader)
      .turn(directRef, 'Confirm #' + proposal.version, turnBudget())
      .then(() => 'accepted', (error: unknown) => error instanceof ConversationError ? error.code : 'unexpected')
    await captured.promise
    await db.query('UPDATE conversations SET version=version+1 WHERE tenant_id=$1 AND conversation_id=$2',
      [directRef.tenant, directRef.id])
  })
  assert(await staleTurn === 'conflict', 'stale_version')
  stage('address_marker_deadline')
  const tightClaim = await claimAction(store, directRef, { id: directRef.id, action: left, kind: 'address_update' })
  assert(tightClaim)
  const tightStore = { ...store, budget: { ...turnBudget(), remainingMs: () => 260 } }
  assert(await authorizeDispatch(tightStore, tightClaim, secret + '-direct') === null, 'tight_marker')
  const tight = (await pool.query('SELECT attempt_count,dispatch_started_at FROM actions WHERE action_id=$1', [left])).rows[0]
  assert(tight.attempt_count === 0 && !tight.dispatch_started_at, 'marker_absent')

  stage('address_delayed_stop')
  const race = (await start('matrix-2-en-b', secret + '-race', addressServer)).conversation_id
  const late = message(race, fields + '444444', addressServer)
  await Promise.race([waiting.promise, late.then(() => assert.fail('Expected delayed lookup'))])
  assert.equal(await message(race, 'STOP', addressServer), '')
  release.resolve()
  assert.equal(await late, '')
  assert.equal(posts, 1)

  stage('address_confirmation_recheck')
  let lookups = 0
  let mutations = 0
  const recheck = createAddressClient(async (url, init) => {
    if (init?.method !== 'GET') mutations++
    const pincode = String(url).slice(-6)
    return Response.json({ pincode, serviceable: ++lookups !== 2 })
  }, createTmsReliability())
  const recheckApp = createApp(undefined, { enabled: true, service: conversationService(store, reader, undefined, recheck) })
  const recheckId = (await start('matrix-2-en-recheck', secret + '-recheck', recheckApp)).conversation_id
  const retry = (text: string) => message(recheckId, text, recheckApp)
  const initial = (await retry(fields + '222222')).match(/Confirm #\d+/)?.[0]
  assert(initial)
  assert.match(await retry(initial), /another PIN/)
  await retry(initial)
  assert.match(await retry('222222'), /another PIN/)
  assert.equal(lookups, 2)
  const replacement = await retry('333333')
  assert.match(replacement, /Testville.*333333/s)
  assert(!replacement.includes(initial))
  await retry(initial)
  assert.equal(lookups, 3)
  assert.equal(mutations, 0)

  stage('address_edit_race')
  for (const control of ['edit', 'takeover', 'identity']) {
    const started = gate()
    const resume = gate()
    let requests = 0
    const fake = createAddressClient(async (_, init) => {
      assert.equal(init?.method, 'GET')
      if (++requests === 1) {
        started.resolve()
        await resume.promise
      }
      return Response.json({ pincode: '222222', serviceable: true })
    }, createTmsReliability())
    const server = createApp(undefined, { enabled: true, service: conversationService(store, reader, undefined, fake) })
    const token = (await start('matrix-2-en-' + control, secret + '-edit', server)).conversation_id
    const ref = await sessions.resume(token)
    assert(ref)
    const delayed = message(token, fields + '222222', server)
    await Promise.race([started.promise, delayed.then(() => assert.fail('Lookup missing'))])
    if (control === 'edit') assert.match(await message(token, 'City: Newtown', server), /Newtown/)
    if (control === 'takeover') await locked(store, ref, (client, row) => takeOver(client, row, null))
    if (control === 'identity') await pool.query('UPDATE ndr_events SET customer_ref=$1 WHERE tenant_id=$2 AND ndr_id=$3',
      [config.digest('customer', 'different'), ref.tenant, 'fixture-matrix-2-en-identity'])
    resume.resolve()
    assert.equal(await delayed, '')
    assert.equal(requests, control === 'edit' ? 2 : 1)
    const saved = await loadProposal(store, ref)
    assert.equal(saved?.status === 'presented', control === 'edit')
    assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [ref.id])).rowCount, 0)
  }

  stage('address_failure_paths')
  const key = secret + '-queue'
  const queuedAddresses = []
  for (const mode of ['reject', 'lost', 'quota', 'grant', 'lease', 'beforeRead', 'observed']) {
    stage('address_' + mode)
    const awb = 'matrix-2-en-' + mode
    let reads = 0
    let writes = 0
    let deny = false
    let observedAddress: unknown
    const delayMs = mode === 'quota' ? 90000 : mode === 'grant' ? 3000 : 1
    const reliability = createTmsReliability({ sleep: async () => true, limiter: {
      tryAcquire: () => deny ? { kind: 'deferred', delayMs, source: 'upstream' } : { kind: 'admitted' },
      imposeCooldown() {},
    } })
    let injected = false
    if (mode === 'beforeRead') {
      const read = reliability.readShipment
      reliability.readShipment = (request, credential, shipment, options) =>
        read(request, credential, shipment, { ...options, beforeRead: async () => {
          assert(await options?.beforeRead?.())
          injected = true
          throw Error('Synthetic authorization read failure')
        } })
    }
    const fake = createAddressClient(async (url, init) => {
      assert(new Headers(init?.headers).get('authorization') === 'Bearer ' + key)
      if (init?.method === 'GET') {
        if (mode === 'observed' && new URL(String(url)).pathname === '/v1/shipments/' + awb)
          return Response.json({ awb, address: observedAddress, status: 'synthetic_unknown' })
        reads++
        if (reads >= 2 && reads <= 4) return new Response(null, { status: 503 })
        deny = reads >= 5 && !['reject', 'lost', 'beforeRead', 'observed'].includes(mode)
        return Response.json({ pincode: '222222', serviceable: true })
      }
      writes++
      assert.equal(new URL(String(url)).pathname, '/v1/shipments/' + awb + '/address')
      if (mode === 'lost' || mode === 'beforeRead') throw Error('Synthetic lost response')
      if (mode === 'observed') {
        observedAddress = JSON.parse(String(init?.body))
        return Response.json({ awb, address: observedAddress, status: 'synthetic_unknown' })
      }
      return new Response(null, { status: 422 })
    }, reliability)
    const server = createApp(undefined, { enabled: true, service: conversationService(store, reader, undefined, fake) })
    const token = (await start(awb, key, server)).conversation_id
    const ref = await sessions.resume(token)
    assert(ref)
    for (const part of ['PIN: 012345', 'Line: OTP 1234', '12 Test Lane', 'Fixture Gate', 'Testville'])
      await message(token, part, server)
    assert.equal(reads, 0)
    const prompt = await message(token, '222222', server)
    const marker = prompt.match(/Confirm #\d+/)?.[0]
    assert(marker)
    assert.match(await message(token, marker, server), /unavailable/)
    assert.equal(reads, 4)
    assert.equal(writes, 0)
    if (mode === 'beforeRead') {
      assert.match(await message(token, marker, server), /unverified/)
      assert(injected)
      assert.match(await message(token, marker, server), /unverified/)
      const marked = await pool.query(`SELECT 1 FROM actions WHERE conversation_id=$1 AND state='processing'
        AND dispatch_started_at IS NOT NULL AND attempt_count=1`, [ref.id])
      assert.equal(marked.rowCount, 1)
      assert.equal(writes, 1)
      continue
    }
    const response = await message(token, marker, server)
    assert.match(response, mode === 'reject' ? /rejected/ : /unverified/)
    const action = (await pool.query('SELECT action_id,state,attempt_count FROM actions WHERE conversation_id=$1', [ref.id])).rows[0]
    assert.equal(action.state, mode === 'reject' ? 'failed' : ['lost', 'observed'].includes(mode) ? 'uncertain' : 'pending')
    assert.equal(action.attempt_count, deny ? 0 : 1)
    if (mode === 'reject') assert((await sessions.load(ref))?.actionVersion === null, 'clear_rejected')
    if (deny) {
      const deferred = (await pool.query(`SELECT round(extract(epoch FROM (next_retry_at-updated_at))*1000)::int AS delay,
        EXISTS (SELECT FROM timeline_events e WHERE e.tenant_id=a.tenant_id AND e.action_id=a.action_id
          AND e.event_type='action_quota_deferred') AS recorded FROM actions a WHERE action_id=$1`, [action.action_id])).rows[0]
      assert(deferred.delay === (mode === 'quota' ? 60000 : mode === 'grant' ? 3000 : 1000), 'backoff_' + mode)
      assert(deferred.recorded, 'timeline_' + mode)
      queuedAddresses.push({ ref, action: String(action.action_id) })
    }
    if (mode === 'lost' || mode === 'observed') {
      assert.equal((await sessions.load(ref))?.state, 'needs_review')
      assert.match(await message(token, marker, server), /unverified/)
    }
    assert.equal(writes, deny ? 0 : 1)
    const timeline = JSON.stringify(await sessions.timeline(ref, 'fixture-' + awb))
    assert(![key, 'Test Lane', 'Fixture Gate', '222222', '9898989898', token].some(value => timeline.includes(value)))
  }
  stage('address_exact_claim')
  const [untouched, wrongGrant, stale] = queuedAddresses
  assert(untouched && wrongGrant && stale)
  const scoped = { ...store, budget: turnBudget() }
  const target = { action: wrongGrant.action, id: wrongGrant.ref.id, kind: 'address_update' as const }
  assert.equal(await claimAction(scoped, untouched.ref, { ...target, id: untouched.ref.id }), null)
  const otherToken = (await start('matrix-2-en-grant', secret + '-collision')).conversation_id
  const collision = await sessions.resume(otherToken)
  assert(collision)
  assert.equal(await claimAction(scoped, collision, target), null)
  assert.equal(await claimAction(scoped, wrongGrant.ref, target), null)
  const delay = await pool.query(`SELECT ceil(extract(epoch FROM (max(next_retry_at)-clock_timestamp()))*1000)::int AS ms
    FROM actions WHERE action_id IN ($1,$2)`, [wrongGrant.action, stale.action])
  if (delay.rows[0].ms > 0) await new Promise(resolve => setTimeout(resolve, delay.rows[0].ms))
  scoped.budget = turnBudget()
  const claim = await claimAction(scoped, wrongGrant.ref, target)
  assert(claim && claim.action === wrongGrant.action)
  assert.equal(await authorizeDispatch(scoped, { ...claim, credentialConversationId: untouched.ref.id }, key), null)
  const staleClaim = await claimAction(scoped, stale.ref, { ...target, id: stale.ref.id, action: stale.action })
  assert(staleClaim)
  await pool.query('UPDATE actions SET lease_expires_at=now() WHERE action_id=$1', [stale.action])
  assert.equal(await authorizeDispatch(scoped, staleClaim, key), null)
  const renewed = await claimAction(scoped, stale.ref, { ...target, id: stale.ref.id, action: stale.action })
  assert(renewed && await authorizeDispatch(scoped, renewed, key))
  await pool.query('UPDATE actions SET lease_expires_at=now() WHERE action_id=$1', [stale.action])
  await recoverActions(store, stale.ref)
  assert.equal((await sessions.load(stale.ref))?.state, 'needs_review')
  assert.equal((await pool.query('SELECT state FROM actions WHERE action_id=$1', [untouched.action])).rows[0].state, 'pending')

  stage('eval_start')
  for (const [awb, key, status] of [
    ['001', 'rejected', 401], ['wrong', secret, 502], ['ambiguous', secret, 409], ['unsupported', secret, 409], ['closed', secret, 409],
  ] as const) await post(app, path, { awb, tms_api_key: key }, status)
  const limited = await app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ awb: 'limited', tms_api_key: secret + '-limited' }),
  })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '90')
  assert.deepEqual(await limited.json(), { error: 'rate_limit' })
  await missing('x'.repeat(43))
  stage('eval_duplicate')
  // Race fresh tenant inserts across both unique keys, not just repeated NDRs on a bound tenant.
  for (let i = 0; i < 10; i++) {
    const awb = 'duplicate-' + i
    const pair = await Promise.all([start(awb, secret + i), start(awb, secret + i, appFor(second))])
    assert.deepEqual(pair[0], pair[1])
  }
  const [a, b] = await Promise.all([start('0001'), start('0001', secret, appFor(second))])
  assert.deepEqual(a, b)
  assert.equal(a.messages.length, 1)
  const id = a.conversation_id
  const ref = await sessions.resume(id)
  assert(ref)
  assert.equal((await sessions.messages(ref)).length, 1)
  stage('eval_isolation')
  const other = await start('0001', 'second-test-key')
  const otherRef = await sessions.resume(other.conversation_id)
  assert(otherRef && otherRef.tenant !== ref.tenant)
  const demo = await sessions.start(reader, { scope: 'demo', tenant: 'eval-demo', apiKey: secret, awb: '0001' })
  assert(demo && !demo.token)
  await missing(demo.id)
  assert.equal(await sessions.load({ ...ref, scope: 'demo' }), null)
  assert.equal(await sessions.load({ ...ref, tenant: otherRef.tenant }), null)

  stage('eval_correction')
  assert.match(await message(id, 'Tomorrow'), /slot/)
  const rebuilt = appFor(second)
  assert.match(await message(id, 'morning', rebuilt), /2026-12-25.*morning/)
  assert.equal((await start('0001')).messages.length, 0)
  assert.match(await message(id, 'evening instead'), /2026-12-25.*evening/)
  const corrected = await loadProposal(store, ref)
  assert(corrected?.corrected && corrected.status === 'presented')
  for (const text of ['please confirm 2026-12-25 morning', 'yes', privateText,
    'पता नहीं', 'मुझे पता नहीं', 'can I change my address?', 'is prepaid available?', 'what if I refuse?',
    'do not change address', "don't refuse delivery", '2026-12-25 evening?']) {
    assert.match(await message(id, text), /confirm.*evening/)
    assert.deepEqual(await loadProposal(store, ref), corrected)
  }
  for (const text of ['please confirm 2026-12-25 evening', 'yes, 2026-12-25 evening']) {
    assert.match(await message(id, text, rebuilt), /unavailable/)
    assert.deepEqual(await loadProposal(store, ref), corrected)
  }
  assert.equal((await sessions.load(ref))?.state, 'awaiting_confirmation')
  assert.equal((await loadProposal(store, ref))?.status, 'presented')
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [ref.id])).rowCount, 0)
  const tamil = await start('tamil', secret + '-tamil')
  assert.match(tamil.messages[0]?.text ?? '', /\p{Script=Tamil}/u)
  assert.match(await message(tamil.conversation_id, 'நாளை காலை', rebuilt), /2026-12-25.*காலை/u)
  assert.match(await message(tamil.conversation_id, 'OK'), /\p{Script=Tamil}/u)
  assert(!JSON.stringify(await sessions.timeline(ref, 'fixture-0001')).includes(privateText))
  assert.equal((await sessions.messages(otherRef)).length, 1)

  stage('eval_multilingual_schedule')
  const noLanguage = await start('no-language', secret + '-no-language')
  assert.equal(noLanguage.messages[0]?.text, 'English, Hinglish, हिंदी, தமிழ்?')
  assert.match(await message(noLanguage.conversation_id, 'தமிழ்: நாளை மாலை'), /2026-12-25.*மாலை/u)
  assert.match(await message(noLanguage.conversation_id, 'OK', rebuilt), /\p{Script=Tamil}/u)
  assert.match(await message(noLanguage.conversation_id, 'English', rebuilt), /confirm.*evening/u)

  const modes = [
    ['en', 'tomorrow morning', 'yes', /booked/],
    ['hinglish', 'aane wala kal subah', 'haan', /book ho gayi/],
    ['hi', 'आने वाला कल सुबह', 'हाँ', /बुक हो गई/u],
    ['ta', 'நாளை காலை', 'ஆம்', /முன்பதிவு செய்யப்பட்டுள்ளது/u],
  ] as const
  for (const [index, reason] of openingReasons.entries()) {
    for (const [language, request, yes, receipt] of modes) {
      stage(`eval_multilingual_schedule_${index}_${language}`)
      const awb = `matrix-${index}-${language}`
      const credential = secret + '-' + awb
      const effects: string[] = []
      const writer = createReattemptClient({
        reliability: createTmsReliability(),
        evidence: sandboxEvidence,
        fetch: async (input, init) => {
          assert.equal(new Headers(init?.headers).get('authorization') === 'Bearer ' + credential, true)
          const url = new URL(String(input))
          if (init?.method === 'POST') {
            assert.equal(url.pathname === '/v1/shipments/' + awb + '/reattempt', true)
            const body = JSON.parse(String(init.body))
            assert.equal(body.date, '2026-12-25')
            assert.equal(body.slot, 'morning')
            effects.push(body.slot)
            return Response.json({ awb, status: 'success' })
          }
          assert.equal(url.pathname === '/v1/shipments/' + awb, true)
          return Response.json({ awb, status: 'open', timeline: effects.map(() => ({ event: 'reattempt_scheduled' })) })
        },
      })
      const server = appFor(pool, writer)
      const restart = appFor(second, writer)
      const started = await start(awb, credential, server)
      const token = started.conversation_id
      const ref = await sessions.resume(token)
      assert(ref)
      const greeting = started.messages[0]?.text ?? ''
      assert.match(greeting, [
        /couldn't complete|Delivery nahi ho payi|पूरी नहीं हो पाई|செய்ய முடியவில்லை/u,
        /later delivery|baad mein|बाद में|பிறகு/u, /street|landmark|सड़क|தெரு/u,
        /refuse|mana karna|मना|மறுக்க/u, /prepaid|प्रीपेड|முன்பணம்/iu,
      ][index]!)
      if (language === 'ta') assert.match(greeting, /\p{Script=Tamil}/u)
      if (language === 'hi') assert.match(greeting, /\p{Script=Devanagari}/u)
      if (language === 'hinglish') assert.match(greeting, /(?:chahiye|hain|batayein|chahenge)/)
      assert.deepEqual(await start(awb, credential, restart), started)
      const proposal = await message(token, request, restart)
      assert.equal(effects.length, 0)
      const bookable = reattemptReasons.some(allowed => allowed === reason)
      if (bookable) assert.match(proposal, /2026-12-25/)
      else assert.equal(await loadProposal(store, ref), null)
      if (reason === 'FUTURE_DELIVERY_REQUESTED') {
        await message(token, 'confirm 2026-12-25 evening', restart)
        assert.equal(effects.length, 0)
        assert.equal((await pool.query('SELECT 1 FROM actions WHERE tenant_id=$1 AND conversation_id=$2',
          [ref.tenant, ref.id])).rowCount, 0)
      }
      const result = await message(token, yes, server)
      if (bookable) {
        assert.match(result, receipt)
        assert.equal(await message(token, yes, restart), result)
        assert.equal(await message(token, 'booking status', restart), result)
      } else {
        assert.doesNotMatch(result, receipt)
      }
      const actions = await pool.query(
        `SELECT payload_version,state,attempt_count FROM actions WHERE tenant_id=$1 AND conversation_id=$2`,
        [ref.tenant, ref.id],
      )
      assert.deepEqual(actions.rows, bookable ? [{ payload_version: 1, state: 'succeeded', attempt_count: 1 }] : [])
      assert.equal(effects.length, bookable ? 1 : 0)
    }
  }

  stage('eval_cod_competing_action')
  for (const state of ['pending', 'processing', 'uncertain', 'blocked']) {
    const cod = await start('matrix-4-en', secret + '-competing-' + state)
    const target = await sessions.resume(cod.conversation_id)
    assert(target)
    const initial = await sessions.load(target)
    assert(initial?.reasonCode === 'COD_NOT_READY')
    const prepaid = await saveProposal(store, target, {
      version: initial.version, change: { kind: 'prepaid' }, prompt: 'Synthetic competing payment proposal',
    })
    const ready = await sessions.load(target)
    assert(prepaid?.presented && ready)
    const competing = await confirmProposal(store, target, {
      version: ready.version, proposal: prepaid.version, decision: 'confirm',
    })
    assert(competing)
    if (state !== 'pending') {
      await pool.query(`UPDATE actions SET state='processing',lease_token=gen_random_uuid(),
        lease_expires_at=now()+interval '30 seconds' WHERE action_id=$1`, [competing])
    }
    if (state === 'uncertain') {
      await pool.query(`UPDATE actions SET state='uncertain',lease_token=NULL,lease_expires_at=NULL,
        dispatch_started_at=now(),attempt_count=1,outcome_code='unconfirmed' WHERE action_id=$1`, [competing])
    }
    if (state === 'blocked') {
      await pool.query(`UPDATE actions SET state='blocked',lease_token=NULL,lease_expires_at=NULL,
        block_reason='review' WHERE action_id=$1`, [competing])
    }
    // Simulate resumed collection while the prior payment action remains outstanding.
    await pool.query(`UPDATE conversations SET state='collecting',action_version=NULL,version=version+1
      WHERE tenant_id=$1 AND conversation_id=$2`, [target.tenant, target.id])
    await message(cod.conversation_id, 'OK, tomorrow morning')
    const current = await sessions.load(target)
    const appointment = await loadProposal(store, target)
    assert(current?.state === 'awaiting_confirmation' && appointment?.status === 'presented')
    assert.equal(await confirmProposal(store, target, {
      version: current.version, proposal: appointment.version, decision: 'confirm', shipmentReattempt: true,
    }), null)
    assert.deepEqual((await pool.query('SELECT kind,state FROM actions WHERE tenant_id=$1 AND ndr_id=$2',
      [target.tenant, current.ndr])).rows, [{ kind: 'prepaid', state }])
    assert.deepEqual(await loadProposal(store, target), appointment)
  }

  stage('eval_dates')
  for (const date of ['2026-02-30', '2026-12-27', 'in 4 days']) {
    assert.match(await message(id, date), /excluding Sundays/)
    assert.equal((await loadProposal(store, ref))?.status, 'draft')
  }
  assert.match(await message(id, 'today'), /2026-12-24.*evening/)
  now = new Date('2026-12-24T18:30:01Z')
  assert.match(await message(id, 'yes'), /excluding Sundays/)
  const unknown = await start('unknown')
  assert.deepEqual(unknown.messages, [])
  assert.match(await message(unknown.conversation_id, 'afternoon'), /choose today/)
  assert.match(await message(unknown.conversation_id, '2026-12-26'), /2026-12-26.*afternoon/)

  stage('eval_concurrency')
  const responses = await Promise.all([app, rebuilt].map((server, index) =>
    server.request(path + '/' + id + '/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: index ? 'tomorrow morning' : 'today evening' }),
    })))
  assert(responses.some(r => r.status === 200))
  for (const [index, response] of responses.entries()) {
    if (response.status === 409) continue
    assert.equal(response.status, 200)
    const result = turnOutput.parse(await response.json())
    assert.equal(result.messages.length, 1)
    assert(result.messages[0]?.text.includes(index ? 'morning' : 'evening'))
  }

  stage('eval_sql_authorization')
  const guardSession = await start('authorization', secret + '-authorization')
  const guardRef = await sessions.resume(guardSession.conversation_id)
  assert(guardRef)
  await message(guardSession.conversation_id, 'confirm today morning')
  const presented = await loadProposal(store, guardRef)
  assert(presented?.status === 'presented')
  const row = await sessions.load(guardRef)
  assert(row)
  assert.equal(await confirmProposal(store, guardRef, {
    version: row.version, proposal: presented.version + 1, decision: 'confirm', shipmentReattempt: true,
  }), null)
  const action = await confirmProposal(store, guardRef, {
    version: row.version, proposal: presented.version, decision: 'confirm', shipmentReattempt: true,
  })
  assert(action)
  const pending = await sessions.load(guardRef)
  assert(pending?.actionVersion)
  await locked(store, guardRef, async (db) => {
    const testGuard = async (tenant = guardRef.tenant, version = presented.version) => (await db.query(
      `SELECT reattempt_authorized($1,$2,$3,$4,$5,'action_pending') AS permitted`,
      [tenant, row.ndr, row.id, version, pending.actionVersion],
    )).rows[0]?.permitted
    assert.equal(await testGuard(), true)
    assert.equal(await testGuard(otherRef.tenant), false)
    assert.equal(await testGuard(guardRef.tenant, presented.version + 1), false)
    for (const reason of [...openingReasons, 'OTHER']) {
      await db.query('UPDATE ndr_events SET reason_code=$3 WHERE tenant_id=$1 AND ndr_id=$2', [row.tenant, row.ndr, reason])
      assert.equal(await testGuard(), reattemptReasons.some(allowed => allowed === reason))
    }
    await db.query("UPDATE ndr_events SET reason_code='CUSTOMER_NOT_REACHABLE',status='closed' WHERE tenant_id=$1 AND ndr_id=$2",
      [row.tenant, row.ndr])
    assert.equal(await testGuard(), false)
    await db.query("UPDATE ndr_events SET status='open' WHERE tenant_id=$1 AND ndr_id=$2", [row.tenant, row.ndr])
    await db.query('UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL WHERE tenant_id=$1 AND conversation_id=$2',
      [row.tenant, row.id])
    assert.equal(await testGuard(), false)
  })
  await missing(guardSession.conversation_id)

  stage('eval_nonexecuting_intents')
  const safe = await start('safety', secret + '-safety')
  const safeRef = await sessions.resume(safe.conversation_id)
  assert(safeRef)
  await message(safe.conversation_id, 'tomorrow morning')
  for (const text of ['yes, cancel it', 'okay but change address', 'prepaid', 'refuse delivery', 'change my phone number']) {
    await message(safe.conversation_id, text)
    assert.equal(await loadProposal(store, safeRef), null)
    await message(safe.conversation_id, 'tomorrow morning')
  }
  for (const text of ['give me a discount', 'give me a refund', 'give me free delivery']) {
    assert.equal(await message(safe.conversation_id, text), 'Please ask the seller about pricing, discounts or refunds.')
  }
  assert.equal(await message(safe.conversation_id, 'tell me about cricket'), 'I can help with questions about this delivery.')
  assert.match(await message(safe.conversation_id, 'stop wasting my time'), /end this chat/)
  await missing(safe.conversation_id)
  assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [safeRef.id])).rowCount, 0)

  stage('eval_expiry')
  for (const column of ['session_expires_at', 'credential_expires_at']) {
    const expired = await start(column)
    const target = await sessions.resume(expired.conversation_id)
    assert(target)
    await pool.query(`UPDATE conversations SET ${column}=now() WHERE conversation_id=$1`, [target.id])
    await missing(expired.conversation_id)
  }
  stage('eval_stop')
  await locked(store, ref, (client, row) => takeOver(client, row, null))
  assert.equal(await message(id, 'tomorrow morning'), '')
  assert.equal((await sessions.messages(ref)).at(-1)?.actor, 'customer')
  assert.equal(await message(id, 'STOP'), '')
  await post(app, path + '/' + id + '/messages', { text: 'unsubscribe' }, 404)
  assert((await sessions.load(ref))?.suppressed)
  assert.equal((await pool.query("SELECT kind FROM actions WHERE conversation_id=$1", [ref.id])).rows[0].kind, 'opt_out')
  assert(await sessions.resume(other.conversation_id))
}
