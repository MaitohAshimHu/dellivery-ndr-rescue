import { describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { inspectOptOutState } from '../server/tms/sandbox-delivery.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { inspectUncertainOptOuts, parseOptOutInspectOptions } from '../scripts/tms-optout-inspect.ts'

const awb = 'SYNTHETIC-OPT-AWB'
const key = '11111111-2222-4333-8444-555555555555'
const config = persistenceConfig({
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
})

describe('uncertain opt-out inspector', () => {
  it('defaults to local read-only mode, allows only --sandbox-get, and rejects arbitrary URL, AWB or key arguments', () => {
    expect(parseOptOutInspectOptions([])).toEqual({ sandboxGet: false })
    expect(parseOptOutInspectOptions(['--sandbox-get'])).toEqual({ sandboxGet: true })
    for (const bad of [
      ['--sandbox-get', '--sandbox-get'],
      ['--awb=' + awb],
      ['--url=https://example.invalid'],
      ['--origin=https://example.invalid'],
      ['--api-key=secret'],
      ['--allow-write'],
      ['--post'],
      ['unknown'],
    ]) {
      expect(parseOptOutInspectOptions(bad)).toBeNull()
    }
  })

  it('classifies point-in-time opt-out inspection states without claiming causation', () => {
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: true, timeline: [{ event: 'delivery_failed' }] }, awb, key))
      .toEqual({ awb_matches: true, remote_state: 'suppressed_observed', timeline_state: 'valid',
        idempotency_key_match: 'absent', causation_proven: false })
    expect(inspectOptOutState({ awb, status: 'opted_out', opted_out: true, idempotency_key: key }, awb, key))
      .toEqual({ awb_matches: true, remote_state: 'suppressed_observed', timeline_state: 'absent',
        idempotency_key_match: 'match', causation_proven: false })
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: false, timeline: [] }, awb, key))
      .toEqual({ awb_matches: true, remote_state: 'not_suppressed_observed', timeline_state: 'valid',
        idempotency_key_match: 'absent', causation_proven: false })
    expect(inspectOptOutState({ awb, status: 'ndr' }, awb, key))
      .toEqual({ awb_matches: true, remote_state: 'unknown', timeline_state: 'absent',
        idempotency_key_match: 'absent', causation_proven: false })
    expect(inspectOptOutState(null, awb, key).remote_state).toBe('unknown')

    for (const bad of [
      { awb: 'OTHER-AWB', status: 'ndr', opted_out: true },
      { awb, status: 'ndr', opted_out: true, data: { awb: 'OTHER-AWB' } },
      { awb, status: 'ndr', opted_out: 'true' },
      { awb, status: 'ndr', opted_out: true, suppressed: false },
      { awb, status: 'ndr', opted_out: true, rto_status: 'rto_confirmed' },
      { awb, status: 'ndr', opted_out: true, rto_initiated: true },
      { awb, status: 'ndr', opted_out: true, ok: false },
      { awb, status: 'ndr', opted_out: true, pending: true },
      { awb, status: 'ndr', opted_out: true, idempotency_key: '00000000-0000-4000-8000-000000000000' },
      { awb, status: 'ndr', opted_out: true, timeline: [], events: [] },
      { awb, status: 'ndr', opted_out: true, timeline: ['malformed'] },
      { awb, status: 'ndr', opted_out: true, timeline: [{ event: 'ndr', opted_out: false }] },
      { awb, status: 'ndr', opted_out: false, suppressed: true },
      { awb, status: 'unknown_status', opted_out: true },
    ]) {
      const res = inspectOptOutState(bad, awb, key)
      expect(res.remote_state).toBe('contradictory')
      expect(res.causation_proven).toBe(false)
    }
  })

  it('rejects invalid credentials before touching database or network', async () => {
    const connect = vi.fn()
    const request = vi.fn<typeof fetch>()
    const res = await inspectUncertainOptOuts({ pool: { connect } as unknown as Pool, config }, 'bad key', { sandboxGet: true }, { request })
    expect(res).toMatchObject({ status: 'invalid_credential', causation_proven: false, settlement_performed: false, actions_modified: false })
    expect(connect).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('uses fixed origin GETs, rejects redirects, and stops scanning on 429', async () => {
    const apiKey = 'SYNTHETIC-INSPECT-KEY'
    const tenant = 'eval_' + config.digest('tenant', 'evaluator', apiKey).toString('hex')
    const actionId = '22222222-3333-4444-8555-666666666666'
    const sealed = config.seal('action', [tenant, actionId, 'opt_out'], JSON.stringify({ kind: 'opt_out', awb }))
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SET TRANSACTION READ ONLY')) return { rows: [] }
      if (sql.includes('FROM tenants')) return { rows: [{ credential_fingerprint: config.digest('tenant', apiKey) }] }
      if (sql.includes('count(*)')) return { rows: [{ total: 2 }] }
      return {
        rows: [
          { action_id: actionId, attempt_count: 1, payload_ciphertext: sealed,
            shipment_ref: config.digest('shipment', tenant, awb), idempotency_key: key, awb },
          { action_id: actionId, attempt_count: 1, payload_ciphertext: sealed,
            shipment_ref: config.digest('shipment', tenant, awb), idempotency_key: key, awb },
        ],
      }
    })
    const pool = { connect: async () => ({ query, release: () => {} }) } as unknown as Pool
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).origin).toBe('https://d2fx6o52qv8n2b.cloudfront.net')
      expect(init?.method).toBe('GET')
      expect(init?.redirect).toBe('error')
      return new Response('SECRET_SENTINEL', { status: 429, headers: { 'Retry-After': '30' } })
    })
    const res = await inspectUncertainOptOuts({ pool, config }, apiKey, { sandboxGet: true },
      { request, transport: createTmsReliability() })
    expect(res).toMatchObject({
      status: 'inspected', mode: 'sandbox_get_read_only', tenant_matched: true,
      total_uncertain: 2, inspected_count: 2, sandbox_gets_attempted: 1, sandbox_gets_skipped: 1,
      outcomes: { local_only: 0, suppressed_observed: 0, not_suppressed_observed: 0, contradictory: 0, unknown: 1, unavailable: 1 },
      causation_proven: false, settlement_performed: false, actions_modified: false,
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(res)).not.toMatch(/SECRET_SENTINEL|SYNTHETIC-OPT-AWB|SYNTHETIC-INSPECT-KEY|22222222|11111111/)
  })
})
