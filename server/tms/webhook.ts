import { createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { Pool } from 'pg'
import { z } from 'zod'
import { poolOptions } from '../db.ts'
import { configuredDemoCredential } from '../persistence/credentials.ts'
import { persistenceConfig } from '../persistence/protection.ts'
import { bindTenant, inTransaction } from '../persistence/records.ts'
import { extractCustomer } from './client.ts'
import { ndrEnvelope } from './contracts.ts'
import { ingestNdrRecords } from './ingestion.ts'

const record = ndrEnvelope.shape.data.element
const payload = z.union([
  record.transform(item => [item]),
  z.object({ data: z.array(record).length(1) }).transform(value => value.data),
])

function authentic(bytes: Uint8Array, header: string | undefined, secret: string) {
  const hex = /^(?:sha256=)?([a-f0-9]{64})$/i.exec(header ?? '')?.[1]
  return !!hex && timingSafeEqual(Buffer.from(hex, 'hex'), createHmac('sha256', secret).update(bytes).digest())
}

// The bound tenant and credential come only from local configuration. The
// webhook commits one record before acknowledging it and never moves the cursor.
export function tmsWebhook(env = process.env, suppliedPool?: Pool) {
  const app = new Hono()
  if (env.TMS_WEBHOOK_ENABLED !== 'true') return app
  const secret = env.TMS_WEBHOOK_SECRET
  const binding = configuredDemoCredential(env)
  let pool = suppliedPool
  app.post('/tms', bodyLimit({ maxSize: 64 * 1024 }), async c => {
    if (c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json')
      return c.json({ error: 'media_type' }, 415)
    if (!secret?.trim()) return c.json({ error: 'unavailable' }, 503)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (!authentic(bytes, c.req.header('x-tms-signature'), secret))
      return c.json({ error: 'unauthorized' }, 401)
    let raw: unknown
    try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { return c.json({ error: 'invalid_input' }, 400) }
    const parsed = payload.safeParse(raw)
    const ndr = parsed.data?.[0]
    if (!ndr || ndr.status.toLowerCase() !== 'open') return c.json({ error: 'invalid_input' }, 400)
    if (!binding || (!pool && !env.DATABASE_URL)) return c.json({ error: 'unavailable' }, 503)
    try {
      const config = persistenceConfig(env, 'ingestion')
      if (!pool) {
        pool = new Pool({ ...poolOptions(env.DATABASE_URL!, env.PG_CA_FILE), max: 2,
          connectionTimeoutMillis: 1500, allowExitOnIdle: true, statement_timeout: 2000, lock_timeout: 1000 })
        pool.on('error', () => console.warn('Webhook database unavailable'))
      }
      const { tenant, apiKey } = binding
      const source = raw && typeof raw === 'object' && 'ndr_id' in raw ? { data: [raw] } : raw
      const customer = extractCustomer(source, 0, tenant, config)
      await inTransaction(pool, async client => {
        await bindTenant(client, { scope: 'demo', tenant }, config.digest('tenant', apiKey))
        await ingestNdrRecords(client, config, tenant, [{ ...ndr, customer }])
      })
      return c.json({ ok: true })
    } catch {
      return c.json({ error: 'unavailable' }, 503)
    }
  })
  return app
}
