import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { schedulingCases, syntheticClock } from '../scripts/gemini-verify.ts'
import { createApp } from '../server/app.ts'
import { responseCopy } from '../server/conversation-copy.ts'
import { conversationService } from '../server/conversation.ts'
import { createGeminiInterpreter, type InterpretationClient } from '../server/gemini.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { loadProposal } from '../server/persistence/proposals.ts'
import type { Config } from '../server/persistence/protection.ts'
import { locked, type Ref } from '../server/persistence/records.ts'
import { createTmsClient, type TmsClient } from '../server/tms/client.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { startOutput, turnOutput } from '../shared/contracts.ts'

const fixtureKey = 'synthetic-gemini-tms-key'
const otherKey = 'synthetic-gemini-other-key'
const modelKey = 'synthetic-only-provider-key'
const domesticPhone = '9000000001'
const path = '/api/eval/conversations'

function gate() {
  let open!: () => void
  const reached = new Promise<void>(resolve => { open = resolve })
  return { reached, open }
}

function suggestion(topic: string) {
  return Response.json({ candidates: [{ finishReason: 'STOP', content: {
    parts: [{ text: JSON.stringify({ topic }) }],
  } }] })
}

export async function geminiChecks(pool: Pool, second: Pool, config: Config, stage: (s: string) => void) {
  let now = syntheticClock
  const store = { pool, config, businessClock: () => now }
  const sessions = conversations(pool, config)
  const domesticReader = createTmsClient({
    reliability: createTmsReliability(),
    fetch: async (_url, init) => {
      const authorized = new Headers(init?.headers).get('authorization') === 'Bearer ' + fixtureKey
      return Response.json({ data: authorized ? [{
        awb: 'my-fixture-en', ndr_id: 'gemini-my-fixture-en', brand: 'synthetic', status: 'open',
        attempted_at: '2026-12-24T00:00:00Z', reason_code: 'CUSTOMER_NOT_REACHABLE',
        customer: { phone: domesticPhone, preferred_language: 'en' },
      }] : [], next_page: null })
    },
  })
  const reader: TmsClient = {
    async lookupNdr(input) {
      const { apiKey, awb, identity } = input
      if (awb === 'my-fixture-en') return domesticReader.lookupNdr(input)
      if (awb.startsWith('other-') !== (apiKey === otherKey)) return { kind: 'not_found' }
      return { kind: 'found', ndr: {
        awb, ndrId: 'gemini-' + awb, brand: 'synthetic', status: 'open', attemptedAt: '2026-12-24T00:00:00Z',
        reasonCode: awb.startsWith('address-') ? 'ADDRESS_ISSUE' : 'CUSTOMER_NOT_REACHABLE',
        preferredLanguage: awb.split('-').at(-1) ?? null,
      }, customerRef: identity?.config.digest('customer', identity.tenant, awb) }
    },
  }
  const effects: string[] = []
  const writer = createReattemptClient({
    evidence: sandboxEvidence, reliability: createTmsReliability(), fetch: async (url, init) => {
      const awb = new URL(String(url)).pathname.split('/')[3]!
      if (init?.method === 'POST') {
        effects.push(awb)
        return Response.json({ awb, status: 'success' })
      }
      return Response.json({ awb, status: 'open',
        timeline: effects.filter(item => item === awb).map(() => ({ event: 'reattempt_scheduled' })),
      })
    },
  })
  function appFor(db: Pool, interpreter?: InterpretationClient) {
    return createApp(undefined, { enabled: true,
      service: conversationService({ ...store, pool: db }, reader, writer, undefined, undefined, interpreter),
    })
  }
  const deterministicApp = appFor(second)
  async function post(app: ReturnType<typeof createApp>, url: string, body: unknown, status: number) {
    const response = await app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(response.status, status)
    const text = await response.text()
    assert(![modelKey, fixtureKey, otherKey, domesticPhone].some(value => text.includes(value)))
    return JSON.parse(text) as unknown
  }
  async function start(app: ReturnType<typeof createApp>, awb: string, key = fixtureKey) {
    const data = startOutput.parse(await post(app, path, { awb, tms_api_key: key }, 200))
    const ref = await sessions.resume(data.conversation_id)
    assert(ref)
    return { ...data, ref }
  }
  async function turn(app: ReturnType<typeof createApp>, token: string, text: string) {
    return turnOutput.parse(await post(app, path + '/' + token + '/messages', { text }, 200))
  }
  async function actions(ref: Ref) {
    return (await pool.query("SELECT state FROM actions WHERE tenant_id=$1 AND conversation_id=$2 AND kind<>'opt_out'",
      [ref.tenant, ref.id])).rows
  }
  async function inboundCount(ref: Ref) {
    return (await pool.query("SELECT FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND actor='customer'",
      [ref.tenant, ref.id])).rowCount
  }

  let returnedTopic = 'slot'
  const requests: string[] = []
  const interpreter = createGeminiInterpreter({ GEMINI_ENABLED: 'true', GEMINI_API_KEY: modelKey }, async (_url, init) => {
    requests.push(String(init?.body))
    return suggestion(returnedTopic)
  })!
  const assistedApp = appFor(pool, interpreter)
  stage('gemini_multilingual_clarification')
  for (const [index, sample] of schedulingCases.entries()) {
    returnedTopic = sample.topic
    const first = await start(deterministicApp, 'local-' + index + '-' + sample.language)
    const secondCase = await start(assistedApp, 'assisted-' + index + '-' + sample.language)
    const local = await turn(deterministicApp, first.conversation_id, sample.text)
    const assisted = await turn(assistedApp, secondCase.conversation_id, sample.text)
    const copy = responseCopy(sample.language)
    assert.deepEqual(local.messages, [{ text: copy.date }])
    assert.deepEqual(assisted.messages, [{ text: copy[sample.topic] }])
    assert.equal(await inboundCount(secondCase.ref), 1)
    assert.equal(await loadProposal(store, secondCase.ref), null)
    assert.deepEqual(await actions(secondCase.ref), [])
  }
  assert.equal(requests.length, schedulingCases.length)
  assert.equal(effects.length, 0)

  stage('gemini_regression_and_tenant_isolation')
  const mine = await start(assistedApp, 'my-fixture-en')
  assert.equal((await sessions.load(mine.ref))?.identified, true)
  const other = await start(assistedApp, 'other-fixture-en', otherKey)
  assert.notEqual(mine.ref.tenant, other.ref.tenant)
  await post(assistedApp, path, { awb: 'my-fixture-en', tms_api_key: otherKey }, 404)
  await post(assistedApp, path, { awb: 'other-fixture-en', tms_api_key: fixtureKey }, 404)
  assert.deepEqual(await actions(other.ref), [])
  returnedTopic = 'slot'
  const sample = schedulingCases[0].text
  await turn(assistedApp, mine.conversation_id, sample)
  await turn(assistedApp, mine.conversation_id, 'confirm tomorrow morning')
  assert.equal(effects.length, 0)
  assert.deepEqual(await actions(mine.ref), [])
  await turn(assistedApp, mine.conversation_id, 'tomorrow morning')
  // A question about alternatives during an active proposal bypasses Gemini.
  await turn(assistedApp, mine.conversation_id, sample + '?')
  assert.equal(requests.length, schedulingCases.length + 1)
  await turn(assistedApp, mine.conversation_id, 'confirm 2026-12-26 morning')
  await turn(assistedApp, mine.conversation_id, 'confirm 2026-12-26 morning')
  assert.deepEqual(effects, ['my-fixture-en'])
  assert.equal((await actions(mine.ref)).length, 1)
  assert.equal((await actions(mine.ref))[0]?.state, 'succeeded')

  const address = await start(assistedApp, 'address-fixture-en')
  await turn(assistedApp, address.conversation_id, sample)
  await turn(assistedApp, address.conversation_id, 'Line: 17 Synthetic Lane; Landmark: Synthetic Gate; City: Syntheticville; PIN: 123456')
  const privacy = await start(assistedApp, 'privacy-en')
  await turn(assistedApp, privacy.conversation_id, sample + ' NameSentinel +44 7700 900123 AWB-SENTINEL')
  await turn(assistedApp, privacy.conversation_id, 'STOP')
  assert.equal(requests.length, schedulingCases.length + 1)
  assert(!requests.some(body => [mine.conversation_id, mine.ref.tenant, mine.ref.id, 'my-fixture-en',
    'NameSentinel', 'AWB-SENTINEL', modelKey, domesticPhone].some(value => body.includes(value))))

  stage('gemini_provider_failure_fallback')
  const unavailable = appFor(pool, createGeminiInterpreter({ GEMINI_ENABLED: 'true', GEMINI_API_KEY: modelKey },
    async () => new Response('PRIVATE', { status: 503 })))
  const fallback = await start(unavailable, 'fallback-en')
  assert.deepEqual((await turn(unavailable, fallback.conversation_id, sample)).messages,
    [{ text: responseCopy('en').date }])
  assert.deepEqual(await actions(fallback.ref), [])

  for (const race of ['correction', 'takeover', 'stop', 'midnight'] as const) {
    stage('gemini_stale_' + race)
    const started = gate()
    const release = gate()
    let inferenceSignal: AbortSignal | null | undefined
    const delayedApp = appFor(pool, createGeminiInterpreter({ GEMINI_ENABLED: 'true', GEMINI_API_KEY: modelKey },
      async (_url, init) => {
        inferenceSignal = init?.signal
        started.open()
        await release.reached
        return suggestion('slot')
      }))
    const { conversation_id: token, ref } = await start(delayedApp, race + '-en')
    const pending = delayedApp.request(path + '/' + token + '/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: sample }),
    })
    try {
      const signal = AbortSignal.timeout(1000)
      await Promise.race([started.reached, new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('Inference fixture did not start')), { once: true }))])
      assert.equal(await inboundCount(ref), 0)
      if (race === 'correction') {
        await turn(deterministicApp, token, 'tomorrow morning')
        await turn(deterministicApp, token, 'make it tomorrow evening')
      }
      if (race === 'takeover') await locked({ ...store, pool: second }, ref, (db, row) => takeOver(db, row, null))
      if (race === 'stop') assert.deepEqual(await turn(deterministicApp, token, 'STOP'), { messages: [] })
      if (race === 'midnight') now = new Date('2026-12-25T18:30:00Z')
      assert.equal(inferenceSignal?.aborted, false)
    } finally {
      release.open()
    }
    const reply = await pending
    assert.equal(reply.status, race === 'stop' ? 404 : race === 'midnight' ? 200 : 409)
    if (race === 'midnight') {
      assert.deepEqual(turnOutput.parse(await reply.json()).messages, [{ text: responseCopy('en').date }])
      now = syntheticClock
    }
    if (race === 'correction') {
      assert.equal(await inboundCount(ref), 2)
      const proposal = await loadProposal(store, ref)
      assert.equal(proposal?.status, 'presented')
      assert.deepEqual(proposal?.value, { kind: 'reattempt', date: '2026-12-26', slot: 'evening' })
      await turn(delayedApp, token, 'confirm 2026-12-26 morning')
    } else {
      assert.equal(await inboundCount(ref), race === 'takeover' ? 0 : 1)
    }
    assert.deepEqual(await actions(ref), [])
    assert.deepEqual(effects, ['my-fixture-en'])
  }
}
