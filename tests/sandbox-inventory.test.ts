import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, test } from 'vitest'
import { diagnoseDesk, scenarios } from '../scripts/sandbox-desk.ts'
import { deskCredential } from '../server/persistence/sandbox-desk.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

function fixture(id: number, position = id) {
  const [reason_code, preferred_language] = scenarios[position - 1]!
  return { awb: 'SECRET-AWB-' + id, ndr_id: 'SECRET-NDR-' + id, brand: 'SECRET-BRAND',
    attempted_at: '2025-01-01T00:00:00Z', status: 'open', reason_code: String(reason_code),
    customer: { preferred_language: String(preferred_language), phone: String(9823400000 + id) } }
}

function setup() {
  const config = persistenceConfig({ IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') })
  const key = randomUUID()
  const control = randomUUID()
  const demoCredential = deskCredential({ SANDBOX_DESK_API_KEY: key }, config)!
  const ref = (id: number) => config.customer(demoCredential.tenant, '+91' + fixture(id, 1).customer.phone)
  const pool = { async query(sql: string) {
    expect(sql.startsWith('SELECT')).toBe(true)
    if (sql.startsWith('SELECT count')) return { rows: [{ batches: 1, incomplete: 1, registered_cases: 1 }] }
    if (sql.startsWith('SELECT customer_ref')) return { rows: [{ customer_ref: ref(100), awb: 'old', ndr_id: 'prior' }] }
    if (sql.startsWith('SELECT target_ref')) return { rows: [{ target_ref: ref(101), target_ndr_id: null }] }
    return { rows: [], rowCount: 0 }
  } } as unknown as Pool
  const store = { config, pool, demoCredential }
  const data = scenarios.map((_, i) => fixture(i + 1))
  const state = { negative: 'empty', pages: 1, attempts: 0, lookups: 0, shipments: 0, ineligible: false,
    total: undefined as number | undefined, shipmentFields: {} as Record<string, unknown> }
  const transport = createTmsReliability({ limiter: {
    tryAcquire(_id, priority) {
      expect(priority).toBe('background')
      state.attempts++
      return { kind: 'admitted' }
    }, imposeCooldown() {},
  } })
  const extra: typeof data = []
  const request: typeof fetch = async (url, init) => {
    expect(init?.method).toBe('GET')
    const { pathname, searchParams } = new URL(String(url))
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer ' + control) {
      expect(pathname).toBe('/v1/ndr')
      if (state.negative === '404') return new Response(null, { status: 404 })
      return Response.json({ data: state.negative === 'overlap' ? [data[0]] : [],
        next_page: null, total: state.negative === 'empty' ? 0 : 1 })
    }
    expect(auth).toBe('Bearer ' + key)
    if (pathname === '/v1/ndr') {
      const page = Number(searchParams.get('page'))
      if (page) {
        expect(searchParams.get('status')).toBe('open')
        expect(searchParams.get('per_page')).toBe('50')
        if (page !== 1) extra.push(fixture(200 + page, 1))
        return Response.json({ data: page === 1 ? data : extra.slice(-1), page, total: state.total,
          next_page: page < state.pages ? page + 1 : null })
      }
      state.lookups++
      return Response.json({ data: [...data, ...extra].filter(r => r.awb === searchParams.get('awb')), next_page: null })
    }
    state.shipments++
    return Response.json({ awb: pathname.split('/').at(-1), timeline: [{ event: 'delivery_failed' }],
      status: 'ndr', payment_mode: 'cod', opted_out: state.ineligible,
      address: { line1: 'SECRET-ROAD', city: 'Town', pincode: '600012' }, ...state.shipmentFields })
  }
  return { data, state, key, control, run: () => diagnoseDesk(store, control, request, transport) }
}

test('aggregate-only scan excludes collisions, suppressions and historical reservations before shortlisting', async () => {
  const { data, state, key, control, run } = setup()
  data[2]!.customer.preferred_language = 'hi'
  data.push(fixture(100, 1), fixture(101, 2), fixture(102, 3), fixture(103, 3),
    fixture(104, 1), fixture(105, 1), fixture(106, 1), fixture(107, 1), fixture(108, 1), fixture(109, 1))
  data[9]!.customer.phone = '+91' + data[8]!.customer.phone
  data[11]!.awb = data[10]!.awb
  data[13]!.ndr_id = data[12]!.ndr_id
  data[14]!.customer.phone = 'masked'
  data[15]!.reason_code = 'SECRET-REASON'
  data[15]!.customer.preferred_language = 'SECRET-LANG'
  const summary = await run()
  expect(summary).toMatchObject({ scanned: 16, valid_identities: 15, distinct_customers: 14,
    scan_complete: true, sufficient: true, independent_cases_verified: 6, candidate_session_ceiling: 1,
    duplicates: { customer: 1, awb: 1, ndr: 1 }, reservations: { incomplete: 1, registered_cases: 1 },
    rejected: { identity: 1, unsupported: 1, duplicate: 6, reserved_customer: 1, suppressed: 1 } })
  expect(summary.scenarios[2]).toMatchObject({ verified: true, preferred: 'ta', language_switch: true })
  expect(state).toMatchObject({ attempts: 19, lookups: 6, shipments: 6 })
  for (const secret of ['SECRET', '982340', '600012', key, control]) expect(JSON.stringify(summary)).not.toContain(secret)
  expect(JSON.stringify(summary)).not.toMatch(/[0-9a-f]{32}/)
})

test.each(['404','overlap','contradictory_total'])('control result %s stops before any shipment GET', async negative => {
  const { state, run } = setup()
  state.negative = negative
  expect(await run()).toMatchObject({ sufficient: false, checked: 1,
    blocker: negative === 'overlap' ? 'isolation_overlap' : 'isolation_unverified' })
  expect(state.shipments).toBe(0)
})

test('requires two independent unreachable customers and excludes future attempts', async () => {
  const { data, state, run } = setup()
  data[5]!.attempted_at = '2999-01-01T00:00:00Z'
  expect(await run()).toMatchObject({ blocker: 'insufficient_candidates', rejected: { future_attempt: 1 } })
  expect(state.attempts).toBe(1)
})

test('bounds a partial scan and a long sequence of ineligible shipments', async () => {
  const { state, run } = setup()
  state.pages = 60
  state.ineligible = true
  expect(await run()).toMatchObject({ sufficient: false, blocker: 'verification_limit', pages: 48,
    scan_complete: false, checked: 10, rejected: { shipment: 10 } })
  expect(state).toMatchObject({ attempts: 78, shipments: 10 })
})

test('malformed page fails closed with aggregate counters', async () => {
  const { data, state, run } = setup()
  data[0]!.status = 'closed'
  expect(await run()).toMatchObject({ sufficient: false, blocker: 'malformed_response',
    rejected: { invalid_page: 6 }, scan_complete: false })
  expect(state.attempts).toBe(1)
})

test('a premature final page cannot establish sufficient inventory', async () => {
  const { state, run } = setup()
  state.total = 7
  expect(await run()).toMatchObject({ scanned: 6, sufficient: false, scan_complete: false,
    blocker: 'inconsistent_pagination', checked: 0 })
  expect(state.attempts).toBe(1)
})

test.each([
  { payment_mode: 'prepaid_pending' },
  { timeline: [{ event: 'delivery_failed', opted_out: true }] },
  { timeline: [{ event: 'status_update', action_type: 'addressUpdated' }] },
])('excludes earlier mutations even for a different scenario (%#)', async fields => {
  const { state, run } = setup()
  state.shipmentFields = fields
  expect(await run()).toMatchObject({ sufficient: false, blocker: 'insufficient_eligible',
    independent_cases_verified: 0, rejected: { shipment: 2 } })
  expect(state.shipments).toBe(2)
})
