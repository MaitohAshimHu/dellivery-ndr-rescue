import { describe, expect, it } from 'vitest'
import { createAddressClient, decodeAddress, describeAddressReceipt, describeAddressShipment, freezeAddress, snapshotMatches } from '../server/tms/address.ts'
import { classifyDelivery, createDeliveryClient, deliveryWire } from '../server/tms/delivery-actions.ts'
import { inspectOptOutState, isRtoConfirmedToken, sandboxAddressEvidence, sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'
import { deliveryCompletion } from '../server/delivery-copy.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { verifyActionEvaluator, sanitizeActionSnapshot } from '../scripts/eval-verify-actions.ts'

const awb = 'SYNTHETIC-WB-AWB'
const key = '11111111-2222-4333-8444-555555555555'
const apiKey = 'SYNTHETIC-WB-API-KEY'
const sentinelUrl = 'https://pay.invalid/SECRET-PAYMENT-URL'
const targetAddress = { line: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pin: '600010' }
const wireAddress = { line1: targetAddress.line, landmark: targetAddress.landmark, city: targetAddress.city, pincode: targetAddress.pin }

describe('Commit 15B sandbox runtime evidence adapters', () => {
  it('supports conservative full-value normalization strictly for ["rto", "confirmed"]', () => {
    for (const valid of [
      'rto_confirmed', 'RTO_CONFIRMED', 'rto-confirmed', 'RTO Confirmed',
      'rtoConfirmed', 'RtoConfirmed', 'rto.confirmed', 'rto:confirmed', 'rto/confirmed',
    ]) {
      expect(isRtoConfirmedToken(valid)).toBe(true)
    }
    for (const invalid of [
      'rto', 'confirmed', 'confirmed_rto', 'rto_confirmed_extra', 'rto_confirmed_cancelled',
      'rto_not_confirmed', 'not_rto_confirmed', 'rto_initiated', 'rto_approved', 'rto_requested',
      'rto_completed', 'returned_to_origin', 'rto_pending', 'rto_rejected', 'rto_cancelled',
      'rto_failed', 'customer_refused', 'ndr', 'https://pay.invalid/rto/confirmed', '/rto/confirmed',
      'rto_confirmed\n', 'rto_confirmed?x=1', 'आरटीओ_confirmed', '', null, 42,
    ]) {
      expect(isRtoConfirmedToken(invalid)).toBe(false)
    }
  })

  it('confirms the observed unkeyed address transition with missing original landmark and records sync_corroborated', async () => {
    const frozen = decodeAddress(freezeAddress(awb, targetAddress, 'cust-1'))
    const baseline = { awb, status: 'ndr', address: { line1: 'Old Lane', city: 'Chennai', pincode: '600010' },
      timeline: [{ event: 'delivery_failed' }] }
    const receipt = { awb, status: 'ndr', address: wireAddress }
    const after = { awb, status: 'ndr', address: wireAddress,
      timeline: [{ event: 'delivery_failed' }, { event: 'address_updated' }] }
    let posts = 0
    let gets = 0
    let evidenceSource: string | undefined
    const client = createAddressClient(async (_url, init) => {
      if (init?.method === 'POST') {
        posts++
        return Response.json(receipt, { status: 200 })
      }
      gets++
      return Response.json(after, { status: 200 })
    }, createTmsReliability(), { evidence: sandboxAddressEvidence })
    const budget = { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000, remainingMs: () => 5000 }
    const outcome = await client.write(apiKey, async () => ({ awb: frozen.awb, body: frozen.body, idempotencyKey: key }),
      budget, async () => true, undefined, baseline, source => { evidenceSource = source })
    expect(outcome).toBe('confirmed')
    expect(evidenceSource).toBe('sync_corroborated')
    expect(posts).toBe(1)
    expect(gets).toBe(1)
  })

  it('rejects address unkeyed confirmation on matching final address alone, missing/historical/metadata-only/conflicting events, nested AWB mismatch, or ndr alone', async () => {
    const frozen = decodeAddress(freezeAddress(awb, targetAddress, 'cust-1'))
    const sent = { awb: frozen.awb, body: frozen.body, idempotencyKey: key }
    const base = { awb, status: 'ndr', address: { line1: 'Old Lane', city: 'Chennai', pincode: '600010' },
      timeline: [{ event: 'address_updated', updated_at: '2026-12-24T00:00:00Z' }] }
    expect(sandboxAddressEvidence.baseline({ ...base, address: wireAddress }, sent)).toBe('already_applied')
    expect(sandboxAddressEvidence.baseline({ ...base, data: { awb: 'OTHER' } }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.baseline({ ...base, status: 'rto_confirmed' }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.baseline({ ...base, rto_initiated: true }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.baseline({ ...base, timeline: [], events: [] }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.baseline({ ...base, timeline: Array.from({ length: 257 }, () => ({ event: 'ndr' })) }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.baseline({ ...base, address: { line1: 'Old Lane', city: 'Chennai' } }, sent)).toBe('ineligible')

    const okReceipt = { awb, status: 'ndr', address: wireAddress }
    expect(sandboxAddressEvidence.verify(okReceipt,
      { awb, status: 'ndr', address: wireAddress, timeline: base.timeline }, sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify(okReceipt,
      { awb, status: 'ndr', address: wireAddress, timeline: [{ event: 'address_updated', updated_at: '2026-12-25T00:00:00Z' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify(okReceipt,
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated' }, { event: 'rto_cancelled' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify(okReceipt,
      { awb, status: 'ndr', address: wireAddress, data: { awb: 'OTHER' }, timeline: [...base.timeline, { event: 'address_updated' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify({ ...okReceipt, ok: false },
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify({ ...okReceipt, status: 'unknown_status' },
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify({ ...okReceipt, idempotency_key: '00000000-0000-4000-8000-000000000000' },
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated' }] },
      sent, base)).toBeNull()
    expect(sandboxAddressEvidence.verify({ ...okReceipt, idempotency_key: key },
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated' }] },
      sent, base)).toBe('keyed_receipt')
    expect(sandboxAddressEvidence.verify(okReceipt,
      { awb, status: 'ndr', address: wireAddress, timeline: [...base.timeline, { event: 'address_updated', idempotency_key: key }] },
      sent, base)).toBe('keyed_readback')

    // Positive status receipt with missing address_updated event must fail closed when evidence adapter is enabled.
    const positiveReceipt = { awb, status: 'address_updated', address: wireAddress }
    const noEventAfter = { awb, status: 'ndr', address: wireAddress, timeline: base.timeline }
    const client = createAddressClient(async (_url, init) => init?.method === 'POST'
      ? Response.json(positiveReceipt, { status: 200 })
      : Response.json(noEventAfter, { status: 200 }),
    createTmsReliability(), { evidence: sandboxAddressEvidence })
    const budget = { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000, remainingMs: () => 5000 }
    expect(await client.write(apiKey, async () => sent, budget, async () => true, undefined, base)).toBe('unconfirmed')
  })

  it('confirms prepaid initiation with prepaid_pending + link + payment_link_sent and rejects negative/partial/stale cases', () => {
    const wire = deliveryWire('prepaid', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'cod', timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_link: sentinelUrl } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_url: sentinelUrl, timeline: [{ event: 'payment_link_sent' }] } }
    expect(classifyDelivery('prepaid', wire, receipt, before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    expect(classifyDelivery('prepaid', wire, { ...receipt, body: { ...receipt.body, idempotency_key: key } },
      before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'keyed_receipt' })
    expect(classifyDelivery('prepaid', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'payment_link_sent', idempotency_key: key }] } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'keyed_readback' })
    // Absent evidence adapter never confirms.
    expect(classifyDelivery('prepaid', wire, receipt, before, after).classification).toBe('unconfirmed')
    // Already prepaid_pending baseline blocks duplicate initiation.
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { awb, status: 'ndr', payment_mode: 'prepaid_pending', timeline: [] }, awb))
      .toBe('already_applied')
    // Missing link field, wrong mode, extra event, metadata edit, nested AWB mismatch, negative flag all fail closed.
    expect(classifyDelivery('prepaid', wire, { ...receipt, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending' } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, receipt, before,
      { ...after, body: { ...after.body, payment_mode: 'cod' } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'payment_link_sent' }, { event: 'extra_unknown' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, receipt,
      { ...before, body: { ...before.body, timeline: [{ event: 'payment_link_sent', updated_at: 'old' }] } },
      { ...after, body: { ...after.body, timeline: [{ event: 'payment_link_sent', updated_at: 'new' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, { ...receipt, body: { ...receipt.body, data: { awb: 'OTHER' } } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, { ...receipt, body: { ...receipt.body, pending: true } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, { ...receipt, body: { ...receipt.body, ok: false } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
  })

  it('confirms RTO instruction strictly on normalized ["rto","confirmed"] transition and rejects physical completion or contradictions', () => {
    const wire = deliveryWire('rto', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr',
      timeline: [{ event: 'delivery_failed' }] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'RTO Confirmed' } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'rtoConfirmed',
      timeline: [{ event: 'delivery_failed' }, { event: 'rto-confirmed' }] } }
    expect(sandboxDeliveryEvidence.baseline!('rto', before.body, awb)).toBe('eligible')
    expect(classifyDelivery('rto', wire, receipt, before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    expect(classifyDelivery('rto', wire, receipt, before, after).classification).toBe('unconfirmed')
    expect(sandboxDeliveryEvidence.baseline!('rto', after.body, awb)).toBe('already_applied')
    expect(sandboxDeliveryEvidence.baseline!('rto', { awb, status: 'ndr', rto_initiated: true, timeline: [] }, awb)).toBe('already_applied')
    // Reject contradictory, cancelled, failed, negated, pending, approval-only, refusal-only, physical completion, ndr-only.
    for (const badStatus of [
      'rto_cancelled', 'rto_rejected', 'rto_failed', 'rto_pending', 'rto_approved',
      'rto_not_confirmed', 'confirmed_rto', 'customer_refused', 'rto_completed', 'returned_to_origin', 'ndr',
    ]) {
      expect(classifyDelivery('rto', wire, { ...receipt, body: { awb, status: badStatus } },
        before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    expect(classifyDelivery('rto', wire, receipt, before,
      { ...after, body: { ...after.body, rto_completed: true } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('rto', wire, receipt, before,
      { ...after, body: { ...after.body, rto_initiated: false } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('rto', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'delivery_failed' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('rto', wire, { ...receipt, body: { awb, status: 'rto_confirmed', ok: false } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('rto', wire, { ...receipt, status: 202 },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    // Timeline growth alone with non-matching event never confirms.
    expect(classifyDelivery('rto', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'delivery_failed' }, { event: 'unknown_event' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    for (const patch of [{ data: { status: 'rto_completed' } }, { shipment: { result: { outcome: 'rejected' } } }]) {
      expect(classifyDelivery('rto', wire, receipt, before, { ...after, body: { ...after.body,
        timeline: [{ event: 'delivery_failed' }, { event: 'rto_confirmed', ...patch }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
  })

  it('confirms remote opt-out strict boolean false-to-true transition and rejects conflicts or missing baseline', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true,
      timeline: [{ event: 'provider_unknown_optout_event' }] } }
    expect(sandboxDeliveryEvidence.baseline!('opt_out', before.body, awb)).toBe('eligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', after.body, awb)).toBe('already_applied')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status: 'ndr', opted_out: true, suppressed: false }, awb)).toBe('ineligible')
    expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    expect(classifyDelivery('opt_out', wire, receipt, before, after).classification).toBe('unconfirmed')
    // Unavailable baseline or string/missing opted_out or conflicting alias or negative event fails closed.
    expect(classifyDelivery('opt_out', wire, receipt, { kind: 'timeout' }, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, { ...receipt, body: { awb, opted_out: 'true' } },
      before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, suppressed: false } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'opt_out_failed' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
  })

  it('uses accurate prepaid pending and RTO instruction copy across all four languages without URLs or refund claims', () => {
    expect(deliveryCompletion('en', 'prepaid')).toMatch(/link.*pending/iu)
    expect(deliveryCompletion('hinglish', 'prepaid')).toMatch(/link.*pending/iu)
    expect(deliveryCompletion('hi', 'prepaid')).toMatch(/लिंक.*(?:बाकी|लंबित)/u)
    expect(deliveryCompletion('ta', 'prepaid')).toMatch(/இணைப்.*நிலுவை/u)
    expect(deliveryCompletion('en', 'rto')).toMatch(/physical return is not confirmed/iu)
    expect(deliveryCompletion('hinglish', 'rto')).toMatch(/physical return confirm nahi/iu)
    expect(deliveryCompletion('hi', 'rto')).toMatch(/भौतिक वापसी की पुष्टि नहीं/u)
    expect(deliveryCompletion('ta', 'rto')).toMatch(/திரும்பிச் சேர்ந்தது இன்னும் உறுதியாகவில்லை/u)
    for (const lang of ['en', 'hinglish', 'hi', 'ta'] as const) {
      expect(deliveryCompletion(lang, 'prepaid')).not.toMatch(/https?:|refund/iu)
      expect(deliveryCompletion(lang, 'rto')).not.toMatch(/https?:|refund/iu)
    }
  })

  it('keeps default createDeliveryClient unconfirmed when no evidence adapter is supplied', () => {
    expect(createDeliveryClient().evidence).toBeUndefined()
  })

  it('rejects untrusted origins and missing approval in action evaluator verifier', async () => {
    expect(await verifyActionEvaluator('rto', { origin: 'http://evil.example', allowWrite: true }, { primary: apiKey }, {}))
      .toEqual({ ok: false, failure: 'untrusted_origin' })
    expect(await verifyActionEvaluator('rto', { allowWrite: false }, { primary: apiKey }, {}))
      .toEqual({ ok: false, failure: 'write_approval_required' })
  })

  it('Finding 1: rejects unsafe opt-out baselines in sandboxDeliveryEvidence', () => {
    const base = { awb, status: 'ndr', opted_out: false, timeline: [] }
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, awb: 'OTHER-AWB' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, data: { awb: 'OTHER-AWB' } }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, result: { awb: 'OTHER-AWB' } }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, shipment: { awb: 'OTHER-AWB' } }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, data: { shipment: { awb: 'OTHER-AWB' } } }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, awb_number: 'OTHER-AWB' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, opted_out: true, suppressed: false }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, opted_out: false, suppressed: true }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status: 'ndr', timeline: [] }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status: 'ndr', opted_out: false }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, timeline: [], events: [] }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, timeline: ['bad'] }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, rto_status: 'rto_confirmed' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...base, rto_status: 'rto_cancelled' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', base, awb)).toBe('eligible')
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status: 'ndr', opted_out: true }, awb)).toBe('already_applied')
  })

  it('Finding 2: blocks keyed address receipt bypass across nested envelopes and preserves valid keyed receipts', async () => {
    const frozen = decodeAddress(freezeAddress(awb, targetAddress, 'cust-1'))
    const sent = { awb: frozen.awb, body: frozen.body, idempotencyKey: key }
    const validKeyed = { awb, updated: true, idempotency_key: key, address: wireAddress }
    const budget = { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000, remainingMs: () => 5000 }

    // Exact reproduced bypass: root matches with valid key, data.awb conflicts.
    const reproduced = { ...validKeyed, data: { awb: 'OTHER-SHIPMENT' } }
    expect(describeAddressReceipt(reproduced, sent, 200).receipt_kind).toBe('unconfirmed')
    expect(describeAddressReceipt(reproduced, sent, 200).awb_matches).toBe(false)
    for (const withEvidence of [false, true]) {
      let posts = 0
      const client = createAddressClient(async (_url, init) => {
        if (init?.method === 'POST') {
          posts++
          return Response.json(reproduced, { status: 200 })
        }
        return Response.json({ awb, status: 'ndr', address: wireAddress, timeline: [] }, { status: 200 })
      }, createTmsReliability(), withEvidence ? { evidence: sandboxAddressEvidence } : undefined)
      expect(await client.write(apiKey, async () => sent, budget, async () => true)).toBe('unconfirmed')
      expect(posts).toBe(1)
    }

    // Nested AWB conflicts at every supported envelope and depth.
    const envs = ['data', 'result', 'shipment'] as const
    for (const outer of envs) {
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { awb: 'OTHER' } }, sent, 200).receipt_kind).toBe('unconfirmed')
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { awb_number: 'OTHER' } }, sent, 200).receipt_kind).toBe('unconfirmed')
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { idempotency_key: '00000000-0000-4000-8000-000000000000' } }, sent, 200).receipt_kind).toBe('unconfirmed')
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { address: { ...wireAddress, pincode: '600099' } } }, sent, 200).receipt_kind).toBe('unconfirmed')
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { ok: false } }, sent, 200).receipt_kind).toBe('unconfirmed')
      expect(describeAddressReceipt({ ...validKeyed, [outer]: { rto_status: 'rto_confirmed' } }, sent, 200).receipt_kind).toBe('unconfirmed')
      for (const inner of envs) {
        expect(describeAddressReceipt({ ...validKeyed, [outer]: { [inner]: { awb: 'OTHER' } } }, sent, 200).receipt_kind).toBe('unconfirmed')
        expect(describeAddressReceipt({ ...validKeyed, [outer]: { [inner]: { address: null } } }, sent, 200).receipt_kind).toBe('unconfirmed')
      }
    }
    expect(describeAddressReceipt({ ...validKeyed, awb_number: 'OTHER' }, sent, 200).receipt_kind).toBe('unconfirmed')

    // Keyed receipt cannot bypass evidence checks such as rto_initiated: true.
    let gets = 0
    let evidenceSource: string | undefined
    const blockedKeyed = createAddressClient(async (_url, init) => {
      if (init?.method === 'POST') return Response.json({ ...validKeyed, rto_initiated: true }, { status: 200 })
      gets++
      return Response.json({ awb, status: 'ndr', address: wireAddress, timeline: [] }, { status: 200 })
    }, createTmsReliability(), { evidence: sandboxAddressEvidence })
    expect(await blockedKeyed.write(apiKey, async () => sent, budget, async () => true)).toBe('unconfirmed')

    // Keyed read-back with nested AWB mismatch fails closed.
    expect(describeAddressShipment({
      awb, status: 'open', address: wireAddress,
      address_update: { ...validKeyed, data: { awb: 'OTHER' } },
    }, sent).keyed_update_matches).toBe(false)
    expect(describeAddressShipment({
      awb, status: 'open', data: { awb: 'OTHER' }, address_update: validKeyed,
    }, sent).keyed_update_matches).toBe(false)

    // Valid keyed receipts (flat, harmless metadata, consistent nested duplicates) pass with zero GETs.
    for (const body of [
      validKeyed,
      { ...validKeyed, status: 'updated', data: { note: 'harmless' } },
      { ...validKeyed, data: { awb, updated: true, idempotency_key: key, address: wireAddress },
        shipment: { awb, address: wireAddress } },
    ]) {
      gets = 0
      evidenceSource = undefined
      const okClient = createAddressClient(async (_url, init) => {
        if (init?.method === 'POST') return Response.json(body, { status: 200 })
        gets++
        throw Error('unexpected GET for valid keyed receipt')
      }, createTmsReliability(), { evidence: sandboxAddressEvidence })
      expect(await okClient.write(apiKey, async () => sent, budget, async () => true, undefined, undefined,
        source => { evidenceSource = source })).toBe('confirmed')
      expect(evidenceSource).toBe('keyed_receipt')
      expect(gets).toBe(0)
    }
  })

  it('rejects keyed address read-back when the POST or a sibling update conflicts', async () => {
    const sent = { ...decodeAddress(freezeAddress(awb, targetAddress, 'cust-1')), idempotencyKey: key }
    const update = { awb, address: wireAddress, updated: true, idempotency_key: key }
    const before = { awb, status: 'ndr', address: { line1: 'Old Lane', city: 'Chennai', pincode: '600010' }, timeline: [] }
    const snapshot = { awb, status: 'ndr', address: wireAddress, address_update: update }
    const cases = [
      ['nested receipt rejection', { awb, data: { outcome: 'rejected' } }, snapshot],
      ['sibling update AWB', { awb }, { ...snapshot, result: { address_update: { ...update, awb: 'OTHER' } } }],
      ['sibling update key', { awb }, { ...snapshot, result: { address_update: { ...update, idempotency_key: '00000000-0000-4000-8000-000000000000' } } }],
      ['sibling update address', { awb }, { ...snapshot, result: { address_update: { ...update, address: { ...wireAddress, city: 'Other' } } } }],
      ['nested read-back rejection', { awb, status: 'ndr', address: wireAddress },
        { ...snapshot, address_update: { ...update, outcome: 'rejected' }, timeline: [{ event: 'address_updated' }] }],
    ] as const
    for (const [name, receipt, after] of cases) {
      const client = createAddressClient(async (_url, init) =>
        Response.json(init?.method === 'POST' ? receipt : after), createTmsReliability(), { evidence: sandboxAddressEvidence })
      const budget = { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000 }
      expect(await client.write(apiKey, async () => sent, budget, async () => true, undefined, before), name).toBe('unconfirmed')
    }
  })

  it('rejects opt-out corroboration when history is replaced or a known event acquires conflicting evidence', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, opted_out: false, timeline: [{ event: 'ndr' }] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, opted_out: true } }
    for (const timeline of [
      [{ event: 'opted_out' }],
      [{ event: 'ndr', success: false }, { event: 'opted_out' }],
      [{ event: 'ndr', data: { idempotency_key: '00000000-0000-4000-8000-000000000000' } }, { event: 'opted_out' }],
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, opted_out: true, timeline } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    const after = { kind: 'ok' as const, status: 200, body: { awb, opted_out: true,
      timeline: [{ event: 'ndr', updated_at: 'synthetic' }, { event: 'opted_out' }] } }
    expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification).toBe('confirmed')
  })

  it('Finding 3: validates opt-out timelines, event outcomes, negative categories, and actual event keys', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true,
      timeline: [{ event: 'provider_unknown_optout_event' }] } }

    // Reproduced cases.
    expect(classifyDelivery('opt_out', wire, receipt,
      { kind: 'ok', status: 200, body: { awb, status: 'ndr', opted_out: false } },
      { kind: 'ok', status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event: 'opt_out_failed' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'opted_out', idempotency_key: '00000000-0000-4000-8000-000000000000' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'unknown_event', ok: false, error: 'denied' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')

    // Missing, ambiguous, malformed, truncated, or shrinking timelines reject.
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { kind: 'ok', status: 200, body: { awb, status: 'ndr', opted_out: true } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, events: [] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: ['opt_out_failed'] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: Array.from({ length: 257 }, () => ({ event: 'x' })) } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('opt_out', wire, receipt,
      { kind: 'ok', status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [{ event: 'delivery_failed' }] } },
      { kind: 'ok', status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')

    // Event-level negative flags, malformed discriminators, identity mismatch, return status conflict, malformed keys.
    for (const badEvent of [
      { event: 'opted_out', pending: true },
      { event: 'opted_out', success: false },
      { event: 'opted_out', accepted: false },
      { event: 'opted_out', updated: false },
      { event: 'opted_out', errors: ['denied'] },
      { event: 'opted_out', awb: 'OTHER' },
      { event: 'opted_out', idempotency_key: null },
      { event: 'opted_out', idempotency_key: 123 },
      { event: 'opted_out', data: { idempotency_key: '00000000-0000-4000-8000-000000000000' } },
      { event: 'opt_out_denied' },
      { event: 'opt_out_pending' },
      { event: 'not_opted_out' },
      { event: 'resubscribed' },
      { event: 'rto_cancelled' },
      { event: 'rto_confirmed' },
      { event: 'opt_out_failed', idempotency_key: key },
      { event: 'unknown_event', ok: false, idempotency_key: key },
      { event: 'provider_unknown_optout_event', return_status: 'rto_confirmed' },
      { event: 123 },
      { note: 'no discriminator' },
    ]) {
      expect(classifyDelivery('opt_out', wire, receipt, before,
        { ...after, body: { ...after.body, timeline: [badEvent] } },
        sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }

    // Receipt key match cannot override event key mismatch.
    expect(classifyDelivery('opt_out', wire, { ...receipt, body: { ...receipt.body, idempotency_key: key } }, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'opted_out', idempotency_key: '00000000-0000-4000-8000-000000000000' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')

    // Actual event key classification passed into resolveEvidenceSource.
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'provider_unknown_optout_event', idempotency_key: key }] } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'keyed_readback' })
    expect(classifyDelivery('opt_out', wire, { ...receipt, body: { ...receipt.body, idempotency_key: key } }, before, after,
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'keyed_receipt' })
    expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
  })

  it('Finding 4: validates rto_status and return_status consistently across envelopes and actions', () => {
    const frozen = decodeAddress(freezeAddress(awb, targetAddress, 'cust-1'))
    const addrSent = { awb: frozen.awb, body: frozen.body, idempotencyKey: key }
    const addrBase = { awb, status: 'ndr', address: { line1: 'Old Lane', city: 'Chennai', pincode: '600010' }, timeline: [] }
    const addrOkReceipt = { awb, status: 'ndr', address: wireAddress }
    const addrOkAfter = { awb, status: 'ndr', address: wireAddress, timeline: [{ event: 'address_updated' }] }

    const prepaidWire = deliveryWire('prepaid', awb, key)
    const prepaidBase = { awb, status: 'ndr', payment_mode: 'cod', timeline: [] }
    const prepaidReceipt = { awb, status: 'ndr', payment_mode: 'prepaid_pending', payment_link: sentinelUrl }
    const prepaidAfter = { awb, status: 'ndr', payment_mode: 'prepaid_pending', payment_url: sentinelUrl, timeline: [{ event: 'payment_link_sent' }] }

    const rtoWire = deliveryWire('rto', awb, key)
    const rtoBase = { awb, status: 'ndr', timeline: [{ event: 'delivery_failed' }] }
    const rtoReceipt = { awb, status: 'rto_confirmed' }
    const rtoAfter = { awb, status: 'rto_confirmed', timeline: [{ event: 'delivery_failed' }, { event: 'rto_confirmed' }] }

    const optWire = deliveryWire('opt_out', awb, key)
    const optBase = { awb, status: 'ndr', opted_out: false, timeline: [] }
    const optReceipt = { awb, status: 'ndr', opted_out: true }
    const optAfter = { awb, status: 'ndr', opted_out: true, timeline: [{ event: 'provider_unknown_optout_event' }] }

    // Contradictory RTO statuses rejected across baseline, receipt and read-back.
    for (const patch of [
      { rto_status: 'rto_cancelled' },
      { return_status: 'rto_cancelled' },
      { rto_status: 'none' },
      { data: { rto_status: 'rto_cancelled' } },
      { shipment: { data: { return_status: 'rto_pending' } } },
      { rto_status: 'rto_confirmed', data: { return_status: 'rto_completed' } },
    ]) {
      expect(sandboxDeliveryEvidence.baseline!('rto', { awb, status: 'rto_confirmed', timeline: [], ...patch }, awb)).toBe('ineligible')
      expect(classifyDelivery('rto', rtoWire, { kind: 'ok', status: 200, body: { ...rtoReceipt, ...patch } },
        { kind: 'ok', status: 200, body: rtoBase }, { kind: 'ok', status: 200, body: rtoAfter }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      expect(classifyDelivery('rto', rtoWire, { kind: 'ok', status: 200, body: rtoReceipt },
        { kind: 'ok', status: 200, body: rtoBase }, { kind: 'ok', status: 200, body: { ...rtoAfter, ...patch } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    expect(sandboxDeliveryEvidence.baseline!('rto', { ...rtoBase, rto_status: 'rto_confirmed' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('rto', { ...rtoBase, rto_status: 'rto_cancelled' }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('rto', { ...rtoBase, rto_status: 'none', data: { rto_status: 'rto_cancelled' } }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('rto', { ...rtoBase, rto_status: 'none', return_status: 'not_initiated' }, awb)).toBe('eligible')
    expect(classifyDelivery('rto', rtoWire,
      { kind: 'ok', status: 200, body: { ...rtoReceipt, rto_status: 'rto_confirmed', data: { return_status: 'RTO Confirmed' } } },
      { kind: 'ok', status: 200, body: rtoBase },
      { kind: 'ok', status: 200, body: { ...rtoAfter, rto_status: 'rto-confirmed' } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })

    // Incompatible return statuses rejected for prepaid, address, and opt-out.
    for (const badReturn of [
      { rto_status: 'rto_confirmed' },
      { return_status: 'rto_cancelled' },
      { data: { rto_status: 'rto_initiated' } },
      { result: { return_status: 'rto_completed' } },
      { rto_status: 'none', shipment: { return_status: 'rto_confirmed' } },
    ]) {
      expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...prepaidBase, ...badReturn }, awb)).toBe('ineligible')
      expect(classifyDelivery('prepaid', prepaidWire, { kind: 'ok', status: 200, body: { ...prepaidReceipt, ...badReturn } },
        { kind: 'ok', status: 200, body: prepaidBase }, { kind: 'ok', status: 200, body: prepaidAfter }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      expect(classifyDelivery('prepaid', prepaidWire, { kind: 'ok', status: 200, body: prepaidReceipt },
        { kind: 'ok', status: 200, body: prepaidBase }, { kind: 'ok', status: 200, body: { ...prepaidAfter, ...badReturn } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')

      expect(sandboxAddressEvidence.baseline({ ...addrBase, ...badReturn }, addrSent)).toBe('ineligible')
      expect(sandboxAddressEvidence.acceptsReceipt({ ...addrOkReceipt, ...badReturn }, addrSent)).toBe(false)
      expect(sandboxAddressEvidence.verify(addrOkReceipt, { ...addrOkAfter, ...badReturn }, addrSent, addrBase)).toBeNull()

      expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...optBase, ...badReturn }, awb)).toBe('ineligible')
      expect(classifyDelivery('opt_out', optWire, { kind: 'ok', status: 200, body: { ...optReceipt, ...badReturn } },
        { kind: 'ok', status: 200, body: optBase }, { kind: 'ok', status: 200, body: optAfter }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      expect(classifyDelivery('opt_out', optWire, { kind: 'ok', status: 200, body: optReceipt },
        { kind: 'ok', status: 200, body: optBase }, { kind: 'ok', status: 200, body: { ...optAfter, ...badReturn } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }

    // Legitimate inert return lifecycle states remain accepted.
    const inert = { rto_status: 'none', return_status: 'not_initiated' }
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...prepaidBase, ...inert }, awb)).toBe('eligible')
    expect(classifyDelivery('prepaid', prepaidWire, { kind: 'ok', status: 200, body: { ...prepaidReceipt, ...inert } },
      { kind: 'ok', status: 200, body: { ...prepaidBase, ...inert } },
      { kind: 'ok', status: 200, body: { ...prepaidAfter, ...inert } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    expect(sandboxAddressEvidence.verify({ ...addrOkReceipt, ...inert }, { ...addrOkAfter, ...inert }, addrSent, { ...addrBase, ...inert }))
      .toBe('sync_corroborated')
    expect(classifyDelivery('opt_out', optWire, { kind: 'ok', status: 200, body: { ...optReceipt, ...inert } },
      { kind: 'ok', status: 200, body: { ...optBase, ...inert } },
      { kind: 'ok', status: 200, body: { ...optAfter, ...inert } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
  })

  it('Finding 5: rejects conflicting or malformed nested addresses while accepting consistent duplicates', () => {
    const frozen = decodeAddress(freezeAddress(awb, targetAddress, 'cust-1'))
    const sent = { awb: frozen.awb, body: frozen.body, idempotencyKey: key }
    const partialOld = { line1: 'Old Lane', city: 'Chennai', pincode: '600010' }
    const otherOld = { line1: 'Other Lane', city: 'Chennai', pincode: '600010' }
    const base = { awb, status: 'ndr', address: partialOld, timeline: [] }
    const okReceipt = { awb, status: 'ndr', address: wireAddress }
    const okAfter = { awb, status: 'ndr', address: wireAddress, timeline: [{ event: 'address_updated' }] }

    for (const env of ['data', 'result', 'shipment'] as const) {
      expect(sandboxAddressEvidence.baseline({ ...base, [env]: { address: otherOld } }, sent)).toBe('ineligible')
      expect(sandboxAddressEvidence.baseline({ ...base, [env]: { address: null } }, sent)).toBe('ineligible')
      expect(sandboxAddressEvidence.baseline({ ...base, [env]: { address: { ...partialOld, landmark: 'Extra' } } }, sent)).toBe('ineligible')
      expect(sandboxAddressEvidence.baseline({ awb, status: 'ndr', address: wireAddress, [env]: { address: otherOld }, timeline: [] }, sent)).toBe('ineligible')
      expect(sandboxAddressEvidence.acceptsReceipt({ ...okReceipt, [env]: { address: { ...wireAddress, pincode: '600099' } } }, sent)).toBe(false)
      expect(sandboxAddressEvidence.acceptsReceipt({ ...okReceipt, [env]: { address: partialOld } }, sent)).toBe(false)
      expect(sandboxAddressEvidence.acceptsReceipt({ ...okReceipt, [env]: { address: [] } }, sent)).toBe(false)
      expect(sandboxAddressEvidence.verify(okReceipt, { ...okAfter, [env]: { address: { ...wireAddress, line1: 'Wrong' } } }, sent, base)).toBeNull()
      expect(snapshotMatches({ awb, status: 'open', address: wireAddress, [env]: { address: { ...wireAddress, city: 'Other' } } }, sent)).toBe(false)
      expect(snapshotMatches({ awb, status: 'open', address: wireAddress, [env]: { address: null } }, sent)).toBe(false)
      // Consistent duplicates remain accepted.
      expect(sandboxAddressEvidence.baseline({ ...base, [env]: { address: partialOld } }, sent)).toBe('eligible')
      expect(sandboxAddressEvidence.verify(
        { ...okReceipt, [env]: { address: wireAddress } },
        { ...okAfter, [env]: { address: wireAddress } },
        sent,
        { ...base, [env]: { address: partialOld } },
      )).toBe('sync_corroborated')
    }
    // Depth-2 conflict.
    expect(sandboxAddressEvidence.baseline({ ...base, data: { shipment: { address: otherOld } } }, sent)).toBe('ineligible')
    expect(sandboxAddressEvidence.acceptsReceipt({ ...okReceipt, data: { result: { address: partialOld } } }, sent)).toBe(false)
    expect(sandboxAddressEvidence.verify(okReceipt, { ...okAfter, result: { data: { address: otherOld } } }, sent, base)).toBeNull()
    expect(snapshotMatches({ awb, status: 'open', address: wireAddress, shipment: { data: { address: otherOld } } }, sent)).toBe(false)
  })

  it('Finding 6: allows staged RTO instruction booleans while rejecting false initiation or true completion claims', () => {
    const wire = deliveryWire('rto', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr',
      rto_initiated: false, rto_completed: false, return_completed: false, returned: false,
      timeline: [{ event: 'delivery_failed' }] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'rto_confirmed',
      rto_initiated: true, rto_completed: false } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'rto_confirmed',
      rto_initiated: true, rto_completed: false, return_completed: false, returned: false,
      timeline: [{ event: 'delivery_failed' }, { event: 'rto_confirmed' }] } }

    expect(sandboxDeliveryEvidence.baseline!('rto', before.body, awb)).toBe('eligible')
    expect(sandboxDeliveryEvidence.baseline!('rto', after.body, awb)).toBe('already_applied')
    expect(sandboxDeliveryEvidence.baseline!('rto', { awb, status: 'ndr', rto_initiated: false, rto_completed: true, timeline: [] }, awb))
      .toBe('ineligible')
    expect(classifyDelivery('rto', wire, receipt, before, after, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })

    // False initiation or true physical completion or non-boolean flags fail closed.
    for (const bad of [
      { rto_initiated: false },
      { return_initiated: false },
      { rto: false },
      { is_rto: false },
      { data: { rto_initiated: false } },
      { rto_completed: true },
      { return_completed: true },
      { returned: true },
      { data: { returned: true } },
      { rto_initiated: 'true' },
      { rto_completed: 'false' },
    ]) {
      expect(classifyDelivery('rto', wire, { ...receipt, body: { ...receipt.body, ...bad } },
        before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      expect(classifyDelivery('rto', wire, receipt,
        before, { ...after, body: { ...after.body, ...bad } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    // Still requires genuinely new confirmation event.
    expect(classifyDelivery('rto', wire, receipt, before,
      { ...after, body: { ...after.body, timeline: [{ event: 'delivery_failed' }] } },
      sandboxDeliveryEvidence).classification).toBe('unconfirmed')
  })

  it('Commit 15E F1: blocks camelCase, acronym and punctuation-separated negative opt-out events', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    for (const event of [
      'optOutFailed', 'opt-out.failed', 'opt_out:denied', 'rtoConfirmed', 'RTOConfirmed', 'rto.cancelled', 'rto/completed',
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification, event).toBe('unconfirmed')
    }
    const okAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true,
      timeline: [{ event: 'provider_unknown_optout_event' }] } }
    expect(classifyDelivery('opt_out', wire, receipt, before, okAfter, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
  })

  it('Commit 15E F2: rejects contradictory payment-link fields across envelopes while allowing absent optional fields', () => {
    const wire = deliveryWire('prepaid', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'cod', timeline: [] } }
    const okReceipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_link: sentinelUrl } }
    const okAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_url: sentinelUrl, timeline: [{ event: 'payment_link_sent' }] } }
    for (const conflict of [
      { data: { payment_link: false } },
      { data: { payment_url: '' } },
      { result: { checkout_url: null } },
      { shipment: { pay_url: '   ' } },
      { payment_url: 123 },
      { data: { payment_link: 123 } },
      { payment_url: true },
    ]) {
      expect(classifyDelivery('prepaid', wire,
        { ...okReceipt, body: { ...okReceipt.body, ...conflict } }, before, okAfter, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      expect(classifyDelivery('prepaid', wire,
        okReceipt, before, { ...okAfter, body: { ...okAfter.body, ...conflict } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    // Coherent absent/inactive link fields on COD baseline remain eligible; active or conflicting links fail closed.
    for (const patch of [{ payment_link: null }, { payment_link: false }, { payment_url: '' }]) {
      expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, ...patch }, awb)).toBe('eligible')
    }
    for (const patch of [
      { payment_link: sentinelUrl, data: { payment_url: '' } },
      { payment_link: 123 },
      { payment_url: false },
    ]) {
      expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, ...patch }, awb)).toBe('ineligible')
    }
  })

  it('Commit 15E F3: classifies coherent already-applied statuses strictly without allowing status-only or contradictory states', () => {
    for (const body of [
      { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', timeline: [] },
      { awb, status: 'payment_link_sent', payment_mode: 'prepaid_pending', timeline: [] },
      { awb, status: 'payment_link_sent', payment_mode: 'prepaid', payment_link: sentinelUrl, timeline: [] },
    ]) {
      expect(sandboxDeliveryEvidence.baseline!('prepaid', body, awb)).toBe('already_applied')
    }
    for (const bad of [
      { awb, status: 'prepaid_pending', payment_mode: 'cod', timeline: [] },
      { awb, status: 'payment_link_sent', timeline: [] },
      { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', payment_link_sent: false, timeline: [] },
      { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', payment_link: false, timeline: [] },
      { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', payment_link: sentinelUrl, data: { payment_url: '' }, timeline: [] },
      { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', payment_link: 123, timeline: [] },
      { awb, status: 'ok', payment_mode: 'prepaid_pending', timeline: [] },
    ]) {
      expect(sandboxDeliveryEvidence.baseline!('prepaid', bad, awb)).toBe('ineligible')
    }
    for (const status of ['opted_out', 'opt_out', 'suppressed']) {
      expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status, opted_out: true, timeline: [] }, awb)).toBe('already_applied')
      expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status, timeline: [] }, awb)).toBe('ineligible')
      expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status, opted_out: false, timeline: [] }, awb)).toBe('ineligible')
      expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status, opted_out: true, suppressed: false, timeline: [] }, awb)).toBe('ineligible')
    }
    expect(sandboxDeliveryEvidence.baseline!('opt_out', { awb, status: 'ok', opted_out: true, timeline: [] }, awb)).toBe('ineligible')
  })

  it('Commit 15E F4: rejects keyed address HTTP 202 and incompatible POST statuses even with keyed read-back', async () => {
    const sent = { ...decodeAddress(freezeAddress(awb, targetAddress, 'cust-1')), idempotencyKey: key }
    const before = { awb, status: 'ndr', address: { line1: 'Old Lane', city: 'Chennai', pincode: '600010' }, timeline: [] }
    const keyed202 = { awb, updated: true, idempotency_key: key, address: wireAddress }
    const keyedSnapshot = { awb, status: 'ndr', address: wireAddress, address_update: keyed202 }
    const budget = { signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000, remainingMs: () => 5000 }

    expect(describeAddressReceipt(keyed202, sent, 202).receipt_kind).toBe('unconfirmed')
    for (const withEvidence of [false, true]) {
      const client = createAddressClient(async (_url, init) => init?.method === 'POST'
        ? Response.json(keyed202, { status: 202 })
        : Response.json(keyedSnapshot, { status: 200 }),
      createTmsReliability(), withEvidence ? { evidence: sandboxAddressEvidence } : undefined)
      expect(await client.write(apiKey, async () => sent, budget, async () => true, undefined, before)).toBe('unconfirmed')
    }

    for (const postBody of [
      { awb, status: 'rto_confirmed', address: wireAddress },
      { awb, status: 'rtoConfirmed', address: wireAddress },
      { awb, outcome: 'RTOConfirmed', address: wireAddress },
      { awb, data: { status: 'rto.cancelled' }, address: wireAddress },
      { awb, shipment: { result: { status: 'prepaid_pending' } }, address: wireAddress },
      { awb, result: { outcome: 'payment_link_sent' }, address: wireAddress },
      { awb, data: { status: 'opted_out' }, address: wireAddress },
      { awb, address_update: { status: 'suppressed' }, address: wireAddress },
    ]) {
      const client = createAddressClient(async (_url, init) => init?.method === 'POST'
        ? Response.json(postBody, { status: 200 })
        : Response.json(keyedSnapshot, { status: 200 }),
      createTmsReliability(), { evidence: sandboxAddressEvidence })
      expect(await client.write(apiKey, async () => sent, budget, async () => true, undefined, before)).toBe('unconfirmed')
    }

    // Legitimate POST status 'ndr' with keyed read-back continues to confirm.
    const okClient = createAddressClient(async (_url, init) => init?.method === 'POST'
      ? Response.json({ awb, status: 'ndr', address: wireAddress }, { status: 200 })
      : Response.json(keyedSnapshot, { status: 200 }),
    createTmsReliability(), { evidence: sandboxAddressEvidence })
    let evSource: string | undefined
    expect(await okClient.write(apiKey, async () => sent, budget, async () => true, undefined, before,
      source => { evSource = source })).toBe('confirmed')
    expect(evSource).toBe('keyed_readback')
  })

  it('Commit 15E F7: matches RTOConfirmed acronym splitting in eval-verify-actions independently', () => {
    for (const event of ['RTOConfirmed', 'rtoConfirmed', 'rto-confirmed', 'RTO Confirmed']) {
      expect(sanitizeActionSnapshot('rto', awb, 200, { awb, status: event, timeline: [{ event }] }).matching_event_count, event).toBe(1)
    }
    for (const event of ['rto_cancelled', 'rto_pending', 'rto_not_confirmed', 'confirmed_rto', 'https://pay.invalid/rto/confirmed']) {
      expect(sanitizeActionSnapshot('rto', awb, 200, { awb, status: 'ndr', timeline: [{ event }] }).matching_event_count, event).toBe(0)
    }
  })

  it('Commit 15F 1A: rejects opt-out failure, reversal, resubscription and incompatible lifecycle events without widening positive matchers', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    for (const event of [
      'opt_out_failed!', 'RTO_NOT_CONFIRMED', 'rtoInitiated', 'reSubscribed',
      'optOutFailed!', 'opt_out_reverted', 'opt_out_reversed', 'opt_out_revoked',
      'opt_out_not_applied', 'opt_out_not_confirmed', 'not_suppressed', 'un_suppressed',
      'de_suppressed', 're_subscribed', 're_subscribe', 'reOptIn', 're_opt_in', 're_enabled',
      'reactivated', 'returnInitiated', 'payment_link_sent', 'address_updated',
      'reattempt_scheduled', 'opt_out_in_progress', 'rolled_back', 'not_unsubscribed',
      'do_not_opt_out', 'rto_failed!',
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification, event).toBe('unconfirmed')
    }
    // Nested event conflicts also fail closed.
    for (const entry of [
      { event: 'opted_out', data: { event: 'reSubscribed' } },
      { event: 'ndr', status: 'rtoInitiated' },
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [entry] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    }
    // Affirmative RTO token matching stays strictly bounded against extra punctuation.
    for (const badRto of ['rto_confirmed!', 'rto(confirmed)', 'rto,confirmed', 'rto;confirmed']) {
      expect(isRtoConfirmedToken(badRto), badRto).toBe(false)
    }
    // Legitimate unknown, non-contradictory provider metadata and false-to-true transition remain accepted.
    for (const event of [
      'provider_unknown_optout_event', 'do_not_contact', 'do_not_contact_updated',
      'unsubscribed', 'un_subscribed', 'suppression_recorded', 'contact_preference_updated',
      'dnc_enabled', 'adopting_preference_saved',
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence), event)
        .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    }
  })

  it('Commit 15G: rejects explicit outreach, messaging and contact resumption events while preserving valid opt-out metadata', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    for (const event of [
      'outreach_resumed', 'outreachResumed', 'messaging_resumed', 'contact_resumed',
      'OUTREACH-RESUMED', 'outreach_resumed!', 'messagingResumed', 'contactResumed',
      'communication_resumed', 'notifications_resumed', 'resumed_outreach',
      'resume_contact', 'resume_messaging', 'outreachresumed',
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence).classification, event).toBe('unconfirmed')
    }
    // Nested resumption event also fails closed.
    const nestedAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true,
      timeline: [{ event: 'opted_out', data: { event: 'outreach_resumed' } }] } }
    expect(classifyDelivery('opt_out', wire, receipt, before, nestedAfter, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    // Valid suppression events and unrelated metadata remain accepted.
    for (const event of [
      'outreach_suppressed', 'messaging_disabled', 'contact_stopped',
      'provider_unknown_optout_event', 'do_not_contact_updated', 'resume_metadata_updated',
    ]) {
      const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, after, sandboxDeliveryEvidence), event)
        .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    }
    // Positive RTO matcher remains unchanged.
    expect(isRtoConfirmedToken('rto_confirmed')).toBe(true)
    expect(isRtoConfirmedToken('rto_confirmed!')).toBe(false)
  })

  it('Commit 15F 1B: requires an actual boolean for payment_link_sent across envelopes, settlement and baselines', () => {
    const wire = deliveryWire('prepaid', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'cod', timeline: [] } }
    const okReceipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_link: sentinelUrl } }
    const okAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', payment_mode: 'prepaid_pending',
      payment_url: sentinelUrl, timeline: [{ event: 'payment_link_sent' }] } }
    const already = { awb, status: 'prepaid_pending', payment_mode: 'prepaid_pending', timeline: [] }
    const malformedValues = ['false', 'true', null, 0, 1, [], [true], {}] as const

    for (const bad of malformedValues) {
      for (const patch of [
        { payment_link_sent: bad },
        { data: { payment_link_sent: bad } },
        { result: { payment_link_sent: bad } },
        { shipment: { payment_link_sent: bad } },
        { data: { shipment: { payment_link_sent: bad } } },
      ]) {
        expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, ...patch }, awb)).toBe('ineligible')
        expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...already, ...patch }, awb)).toBe('ineligible')
        expect(classifyDelivery('prepaid', wire, { ...okReceipt, body: { ...okReceipt.body, ...patch } },
          before, okAfter, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
        expect(classifyDelivery('prepaid', wire, okReceipt,
          before, { ...okAfter, body: { ...okAfter.body, ...patch } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
      }
    }
    // Cross-envelope boolean contradiction fails closed everywhere.
    const conflict = { payment_link_sent: true, data: { payment_link_sent: false } }
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, ...conflict }, awb)).toBe('ineligible')
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...already, ...conflict }, awb)).toBe('ineligible')
    expect(classifyDelivery('prepaid', wire, { ...okReceipt, body: { ...okReceipt.body, ...conflict } },
      before, okAfter, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    expect(classifyDelivery('prepaid', wire, okReceipt,
      before, { ...okAfter, body: { ...okAfter.body, ...conflict } }, sandboxDeliveryEvidence).classification).toBe('unconfirmed')
    // Coherent boolean values and absent optional fields stay preserved.
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, payment_link_sent: false }, awb)).toBe('eligible')
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...before.body, payment_link_sent: false, data: { payment_link_sent: false } }, awb)).toBe('eligible')
    expect(sandboxDeliveryEvidence.baseline!('prepaid', { ...already, payment_link_sent: true }, awb)).toBe('already_applied')
    expect(sandboxDeliveryEvidence.baseline!('prepaid', already, awb)).toBe('already_applied')
    expect(classifyDelivery('prepaid', wire,
      { ...okReceipt, body: { ...okReceipt.body, payment_link_sent: true } }, before,
      { ...okAfter, body: { ...okAfter.body, payment_link_sent: true, data: { payment_link_sent: true } } },
      sandboxDeliveryEvidence)).toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
  })

  it('Commit 19A: rejects non-boolean suppression aliases across baselines, receipts, read-back, timelines and inspector', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    const after = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event: 'opted_out' }] } }
    const nonBooleanValues = ['false', 'true', 'no', null, 0, 1, [], {}] as const
    const aliasFields = ['suppressed', 'is_suppressed', 'opt_out', 'is_opted_out', 'do_not_contact', 'dnc', 'dnd', 'unsubscribed'] as const

    for (const value of nonBooleanValues) {
      for (const field of aliasFields) {
        const patch = { [field]: value }
        expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...before.body, ...patch }, awb), `baseline false ${field}=${JSON.stringify(value)}`).toBe('ineligible')
        expect(sandboxDeliveryEvidence.baseline!('opt_out', { ...after.body, ...patch }, awb), `baseline true ${field}=${JSON.stringify(value)}`).toBe('ineligible')
        expect(classifyDelivery('opt_out', wire, { ...receipt, body: { ...receipt.body, ...patch } },
          before, after, sandboxDeliveryEvidence).classification, `receipt ${field}=${JSON.stringify(value)}`).toBe('unconfirmed')
        expect(classifyDelivery('opt_out', wire, receipt,
          before, { ...after, body: { ...after.body, ...patch } }, sandboxDeliveryEvidence).classification, `after ${field}=${JSON.stringify(value)}`).toBe('unconfirmed')
        expect(classifyDelivery('opt_out', wire, receipt, before,
          { ...after, body: { ...after.body, timeline: [{ event: 'opted_out', ...patch }] } },
          sandboxDeliveryEvidence).classification, `timeline ${field}=${JSON.stringify(value)}`).toBe('unconfirmed')
        expect(inspectOptOutState({ ...after.body, ...patch }, awb, key).remote_state,
          `inspect true ${field}=${JSON.stringify(value)}`).toBe('contradictory')
        expect(inspectOptOutState({ ...before.body, ...patch }, awb, key).remote_state,
          `inspect false ${field}=${JSON.stringify(value)}`).toBe('contradictory')
        expect(inspectOptOutState({ awb, status: 'ndr', opted_out: true, timeline: [{ event: 'ndr', ...patch }] }, awb, key).remote_state,
          `inspect entry ${field}=${JSON.stringify(value)}`).toBe('contradictory')
      }
    }
    expect(classifyDelivery('opt_out', wire, receipt, before,
      { ...after, body: { ...after.body, suppressed: true, dnc: true } }, sandboxDeliveryEvidence))
      .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
  })

  it('Commit 19A: classifies contradictory timeline suppression booleans symmetrically in inspectOptOutState', () => {
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: true, timeline: [{ event: 'ndr', opted_out: false }] }, awb, key).remote_state)
      .toBe('contradictory')
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: true, timeline: [{ event: 'ndr', suppressed: false }] }, awb, key).remote_state)
      .toBe('contradictory')
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: false, timeline: [{ event: 'opted_out', opted_out: true }] }, awb, key).remote_state)
      .toBe('contradictory')
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: false, timeline: [{ event: 'ndr', suppressed: true }] }, awb, key).remote_state)
      .toBe('contradictory')
    expect(inspectOptOutState({ awb, status: 'ndr', timeline: [{ event: 'ndr', opted_out: true, suppressed: false }] }, awb, key).remote_state)
      .toBe('contradictory')
    expect(inspectOptOutState({ awb, status: 'ndr', opted_out: false, timeline: [{ event: 'delivery_failed' }] }, awb, key))
      .toMatchObject({ remote_state: 'not_suppressed_observed', timeline_state: 'valid', causation_proven: false })
  })

  it('Commit 19A: rejects explicit suppression removal, opt-out reversal and channel-resumption events', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    for (const event of [
      'suppression_removed', 'suppression_cleared', 'suppression_deleted', 'suppression_lifted',
      'suppression_disabled', 'suppression_expired', 'remove_suppression', 'clear_suppression',
      'delete_suppression', 'lift_suppression',
      'opt_out_removed', 'opt_out_cleared', 'opt_out_deleted', 'opt_out_disabled',
      'opt_out_lifted', 'opt_out_unset', 'opt_out_off', 'opt_out_expired',
      'remove_opt_out', 'disable_opt_out', 'opted_out_removed',
      'dnc_removed', 'dnd_cleared', 'dnc_off',
      'outreach_enabled', 'messaging_enabled', 'contact_enabled', 'notifications_enabled',
      'outreach_restarted', 'messaging_restarted', 'contact_unblocked', 'enable_outreach',
      'restart_messaging',
    ]) {
      const badAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, badAfter, sandboxDeliveryEvidence).classification, event)
        .toBe('unconfirmed')
    }
    for (const event of [
      'outreach_suppressed', 'messaging_disabled', 'contact_stopped',
      'dnc_enabled', 'do_not_contact_updated', 'un_subscribed',
      'suppression_recorded', 'resume_metadata_updated',
    ]) {
      const okAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, okAfter, sandboxDeliveryEvidence), event)
        .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    }
  })

  it('Commit 19A repair: rejects do_not_contact and do_not_disturb removal/reversal events', () => {
    const wire = deliveryWire('opt_out', awb, key)
    const before = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true } }
    for (const event of [
      'do_not_contact_removed',
      'do_not_contact_cleared',
      'do_not_contact_disabled',
      'do_not_contact_lifted',
      'do_not_contact_expired',
      'do_not_contact_off',
      'do_not_contact_deleted',
      'do_not_contact_unset',
      'do_not_contact_inactive',
      'remove_do_not_contact',
      'disable_do_not_contact',
      'do_not_disturb_removed',
      'do_not_disturb_disabled',
    ]) {
      const badAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, badAfter, sandboxDeliveryEvidence).classification, event)
        .toBe('unconfirmed')
    }
    for (const event of [
      'do_not_contact_updated',
      'dnc_enabled',
      'messaging_disabled',
      'resume_metadata_updated',
    ]) {
      const okAfter = { kind: 'ok' as const, status: 200, body: { awb, status: 'ndr', opted_out: true, timeline: [{ event }] } }
      expect(classifyDelivery('opt_out', wire, receipt, before, okAfter, sandboxDeliveryEvidence), event)
        .toMatchObject({ classification: 'confirmed', evidence_source: 'sync_corroborated' })
    }
  })
})
