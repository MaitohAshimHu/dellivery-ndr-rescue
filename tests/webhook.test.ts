import { createHmac, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { tmsWebhook } from '../server/tms/webhook.ts'
import { brandAllows, brandLanguage } from '../server/brand-config.ts'
import { openingCopy } from '../server/conversation-copy.ts'

it('allows all core actions by default while supporting opt-in narrowing and language preferences', () => {
  expect(brandAllows('Wakefit', 'address_update')).toBe(true)
  expect(brandAllows('Wakefit', 'prepaid')).toBe(true)
  expect(brandAllows('Wakefit', 'rto')).toBe(true)
  expect(brandAllows('Wakefit', 'reattempt')).toBe(true)
  expect(brandAllows('Lenskart Lite', 'prepaid')).toBe(true)
  expect(brandAllows('Lenskart Lite', 'address_update')).toBe(true)
  expect(brandAllows('Wakefit', 'opt_out')).toBe(true)
  expect(brandAllows('unknown', 'address_update')).toBe(true)
  const overrides = new Map([['wakefit', ['reattempt', 'rto', 'prepaid'] as const]])
  expect(brandAllows('Wakefit', 'address_update', overrides)).toBe(false)
  expect(brandAllows('Wakefit', 'opt_out', overrides)).toBe(true)
  expect(brandLanguage('boAt', 'ta')).toBe('ta')
  expect(brandLanguage('Mamaearth', null)).toBe('hi')
  expect(openingCopy('COD_NOT_READY', 'en', 'Lenskart Lite')).toContain('prepaid')
  expect(openingCopy('ADDRESS_ISSUE', 'en', 'wakefit')).toContain('street')
  expect(openingCopy('CUSTOMER_NOT_REACHABLE', 'en', 'boAt')).toMatch(/^Hi!/)
})

it('checks the raw signature, enforces the record shape and uses the shared dedupe key', async () => {
  const secret = 'synthetic-test-only'
  const env = { TMS_WEBHOOK_ENABLED: 'true', TMS_WEBHOOK_SECRET: secret,
    TMS_DEMO_TENANT_ID: 'webhook-demo', TMS_API_KEY: 'synthetic-key',
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') }
  const saved = new Set<string>()
  const client = { release() {}, query: async (sql: string, args: string[]) => {
    if (sql.includes('INSERT INTO ndr_events')) {
      expect(sql).toContain('ON CONFLICT (tenant_id, ndr_id) DO NOTHING')
      const key = args.slice(0, 2).join('/')
      if (saved.has(key)) return { rowCount: 0 }
      saved.add(key)
    }
    return { rowCount: sql.includes('awb<>') ? 0 : 1 }
  } }
  const pool = { connect: async () => client } as unknown as Pool
  const app = tmsWebhook(env, pool)
  const body = JSON.stringify({ ndr_id: 'ndr', awb: 'fixture', status: 'open', reason_code: 'ADDRESS_ISSUE',
    brand: 'fixture', attempted_at: '2026-12-21T10:30:00Z' })
  const post = (body: string, sign = body, target = app) => target.request('/tms', { method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-TMS-Signature': 'sha256=' + createHmac('sha256', secret).update(sign).digest('hex') } })
  expect((await post(body, body, tmsWebhook({}, pool))).status).toBe(404)
  expect((await post(body, body, tmsWebhook({ ...env, TMS_WEBHOOK_SECRET: undefined }, pool))).status).toBe(503)
  expect((await post(body, body, tmsWebhook({ ...env, TMS_WEBHOOK_SECRET: '   ' }, pool))).status).toBe(503)
  expect((await post(body, body + ' ')).status).toBe(401)
  expect((await post('{}')).status).toBe(400)
  expect(saved.size).toBe(0)
  expect((await post(body)).status).toBe(200)
  expect((await post(body)).status).toBe(200)
  expect([...saved]).toEqual(['webhook-demo/ndr'])
})
