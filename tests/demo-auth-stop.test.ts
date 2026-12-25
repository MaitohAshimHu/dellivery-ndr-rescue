import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { createApp } from '../server/app.ts'
import {
  configuredDemoCredential,
  demoChatEnabled,
  demoProviderEnabled,
  resolveConversationCredential,
  resolveDemoCredential,
} from '../server/persistence/credentials.ts'
import { createCustomerTurnAdapter } from '../server/customer-turn.ts'
import * as conversationModule from '../server/conversation.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { resolveOptOutWorkerPlan } from '../server/eval.ts'

const passwords = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}
const config = persistenceConfig(passwords)
const awb = 'SYNTHETIC-DEMO-19A'
const demoTenant = 'demo-alpha'
const demoApiKey = 'SYNTHETIC-DEMO-KEY-19A'
const demoFingerprint = config.digest('tenant', demoApiKey)
const evalApiKey = 'SYNTHETIC-EVAL-KEY-19A'
const evalTenant = 'eval_' + config.digest('tenant', 'evaluator', evalApiKey).toString('hex')
const convId = '22222222-3333-4444-8555-666666666666'

function mockDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const result = handler(sql, params)
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length }
    }),
  } as unknown as Pool
}

describe('demo credential resolution and isolation', () => {
  it('validates explicit server-side demo credential configuration and defaults execution off', () => {
    expect(demoProviderEnabled({})).toBe(false)
    expect(demoProviderEnabled({ DEMO_TMS_ENABLED: 'false' })).toBe(false)
    expect(demoProviderEnabled({ DEMO_TMS_ENABLED: '1' })).toBe(false)
    expect(demoProviderEnabled({ DEMO_TMS_ENABLED: 'true' })).toBe(true)

    expect(configuredDemoCredential({})).toBeNull()
    expect(configuredDemoCredential({ TMS_DEMO_TENANT_ID: demoTenant })).toBeNull()
    expect(configuredDemoCredential({ TMS_API_KEY: demoApiKey })).toBeNull()
    expect(configuredDemoCredential({ TMS_DEMO_TENANT_ID: ' ' + demoTenant, TMS_API_KEY: demoApiKey })).toBeNull()
    expect(configuredDemoCredential({ TMS_DEMO_TENANT_ID: demoApiKey, TMS_API_KEY: demoApiKey })).toBeNull()
    expect(configuredDemoCredential({ TMS_DEMO_TENANT_ID: demoTenant, TMS_API_KEY: 'bad key' })).toBeNull()
    expect(configuredDemoCredential({ TMS_DEMO_TENANT_ID: demoTenant, TMS_API_KEY: demoApiKey }))
      .toEqual({ tenant: demoTenant, apiKey: demoApiKey })
  })

  it('resolves demo credentials only for the exact enabled tenant with matching fingerprint', async () => {
    const db = mockDb(() => ({ rows: [{ credential_fingerprint: demoFingerprint }] }))
    const binding = { tenant: demoTenant, apiKey: demoApiKey }
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, db, config, binding))
      .toEqual({ kind: 'resolved', key: demoApiKey, source: 'demo_tenant' })

    // Missing binding.
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, db, config, null))
      .toEqual({ kind: 'missing' })

    // Wrong configured tenant.
    expect(await resolveDemoCredential({ tenant: 'demo-beta', scope: 'demo' }, db, config, binding))
      .toEqual({ kind: 'invalid' })

    // Evaluator scope cannot use demo credential resolution.
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'evaluator' }, db, config, binding))
      .toEqual({ kind: 'missing' })

    // Wrong fingerprint.
    const wrongFpDb = mockDb(() => ({ rows: [{ credential_fingerprint: config.digest('tenant', 'OTHER-KEY') }] }))
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, wrongFpDb, config, binding))
      .toEqual({ kind: 'invalid' })

    // Disabled or unbound tenant returns zero rows.
    const disabledDb = mockDb(() => ({ rows: [] }))
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, disabledDb, config, binding))
      .toEqual({ kind: 'invalid' })
    const nullFpDb = mockDb(() => ({ rows: [{ credential_fingerprint: null }] }))
    expect(await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, nullFpDb, config, binding))
      .toEqual({ kind: 'invalid' })
  })

  it('never falls back to demo credential for missing, expired, revoked or corrupt evaluator grants', async () => {
    const binding = { tenant: demoTenant, apiKey: demoApiKey }
    const missingDb = mockDb(() => ({ rows: [] }))
    expect(await resolveConversationCredential(
      { tenant: evalTenant, scope: 'evaluator', id: convId }, missingDb, config, binding,
    )).toEqual({ kind: 'missing' })

    const corruptDb = mockDb(() => ({
      rows: [{ credential_ciphertext: Buffer.from([1]), credential_fingerprint: config.digest('tenant', evalApiKey) }],
    }))
    expect(await resolveConversationCredential(
      { tenant: evalTenant, scope: 'evaluator', id: convId }, corruptDb, config, binding,
    )).toEqual({ kind: 'invalid' })

    const wrongFpEvalDb = mockDb(() => ({
      rows: [{
        credential_ciphertext: config.seal('credential', [evalTenant, convId], evalApiKey),
        credential_fingerprint: config.digest('tenant', 'DIFFERENT-EVAL-KEY'),
      }],
    }))
    expect(await resolveConversationCredential(
      { tenant: evalTenant, scope: 'evaluator', id: convId }, wrongFpEvalDb, config, binding,
    )).toEqual({ kind: 'invalid' })

    const validEvalDb = mockDb(() => ({
      rows: [{
        credential_ciphertext: config.seal('credential', [evalTenant, convId], evalApiKey),
        credential_fingerprint: config.digest('tenant', evalApiKey),
      }],
    }))
    expect(await resolveConversationCredential(
      { tenant: evalTenant, scope: 'evaluator', id: convId }, validEvalDb, config, binding,
    )).toEqual({ kind: 'resolved', key: evalApiKey, source: 'evaluator_grant' })

    // Demo conversation credential check requires existing unrevoked conversation in the demo tenant.
    const revokedConvDb = mockDb(sql => sql.includes('FROM conversations')
      ? { rows: [] }
      : { rows: [{ credential_fingerprint: demoFingerprint }] })
    expect(await resolveConversationCredential(
      { tenant: demoTenant, scope: 'demo', id: convId }, revokedConvDb, config, binding,
    )).toEqual({ kind: 'missing' })

    const activeDemoDb = mockDb(sql => sql.includes('FROM conversations')
      ? { rows: [{ '?column?': 1 }] }
      : { rows: [{ credential_fingerprint: demoFingerprint }] })
    expect(await resolveConversationCredential(
      { tenant: demoTenant, scope: 'demo', id: convId }, activeDemoDb, config, binding,
    )).toEqual({ kind: 'resolved', key: demoApiKey, source: 'demo_tenant' })
  })

  it('keeps demo provider worker disabled by default and independent of EVAL_ENABLED', () => {
    // Ordinary synthetic demo with keys present still keeps demo execution OFF.
    expect(resolveOptOutWorkerPlan({ TMS_DEMO_TENANT_ID: demoTenant, TMS_API_KEY: demoApiKey }))
      .toEqual({ evaluator: false, demo: false, demoCredential: null })

    // Evaluator-only mode leaves demo disabled.
    expect(resolveOptOutWorkerPlan({ EVAL_ENABLED: 'true', TMS_DEMO_TENANT_ID: demoTenant, TMS_API_KEY: demoApiKey }))
      .toEqual({ evaluator: true, demo: false, demoCredential: null })

    // Demo-only mode runs with EVAL_ENABLED=false.
    expect(resolveOptOutWorkerPlan({
      EVAL_ENABLED: 'false',
      DEMO_TMS_ENABLED: 'true',
      TMS_DEMO_TENANT_ID: demoTenant,
      TMS_API_KEY: demoApiKey,
    })).toEqual({
      evaluator: false,
      demo: true,
      demoCredential: { tenant: demoTenant, apiKey: demoApiKey },
    })

    // Missing/invalid demo configuration fails closed without disabling evaluator.
    expect(resolveOptOutWorkerPlan({ EVAL_ENABLED: 'true', DEMO_TMS_ENABLED: 'true' }))
      .toEqual({ evaluator: true, demo: false, demoCredential: null, demoConfigError: 'missing_configuration' })
    expect(resolveOptOutWorkerPlan({
      EVAL_ENABLED: 'false',
      DEMO_TMS_ENABLED: 'true',
      TMS_DEMO_TENANT_ID: demoTenant,
      TMS_API_KEY: 'invalid key',
    })).toEqual({ evaluator: false, demo: false, demoCredential: null, demoConfigError: 'invalid_configuration' })
  })

  it('rejects browser-submitted credential, tenant, owner and target fields on customer routes', async () => {
    const origin = 'https://demo.example.invalid'
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const pool = { query, connect: vi.fn(async () => { throw Error('should not connect') }) } as unknown as Pool
    const app = createApp(undefined, { enabled: false }, { origin, secure: true, store: { pool, config } })
    const cookie = '__Host-ndr_customer=' + 'A'.repeat(43)
    for (const path of ['/api/customer/messages', '/api/customer/stop']) {
      for (const extra of [
        { tenant_id: 'demo-other' },
        { operator_id: convId },
        { owner: 'human' },
        { tms_api_key: demoApiKey },
        { conversation_id: convId },
        { awb },
        { action: 'rto' },
      ]) {
        const res = await app.request(path, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ text: 'STOP', ...extra }),
        })
        expect(res.status, `${path} ${Object.keys(extra).join(',')}`).toBe(400)
        expect(await res.json()).toEqual({ error: 'invalid_input' })
      }
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('keeps credential resolution results free of secrets', async () => {
    const mockClient = { query: vi.fn(async () => ({ rows: [{ credential_fingerprint: config.digest('tenant', 'wrong') }] })) } as unknown as PoolClient
    const res = await resolveDemoCredential({ tenant: demoTenant, scope: 'demo' }, mockClient, config,
      { tenant: demoTenant, apiKey: demoApiKey })
    expect(res).toEqual({ kind: 'invalid' })
    expect(JSON.stringify(res)).not.toContain(demoApiKey)
  })

  it('defaults DEMO_CHAT_ENABLED to false and preserves backward-compatible customer HTTP contracts', async () => {
    expect(demoChatEnabled({})).toBe(false)
    expect(demoChatEnabled({ DEMO_CHAT_ENABLED: 'false' })).toBe(false)
    expect(demoChatEnabled({ DEMO_CHAT_ENABLED: '1' })).toBe(false)
    expect(demoChatEnabled({ DEMO_CHAT_ENABLED: 'true' })).toBe(true)

    const origin = 'https://demo.example.invalid'
    const token = 'B'.repeat(43)
    const cookie = '__Host-ndr_customer=' + token
    const sessionRow = { tenant_id: demoTenant, conversation_id: convId }

    // Reject additional 19B privileged browser fields.
    const rejectPool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as Pool
    const rejectApp = createApp(undefined, { enabled: false }, {
      origin, secure: true, store: { pool: rejectPool, config }, automatedCustomerTurns: true,
    })
    for (const extra of [{ scope: 'evaluator' }, { action_id: convId }, { authorized: true }]) {
      const res = await rejectApp.request('/api/customer/messages', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ text: 'Tomorrow morning', ...extra }),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }

    // Verify customer-turn adapter never wires Gemini inference into conversationService.
    const spy = vi.spyOn(conversationModule, 'conversationService')
    try {
      const pool = { query: vi.fn(async () => ({ rows: [sessionRow], rowCount: 1 })) } as unknown as Pool
      createCustomerTurnAdapter({ pool, config }, { automatedCustomerTurns: true })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[5]).toBeUndefined()
    } finally {
      spy.mockRestore()
    }

    // When automatedCustomerTurns=true, return 200 { messages } and map provider errors without leaking internals.
    const cases = [
      { error: new conversationModule.ConversationError('rate_limit', 12, 'tms_rate_limit'), status: 429, body: { error: 'rate_limit' }, retryAfter: '12' },
      { error: new conversationModule.ConversationError('timeout'), status: 504, body: { error: 'timeout' } },
      { error: new conversationModule.ConversationError('provider'), status: 502, body: { error: 'provider' } },
      { error: new conversationModule.ConversationError('unavailable'), status: 503, body: { error: 'unavailable' } },
    ] as const
    const pool = {
      query: vi.fn(async (sql: string) => sql.includes('browser_customer_sessions')
        ? { rows: [sessionRow], rowCount: 1 }
        : { rows: [], rowCount: 0 }),
    } as unknown as Pool
    for (const item of cases) {
      const turnSpy = vi.spyOn(conversationModule, 'conversationService').mockReturnValueOnce({
        turn: vi.fn(async () => { throw item.error }),
        start: vi.fn(),
        message: vi.fn(),
      } as unknown as ReturnType<typeof conversationModule.conversationService>)
      try {
        const app = createApp(undefined, { enabled: false }, {
          origin, secure: true, store: { pool, config }, automatedCustomerTurns: true,
        })
        const res = await app.request('/api/customer/messages', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ text: 'Tomorrow morning' }),
        })
        expect(res.status).toBe(item.status)
        expect(await res.json()).toEqual(item.body)
        if ('retryAfter' in item) expect(res.headers.get('Retry-After')).toBe(item.retryAfter)
        expect(res.headers.get('Cache-Control')).toBe('no-store')
      } finally {
        turnSpy.mockRestore()
      }
    }

    // Successful automated turn returns 200 { messages }, while disabled mode returns 204.
    for (const enabled of [false, true]) {
      const turnSpy = vi.spyOn(conversationModule, 'conversationService').mockReturnValueOnce({
        turn: vi.fn(async () => ({ messages: [{ text: 'Please confirm 2026-12-26 in the morning (IST).' }] })),
        start: vi.fn(),
        message: vi.fn(),
      } as unknown as ReturnType<typeof conversationModule.conversationService>)
      try {
        const app = createApp(undefined, { enabled: false }, {
          origin, secure: true, store: { pool, config }, automatedCustomerTurns: enabled,
        })
        const res = await app.request('/api/customer/messages', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ text: 'Tomorrow morning' }),
        })
        expect(res.status).toBe(enabled ? 200 : 204)
        if (enabled) {
          expect(await res.json()).toEqual({ messages: [{ text: 'Please confirm 2026-12-26 in the morning (IST).' }] })
        }
      } finally {
        turnSpy.mockRestore()
      }
    }
  })
})
