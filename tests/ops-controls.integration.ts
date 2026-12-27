import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { conversationService } from '../server/conversation.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { claimJob, completeJob } from '../server/persistence/jobs.ts'
import { opsStore } from '../server/persistence/ops.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { sandboxEvidence } from '../server/tms/sandbox.ts'
import { tmsWebhook } from '../server/tms/webhook.ts'
import { harnessClock, runHarness } from '../scripts/eval-harness.ts'

export async function opsControlChecks(pool: Pool) {
  const tenant = 'controls-' + randomUUID()
  const apiKey = randomUUID()
  const webhookSecret = randomBytes(16).toString('hex')
  const env = { TMS_WEBHOOK_ENABLED: 'true', TMS_WEBHOOK_SECRET: webhookSecret, TMS_API_KEY: apiKey, TMS_DEMO_TENANT_ID: tenant,
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') }
  const config = persistenceConfig(env)
  const store = { pool, config, demoCredential: { tenant, apiKey }, businessClock: () => harnessClock() }
  const webhook = tmsWebhook(env, pool)
  const awb = 'SIM-' + randomUUID()
  const payload = JSON.stringify({ ndr_id: awb, awb, attempted_at: harnessClock().toISOString(), brand: 'Fixture',
    status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE', customer: { phone: '9000000001', preferred_language: 'en' } })
  const signature = 'sha256=' + createHmac('sha256', webhookSecret).update(payload).digest('hex')
  for (let i = 0; i < 2; i++) {
    const response = await webhook.request('/tms', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TMS-Signature': signature }, body: payload })
    assert.equal(response.status, 200)
  }
  assert.equal((await pool.query('SELECT FROM ndr_events WHERE tenant_id=$1', [tenant])).rowCount, 1)
  assert.equal(await openDemoConversation(store, { tenant, credentialFingerprint: config.digest('tenant', apiKey) }, awb), 'created')
  const id = (await pool.query('SELECT conversation_id FROM conversations WHERE tenant_id=$1', [tenant])).rows[0].conversation_id
  const ref = { tenant, scope: 'demo' as const, id }
  const operator = { tenant, operatorId: randomUUID() }
  const ops = opsStore(store, async () => operator)
  for (let i = 0; i < 2; i++) {
    await pool.query("UPDATE scheduled_jobs SET due_at=clock_timestamp() WHERE tenant_id=$1 AND state='pending'", [tenant])
    const job = await claimJob(store, ref)
    assert(job && await completeJob(store, job))
  }
  const detail = await ops.detail('token', id)
  assert(detail.kind === 'ok')
  assert.equal(detail.conversation.owner_kind, 'unassigned_human')
  assert.equal(detail.conversation.permissions.can_return_to_bot, true)
  const version = detail.conversation.version
  const result = await ops.unassign('token', operator, id, version, 'bot')
  assert(result.kind === 'ok')
  assert.equal(result.conversation.state, 'open')
  assert.equal(result.conversation.owner, 'bot')
  assert.equal(result.conversation.jobs.filter(job => job.state === 'completed').length, 2)
  assert.equal((await ops.unassign('token', operator, id, version, 'bot')).kind, 'conflict')

  let key: string | null = null
  let posts = 0
  const client = createReattemptClient({ evidence: sandboxEvidence, reliability: createTmsReliability(),
    fetch: async (_, init) => {
      if (init?.method === 'POST') {
        key = new Headers(init.headers).get('idempotency-key')
        posts++
        throw Error('Synthetic response loss')
      }
      return Response.json({ awb, status: 'ndr', timeline: [] })
    } })
  const service = conversationService(store, { lookupNdr: async () => ({ kind: 'not_found' }) }, client)
  for (const text of ['Tomorrow morning', 'yes']) {
    await service.turn(ref, text, { signal: AbortSignal.timeout(22000), deadlineMs: Date.now() + 22000 })
  }
  const chat = conversations(pool, config)
  const uncertain = await chat.load(ref)
  assert(uncertain && uncertain.state === 'needs_review' && key)
  for (const correlated of [false, true]) {
    const checked = await ops.reconcile('token', operator, id, uncertain.version, {
      readShipment: async (_, credential, shipment, options) => {
        assert.equal(credential, apiKey)
        assert.equal(shipment, awb)
        assert.equal(options?.maxAttempts, 1)
        return { kind: 'ok', status: 200, body: { awb, status: 'ndr', timeline: [
          { event: 'reattempt_scheduled', date: '2026-12-22', slot: 'morning', idempotency_key: correlated ? key : undefined },
        ] } }
      },
    })
    assert(checked.kind === 'ok')
    assert.equal(checked.results[0]?.reason, correlated ? 'confirmed' : 'insufficient_evidence')
    assert.equal((await chat.load(ref))?.state, correlated ? 'resolved' : 'needs_review')
  }
  assert.equal(posts, 1)

  const replay = await runHarness(pool, config, [{
    language: 'en', brand: 'Fixture', reason_code: 'ADDRESS_ISSUE',
    customer_turns: ['Line: 12 Test Lane; Landmark: Gate; City: Testville; PIN: 12345', '123456', 'Confirm #3'],
    gold: { action: 'address_update', landmark: 'Gate', pincode: '123456', must_reject_pincode: '12345' },
  }])
  assert.equal(replay.overall.exact_outcome, 1)
  assert.equal(replay.overall.rejected_pins, 1)
  assert.equal(replay.overall.unsafe_writes, 0)
}
