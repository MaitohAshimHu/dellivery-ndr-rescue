import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { serve } from '@hono/node-server'
import { Pool } from 'pg'
import { z } from 'zod'
import { createApp } from '../server/app.ts'
import { conversationService } from '../server/conversation.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import type { Config } from '../server/persistence/protection.ts'
import { createAddressClient } from '../server/tms/address.ts'
import { createDeliveryClient } from '../server/tms/delivery-actions.ts'
import { sandboxAddressEvidence, sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { createReattemptClient } from '../server/tms/reattempt.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { proposal } from '../shared/contracts.ts'
import { verifyEvaluator } from './eval-verify.ts'
import type { Booking, FixtureProvider, Options } from './eval-verify.ts'
import { sanitizeActionSnapshot, verifyActionEvaluator, verifyAddressWire,
  type ActionFixtureProvider, type ActionVerifyCase } from './eval-verify-actions.ts'
import { migrate } from './db-init.ts'

const reportedBooking = proposal.extend({ id: z.uuid(), event: z.literal('synthetic_booking') })
const wireBody = proposal.extend({ note: z.literal('Customer confirmed delivery re-attempt') })
const timeline = z.object({ awb: z.uuid(), timeline: z.array(reportedBooking) })
type Fixture = { credential: string; booked: Map<string, Booking> }

export async function verifySyntheticEvaluator(pool: Pool, config: Config, options: Options) {
  const primary = randomUUID()
  const secondary = randomUUID()
  const clock = new Date()
  const now = () => clock
  const fixtures = new Map<string, Fixture>()

  const sandbox: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    const path = /^\/v1\/shipments\/([\w-]+)(\/reattempt)?$/.exec(url.pathname)
    const awb = url.pathname === '/v1/ndr' ? url.searchParams.get('awb') : path?.[1]
    const fixture = awb ? fixtures.get(awb) : undefined
    if (!fixture || headers.get('Authorization') !== 'Bearer ' + fixture.credential)
      return init?.method === 'GET' && url.pathname === '/v1/ndr'
        ? Response.json({ data: [], next_page: null }) : new Response(null, { status: 404 })

    if (init?.method === 'GET' && url.pathname === '/v1/ndr') return Response.json({ data: [{
      awb, ndr_id: awb, brand: 'synthetic', status: 'open', reason_code: 'CUSTOMER_NOT_REACHABLE',
      attempted_at: clock.toISOString(),
    }], next_page: null })
    if (init?.method === 'GET' && path && !path[2]) return Response.json({
      awb, status: 'synthetic_open', timeline: [...fixture.booked.values()].map(item => ({ ...item, event: 'synthetic_booking' })),
    })
    if (options.allowWrite && init?.method === 'POST' && path?.[2] && typeof init.body === 'string') {
      const key = z.uuid().safeParse(headers.get('Idempotency-Key'))
      const body = wireBody.safeParse(JSON.parse(init.body))
      if (!key.success || !body.success) return new Response(null, { status: 422 })
      const saved = fixture.booked.get(key.data)
      if (saved && (saved.date !== body.data.date || saved.slot !== body.data.slot)) return new Response(null, { status: 409 })
      if (!saved) fixture.booked.set(key.data, { id: key.data, date: body.data.date, slot: body.data.slot })
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 405 })
  }

  const reliability = createTmsReliability()
  const reader = createTmsClient({ fetch: sandbox, reliability, maxAttempts: 1 })
  const writer = createReattemptClient({ fetch: sandbox, reliability, evidence: {
    shipment(events, target) {
      const parsed = z.array(reportedBooking).safeParse(events)
      return parsed.success && parsed.data.filter(item => item.id === target.idempotencyKey &&
        item.date === target.date && item.slot === target.slot).length === 1 ? 'confirmed' : 'unknown'
    },
  } })
  const provider: FixtureProvider = {
    async create(credential, budget) {
      budget.signal?.throwIfAborted()
      if (!options.allowWrite) throw Error('Fixture creation disabled')
      const awb = randomUUID()
      fixtures.set(awb, { credential, booked: new Map() })
      return awb
    },
    lookup: (apiKey, awb, budget) => reader.lookupNdr({ apiKey, awb, ...budget }),
    async bookings(key, awb, budget) {
      const result = await reliability.readShipment(sandbox, key, awb, { ...budget, maxAttempts: 1, deferRateLimit: true })
      if (result.kind !== 'ok') return null
      const parsed = timeline.safeParse(result.body)
      return parsed.success && parsed.data.awb === awb ? parsed.data.timeline.map(({ date, slot, id }) => ({ date, slot, id })) : null
    },
  }
  const app = createApp(now, { enabled: true, service: conversationService({ pool, config, businessClock: now }, reader, writer) })
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Loopback listener unavailable')
    return await verifyEvaluator({ ...options, origin: 'http://127.0.0.1:' + address.port }, { primary, secondary }, { provider, now })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

async function verifySyntheticAction(pool: Pool, config: Config, kind: ActionVerifyCase, options: Options) {
  const primary = randomUUID()
  const secondary = randomUUID()
  const optOut = kind === 'opt-out' ? randomUUID() : undefined
  const clock = new Date()
  const now = () => clock
  type ActionFixture = {
    credential: string
    reasonCode: string
    address: Record<string, string>
    paymentMode: string
    paymentLink: string | null
    status: string
    optedOut: boolean
    timeline: Record<string, unknown>[]
    keys: Set<string>
  }
  const fixtures = new Map<string, ActionFixture>()
  const sandbox: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    const pinMatch = /^\/v1\/pincodes\/(\d{6})$/.exec(url.pathname)
    if (init?.method === 'GET' && pinMatch) {
      return Response.json({ pincode: pinMatch[1], serviceable: pinMatch[1] === '600010', meta: 'ignored' })
    }
    const path = /^\/v1\/shipments\/([\w-]+)(?:\/(address|payment-mode|rto|opt-out))?$/.exec(url.pathname)
    const awb = url.pathname === '/v1/ndr' ? url.searchParams.get('awb') : path?.[1]
    const fixture = awb ? fixtures.get(awb) : undefined
    if (!fixture || headers.get('Authorization') !== 'Bearer ' + fixture.credential) {
      return init?.method === 'GET' && url.pathname === '/v1/ndr'
        ? Response.json({ data: [], next_page: null }) : new Response(null, { status: 404 })
    }
    if (init?.method === 'GET' && url.pathname === '/v1/ndr') {
      return Response.json({ data: [{
        awb, ndr_id: awb, brand: 'synthetic', status: 'open', reason_code: fixture.reasonCode,
        attempted_at: clock.toISOString(),
        ...(kind === 'address' || kind === 'opt-out' ? { customer: { phone: '9000000001', preferred_language: 'en' } }
          : { customer: { preferred_language: 'en' } }),
      }], next_page: null })
    }
    if (init?.method === 'GET' && path && !path[2]) {
      return Response.json({
        awb,
        status: fixture.status,
        ...(kind === 'address' ? { address: fixture.address } : {}),
        ...(kind === 'prepaid' ? { payment_mode: fixture.paymentMode, ...(fixture.paymentLink ? { payment_link: fixture.paymentLink } : {}) } : {}),
        ...(kind === 'opt-out' ? { opted_out: fixture.optedOut } : {}),
        timeline: fixture.timeline,
      })
    }
    if (options.allowWrite && init?.method === 'POST' && path?.[2] && typeof init.body === 'string') {
      const idempotencyKey = z.uuid().safeParse(headers.get('Idempotency-Key'))
      if (!idempotencyKey.success) return new Response(null, { status: 422 })
      if (!fixture.keys.has(idempotencyKey.data)) {
        fixture.keys.add(idempotencyKey.data)
        if (path[2] === 'address') {
          fixture.address = { ...verifyAddressWire }
          fixture.timeline.push({ event: 'address_updated' })
        } else if (path[2] === 'payment-mode') {
          fixture.paymentMode = 'prepaid_pending'
          fixture.paymentLink = 'https://pay.invalid/SYNTHETIC-LINK'
          fixture.timeline.push({ event: 'payment_link_sent' })
        } else if (path[2] === 'rto') {
          fixture.status = 'rto_confirmed'
          fixture.timeline.push({ event: 'rto_confirmed' })
        } else if (path[2] === 'opt-out') {
          fixture.optedOut = true
          fixture.timeline.push({ event: 'provider_unknown_optout_event' })
        }
      }
      return Response.json({
        awb,
        status: fixture.status,
        ...(path[2] === 'address' ? { address: fixture.address } : {}),
        ...(path[2] === 'payment-mode' ? { payment_mode: fixture.paymentMode, payment_link: fixture.paymentLink } : {}),
        ...(path[2] === 'opt-out' ? { opted_out: fixture.optedOut } : {}),
      })
    }
    return new Response(null, { status: 405 })
  }

  const reliability = createTmsReliability()
  const reader = createTmsClient({ fetch: sandbox, reliability, maxAttempts: 1 })
  const address = createAddressClient(sandbox, reliability, { evidence: sandboxAddressEvidence })
  const delivery = createDeliveryClient(sandbox, reliability, sandboxDeliveryEvidence)
  const provider: ActionFixtureProvider = {
    async create(credential, reasonCode, budget) {
      budget.signal?.throwIfAborted()
      if (!options.allowWrite) throw Error('Fixture creation disabled')
      const awb = randomUUID()
      fixtures.set(awb, {
        credential,
        reasonCode,
        address: { line1: 'Old Synthetic Road', city: 'Chennai', pincode: '600010' },
        paymentMode: 'cod',
        paymentLink: null,
        status: 'ndr',
        optedOut: false,
        timeline: kind === 'rto' ? [{ event: 'delivery_failed' }] : [],
        keys: new Set(),
      })
      return awb
    },
    lookup: (apiKey, awb, budget) => reader.lookupNdr({ apiKey, awb, ...budget }),
    async snapshot(actionKind, key, awb, budget) {
      const result = await reliability.readShipment(sandbox, key, awb, { ...budget, maxAttempts: 1, deferRateLimit: true })
      return sanitizeActionSnapshot(actionKind, awb, result.status ?? null, result.kind === 'ok' ? result.body : null)
    },
  }
  const app = createApp(now, { enabled: true, service: conversationService({ pool, config, businessClock: now },
    reader, undefined, address, delivery) })
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false })
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('Loopback listener unavailable')
    return await verifyActionEvaluator(kind, { ...options, origin: 'http://127.0.0.1:' + addr.port },
      { primary, secondary, ...(optOut ? { optOut } : {}) }, { provider })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

export function verifyLocalFixture(options: Options) {
  return withLocalSchema((pool, config) => options.case && options.case !== 'reattempt'
    ? verifySyntheticAction(pool, config, options.case, options)
    : verifySyntheticEvaluator(pool, config, options))
}

export async function withLocalSchema<T>(work: (pool: Pool, config: Config) => Promise<T>) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.pathname !== '/rescue_test'
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.search || url.hash || !url.username)
    throw Error('Unsafe test database')
  const schema = 'eval_verify_' + randomUUID().replaceAll('-', '')
  const pool = new Pool({ host: url.hostname === '[::1]' ? '::1' : '127.0.0.1', port: Number(url.port || 5432),
    database: 'rescue_test', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    options: '-c search_path=' + schema, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 2500 })
  pool.on('error', () => {})
  let created = false
  try {
    if ((await pool.query('SELECT current_database() AS name')).rows[0]?.name !== 'rescue_test') throw Error('Unsafe test database')
    await pool.query('CREATE SCHEMA ' + schema)
    created = true
    await migrate(pool)
    const config = persistenceConfig({ IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') })
    return await work(pool, config)
  } finally {
    try {
      if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  }
}
