import { describe, expect, it } from 'vitest'
import { classifyEventCategory, compareContractDiscovery, projectContractDiscovery } from '../scripts/phase3-evidence.ts'
import { classifyDelivery, deliveryWire } from '../server/tms/delivery-actions.ts'
import { probe } from '../scripts/phase3-probe.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const requestKey = '11111111-2222-4333-8444-555555555555'
const providerReqId = 'PROVIDER-REQ-ID-SENTINEL'
const secretText = 'CUSTOMER-NAME-SENTINEL 99 Private St 600010 2026-12-25T10:00:00Z https://pay.invalid/SECRET'

describe('phase3 contract discovery projection', () => {
  it('normalizes technical status, outcome and payment_mode tokens conservatively', () => {
    const result = compareContractDiscovery(
      { awb: 'AWB-SENTINEL', status: 'NDR Open', payment_mode: 'Cash on Delivery', timeline: [] },
      { awb: 'AWB-SENTINEL', status: 'Accepted', outcome: 'Payment-Link Sent', payment_mode: 'PRE-PAID',
        payment_url: 'https://pay.invalid/SECRET-URL', idempotency_key: requestKey },
      { awb: 'AWB-SENTINEL', status: 'RTO - Initiated', outcome: 'Completed', payment_mode: 'Payment Link Pending',
        timeline: [{ event_type: 'Payment Link  Sent', idempotency_key: requestKey }] },
      requestKey,
    )

    expect(result.diagnostic_only).toBe(true)
    expect(result.shipment_status_vs_outcome.before_statuses).toEqual({ status: 'ndr_open' })
    expect(result.shipment_status_vs_outcome.receipt_statuses).toEqual({ status: 'accepted' })
    expect(result.shipment_status_vs_outcome.receipt_outcomes).toEqual({ outcome: 'payment_link_sent' })
    expect(result.shipment_status_vs_outcome.after_statuses).toEqual({ status: 'rto_initiated' })
    expect(result.payment_signals).toMatchObject({
      mode_before: { present: true, type: 'string', category: 'cash_on_delivery', family: 'cod' },
      mode_receipt: { present: true, type: 'string', category: 'prepaid', family: 'prepaid' },
      mode_after: { present: true, type: 'string', category: 'payment_link_pending', family: 'payment_link_pending' },
      receipt_mode_indicates_conversion: true,
      after_mode_transition_observed: false,
      conversion_observed: false,
      link_initiation_observed: true,
      payment_link_field_present_in_receipt: true,
      payment_link_field_present_in_after: false,
    })
    expect(result.return_signals.initiation_observed).toBe(true)
    expect(result.return_signals.completion_observed).toBe(false)
    expect(result.request_identifiers.receipt.idempotency_key).toEqual({ type: 'string', matches_request_key: true })
    expect(result.timeline.new_recognized_events[0]).toMatchObject({
      is_new: true,
      event_category: 'payment_link_initiation',
      recognized_fields: { event_type: 'payment_link_sent' },
      has_matching_request_key: true,
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/SENTINEL|SECRET|pay\.invalid|AWB-SENTINEL/u)
    expect(serialized).not.toContain(requestKey)
  })

  it('distinguishes payment conversion from payment-link initiation and online paid modes', () => {
    const converted = compareContractDiscovery(
      { payment_mode: 'cod', timeline: [] },
      { status: 'ok', idempotency_key: requestKey },
      { payment_mode: 'UPI', timeline: [{ event: 'cod_to_online' }] },
      requestKey,
    )
    expect(converted.payment_signals).toMatchObject({
      mode_before: { category: 'cod', family: 'cod' },
      mode_after: { category: 'upi', family: 'online_paid' },
      conversion_observed: true,
      link_initiation_observed: false,
    })

    const linkOnly = compareContractDiscovery(
      { payment_mode: 'cod', timeline: [] },
      { status: 'requested', payment_status: 'awaiting_payment' },
      { payment_mode: 'payment_pending', timeline: [{ action: 'payment_link_created' }] },
      requestKey,
    )
    expect(linkOnly.payment_signals).toMatchObject({
      mode_after: { category: 'payment_pending', family: 'payment_link_pending' },
      conversion_observed: false,
      link_initiation_observed: true,
    })
  })

  it('distinguishes return initiation from return completion', () => {
    const initiated = compareContractDiscovery(
      { status: 'open', timeline: [] },
      { status: 'rto_requested' },
      { status: 'rto_initiated', rto_initiated: true, timeline: [{ type: 'rto_approved' }] },
      requestKey,
    )
    expect(initiated.return_signals.initiation_observed).toBe(true)
    expect(initiated.return_signals.completion_observed).toBe(false)
    expect(initiated.return_signals.booleans_after.any_true).toBe(true)

    const completed = compareContractDiscovery(
      { status: 'rto_initiated', timeline: [] },
      { status: 'ok' },
      { status: 'returned_to_origin', timeline: [{ event_name: 'return_completed' }] },
      requestKey,
    )
    expect(completed.return_signals.completion_observed).toBe(true)
    expect(classifyEventCategory('rto_initiated')).toBe('return_initiation')
    expect(classifyEventCategory('return_completed')).toBe('return_completion')
  })

  it('tracks known boolean opt-out and suppression fields and conflicts', () => {
    const result = compareContractDiscovery(
      { status: 'open', opted_out: false, timeline: [] },
      { status: 'accepted', request_id: providerReqId },
      {
        status: 'open',
        opted_out: true,
        suppressed: true,
        data: { do_not_contact: false },
        timeline: [{ action_type: 'contact_suppressed', request_id: providerReqId }],
      },
      requestKey,
    )
    expect(result.opt_out_signals.suppression_observed).toBe(true)
    expect(result.opt_out_signals.booleans_before).toMatchObject({ any_true: false, any_false: true, conflicting: false })
    expect(result.opt_out_signals.booleans_after).toMatchObject({
      any_true: true,
      any_false: true,
      conflicting: true,
      fields: {
        opted_out: { type: 'boolean', value: true },
        suppressed: { type: 'boolean', value: true },
        'data.do_not_contact': { type: 'boolean', value: false },
      },
    })
    expect(result.request_identifiers.receipt_identifier_matched_in_after).toEqual({
      matched: true,
      fields: ['timeline[].request_id'],
    })
    expect(result.timeline.new_recognized_events[0]).toMatchObject({
      is_new: true,
      event_category: 'opt_out_suppression',
      matching_request_id_fields: ['request_id'],
    })
    expect(JSON.stringify(result)).not.toContain(providerReqId)
  })

  it('tracks address update request vs applied categories', () => {
    const result = compareContractDiscovery(
      { status: 'open', timeline: [] },
      { status: 'address_update_requested', updated: false },
      { status: 'open', address_updated: true, timeline: [{ event: 'address_corrected' }] },
      requestKey,
    )
    expect(result.address_signals).toMatchObject({
      update_request_observed: true,
      update_applied_observed: true,
      booleans_receipt: { any_false: true },
      booleans_after: { any_true: true },
    })
  })

  it('detects new events under reordered arrays and duplicate entries and reports unknown discriminator types without leaking values', () => {
    const existing = { event: 'ndr', note: secretText, unknownPropSentinel: secretText }
    const unknownNew = {
      event_type: 'CUSTOM_RTO_INITIATED_SENTINEL',
      code: 42,
      kind: null,
      note: secretText,
      timestamp: '2026-12-25T10:00:00Z',
      secretKeySentinel: secretText,
    }
    const result = compareContractDiscovery(
      { events: [existing] },
      { status: 'ok' },
      // Provider prepends new events and repeats an existing event.
      { events: [unknownNew, existing, existing] },
      requestKey,
    )
    expect(result.timeline).toMatchObject({
      before: { source_status: 'array', source_field: 'events', entry_count: 1, truncated: false },
      after: { source_status: 'array', source_field: 'events', entry_count: 3, truncated: false },
      entry_count_delta: 2,
      new_entry_count: 2,
      total_unknown_event_count: 1,
      new_unknown_event_count: 1,
    })
    expect(result.timeline.new_unknown_events).toEqual([{
      is_new: true,
      entry_type: 'object',
      recognized: false,
      event_category: 'unrecognized',
      discriminators: { event_type: 'string', code: 'number', kind: 'null' },
      recognized_fields: {},
      has_matching_request_key: null,
      matching_request_id_fields: [],
      known_boolean_fields: {},
      unknown_field_count: 3,
    }])
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/SENTINEL|Private St|600010|2026-12-25|unknownProp|secretKey|CUSTOM_RTO/u)
  })

  it('never leaks huge strings, substring matches, ambiguous containers, or unknown keys', () => {
    const longToken = 'rto_initiated_' + 'X'.repeat(120)
    const projection = projectContractDiscovery({
      status: longToken,
      payment_mode: 'SECRET_PREPAID_SENTINEL',
      timeline: [],
      events: [],
      custom_key_sentinel: secretText,
    }, requestKey)
    expect(projection.statuses).toEqual({ status: 'unrecognized' })
    expect(projection.payment_mode).toMatchObject({ category: 'unrecognized', family: 'unrecognized' })
    expect(projection.timeline).toMatchObject({ source_status: 'ambiguous', source_field: null, entry_count: null })
    expect(JSON.stringify(projection)).not.toMatch(/SENTINEL|XXXXXX|custom_key|rto_initiated/u)
  })

  it('never treats truncated timelines as complete diffs', () => {
    const entries = Array.from({ length: 257 }, (_, i) => ({ event: 'ndr', code: i }))
    const result = compareContractDiscovery({ timeline: entries }, { status: 'ok' }, { timeline: entries }, requestKey)
    expect(result.timeline).toMatchObject({
      before: { source_status: 'array', entry_count: 257, truncated: true },
      after: { source_status: 'array', entry_count: 257, truncated: true },
      new_entry_count: null,
      new_unknown_events: [],
    })
  })

  it('never turns candidate discovery signals into runtime confirmation', async () => {
    const awb = 'SYNTHETIC-CANDIDATE-AWB'
    const wire = deliveryWire('opt_out', awb, requestKey)
    const before = { kind: 'ok' as const, body: { awb, status: 'open', opted_out: false, timeline: [] } }
    const receipt = { kind: 'ok' as const, status: 200, body: { awb, status: 'opted_out', idempotency_key: requestKey } }
    const after = { kind: 'ok' as const, body: {
      awb, status: 'opted_out', opted_out: true, suppressed: true,
      timeline: [{ event: 'opted_out', idempotency_key: requestKey }],
    } }

    const discovery = compareContractDiscovery(before.body, receipt.body, after.body, requestKey)
    expect(discovery.diagnostic_only).toBe(true)
    expect(discovery.opt_out_signals.suppression_observed).toBe(true)
    expect(classifyDelivery('opt_out', wire, receipt, before, after).classification).toBe('unconfirmed')

    const ndr = { awb, ndr_id: 'fixture', reason_code: 'CUSTOMER_NOT_REACHABLE', attempted_at: '2026-12-24T00:00:00Z' }
    let posted = false
    const result = await probe(['--sandbox', '--case', 'opt-out', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        posted = true
        return Response.json({ awb, status: 'opted_out', idempotency_key: new Headers(init.headers).get('idempotency-key') })
      }
      return Response.json(posted
        ? { awb, status: 'opted_out', opted_out: true, suppressed: true, timeline: [{ event: 'opted_out' }] }
        : { awb, status: 'open', opted_out: false, timeline: [] })
    }, createTmsReliability(), 'SYNTHETIC-KEY')

    expect(result).toMatchObject({
      ok: false,
      classification: 'unconfirmed',
      missing: 'verified_exact_effect',
      contract_discovery: {
        diagnostic_only: true,
        opt_out_signals: { suppression_observed: true },
      },
    })
  })

  it('ignores unchanged pre-existing payment_statuses, return_statuses and payment_mode links', () => {
    const paymentUnchanged = compareContractDiscovery(
      { payment_mode: 'payment_link_pending', payment_status: 'payment_completed', payment_link_status: 'payment_link_sent', timeline: [] },
      { status: 'ok' },
      { payment_mode: 'payment_link_pending', payment_status: 'payment_completed', payment_link_status: 'payment_link_sent', timeline: [] },
      requestKey,
    )
    expect(paymentUnchanged.payment_signals).toMatchObject({
      conversion_observed: false,
      link_initiation_observed: false,
      payment_link_field_present_in_receipt: false,
      payment_link_field_present_in_after: false,
    })

    const returnUnchanged = compareContractDiscovery(
      { status: 'open', rto_status: 'rto_initiated', return_status: 'return_completed', timeline: [] },
      { status: 'ok' },
      { status: 'open', rto_status: 'rto_initiated', return_status: 'return_completed', timeline: [] },
      requestKey,
    )
    expect(returnUnchanged.return_signals).toMatchObject({
      initiation_observed: false,
      completion_observed: false,
    })

    const nestedReturnUnchanged = compareContractDiscovery(
      { status: 'open', return_status: 'rto_initiated', timeline: [] },
      { status: 'ok' },
      { status: 'open', data: { return_status: 'rto_initiated' }, timeline: [] },
      requestKey,
    )
    expect(nestedReturnUnchanged.return_signals.initiation_observed).toBe(false)
  })

  it('requires typed non-empty new payment-link evidence and handles payment_link_sent consistently', () => {
    const nullAndUnchanged = compareContractDiscovery(
      { payment_mode: 'cod', payment_link: null, payment_url: 'https://pay.invalid/OLD-SECRET', timeline: [] },
      { payment_link: null, payment_url: '   ', checkout_url: false },
      { payment_mode: 'cod', payment_link: null, payment_url: 'https://pay.invalid/OLD-SECRET', timeline: [] },
      requestKey,
    )
    expect(nullAndUnchanged.payment_signals).toMatchObject({
      link_initiation_observed: false,
      payment_link_field_present_in_receipt: false,
      payment_link_field_present_in_after: false,
    })
    expect(JSON.stringify(nullAndUnchanged)).not.toMatch(/OLD-SECRET|pay\.invalid/u)

    const invalidTypedValues = compareContractDiscovery(
      { payment_mode: 'cod', timeline: [] },
      {
        payment_link: { nested: 'https://pay.invalid/OBJ-SECRET' },
        payment_url: ['https://pay.invalid/ARR-SECRET'],
        checkout_url: 12345,
        pay_url: true,
      },
      {
        payment_mode: 'cod',
        payment_link: 99,
        payment_url: true,
        checkout_url: { url: 'https://pay.invalid/OBJ2-SECRET' },
        pay_url: [],
      },
      requestKey,
    )
    expect(invalidTypedValues.payment_signals).toMatchObject({
      link_initiation_observed: false,
      payment_link_field_present_in_receipt: false,
      payment_link_field_present_in_after: false,
    })
    expect(JSON.stringify(invalidTypedValues)).not.toMatch(/SECRET|pay\.invalid|12345/u)

    const preExistingBoolLink = compareContractDiscovery(
      { payment_mode: 'cod', payment_link: true, payment_link_sent: true, timeline: [] },
      { payment_link_sent: true },
      { payment_mode: 'cod', payment_link: true, payment_link_sent: true, timeline: [] },
      requestKey,
    )
    expect(preExistingBoolLink.payment_signals).toMatchObject({
      link_initiation_observed: false,
      payment_link_field_present_in_after: false,
    })

    const newlySentBool = compareContractDiscovery(
      { payment_mode: 'cod', payment_link_sent: false, timeline: [] },
      { status: 'ok' },
      { payment_mode: 'cod', payment_link_sent: true, timeline: [] },
      requestKey,
    )
    expect(newlySentBool.payment_signals.link_initiation_observed).toBe(true)

    const newlyPresentUrl = compareContractDiscovery(
      { payment_mode: 'cod', payment_url: null, timeline: [] },
      { status: 'ok' },
      { payment_mode: 'cod', payment_url: 'https://pay.invalid/NEW-SECRET', timeline: [] },
      requestKey,
    )
    expect(newlyPresentUrl.payment_signals).toMatchObject({
      link_initiation_observed: true,
      payment_link_field_present_in_receipt: false,
      payment_link_field_present_in_after: true,
    })
    expect(JSON.stringify(newlyPresentUrl)).not.toMatch(/NEW-SECRET|pay\.invalid/u)

    const newlyTrueLinkFlag = compareContractDiscovery(
      { payment_mode: 'cod', payment_link: false, timeline: [] },
      { payment_link: true },
      { payment_mode: 'cod', payment_link: false, timeline: [] },
      requestKey,
    )
    expect(newlyTrueLinkFlag.payment_signals).toMatchObject({
      link_initiation_observed: true,
      payment_link_field_present_in_receipt: true,
      payment_link_field_present_in_after: false,
    })
  })

  it('separates receipt-only payment_mode from actual before-to-after conversion', () => {
    const remainedCod = compareContractDiscovery(
      { payment_mode: 'cod', timeline: [] },
      { status: 'ok', payment_mode: 'prepaid', outcome: 'payment_mode_changed' },
      { payment_mode: 'cod', timeline: [] },
      requestKey,
    )
    expect(remainedCod.payment_signals).toMatchObject({
      mode_before: { family: 'cod' },
      mode_receipt: { family: 'prepaid' },
      mode_after: { family: 'cod' },
      receipt_mode_indicates_conversion: true,
      receipt_outcome_or_status_indicates_conversion: true,
      after_mode_transition_observed: false,
      conversion_observed: false,
    })

    const missingAfterMode = compareContractDiscovery(
      { payment_mode: 'cod', timeline: [] },
      { status: 'ok', payment_mode: 'prepaid' },
      { status: 'open', timeline: [] },
      requestKey,
    )
    expect(missingAfterMode.payment_signals).toMatchObject({
      receipt_mode_indicates_conversion: true,
      after_mode_transition_observed: false,
      conversion_observed: false,
    })
  })

  it('reports mixed primitive payment_mode types as mixed instead of object', () => {
    const projection = projectContractDiscovery(
      { payment_mode: 'cod', data: { payment_mode: 123 } },
      requestKey,
    )
    expect(projection.payment_mode).toMatchObject({
      present: true,
      type: 'mixed',
      category: 'conflicting',
      family: 'conflicting',
    })
  })

  it.each([
    ['missing', {}],
    ['ambiguous', { timeline: [], events: [] }],
    ['invalid', { timeline: 'not-an-array' }],
    ['truncated', { timeline: Array.from({ length: 257 }, (_, i) => ({ event: 'ndr', note: `NOTE-${i}` })) }],
  ] as const)('preserves unknown diff counts and empty baseline_recognized_events when before timeline is %s', (_, beforePatch) => {
    const result = compareContractDiscovery(
      { status: 'open', ...beforePatch },
      { status: 'ok' },
      {
        status: 'open',
        timeline: [
          { event: 'rto_initiated', note: secretText },
          { event: 'CUSTOM_UNKNOWN_SENTINEL', note: secretText },
        ],
      },
      requestKey,
    )
    expect(result.timeline).toMatchObject({
      new_entry_count: null,
      new_unknown_event_count: null,
      baseline_recognized_events: [],
      new_recognized_events: [],
      new_unknown_events: [],
      total_unknown_event_count: 1,
    })
    expect(result.return_signals.initiation_observed).toBe(false)
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL|Private St|600010|CUSTOM_UNKNOWN/u)
  })

  it('does not flip new-event flags on metadata-only mutations of existing timeline entries', () => {
    const metadataOnly = compareContractDiscovery(
      {
        status: 'open',
        timeline: [{ event: 'rto_requested', updated_at: '2026-12-24T00:00:00Z', note: 'OLD-SENTINEL' }],
      },
      { status: 'ok' },
      {
        status: 'open',
        timeline: [{ event: 'rto_requested', updated_at: '2026-12-25T10:00:00Z', note: secretText, status: 'ok' }],
      },
      requestKey,
    )
    expect(metadataOnly.return_signals.initiation_observed).toBe(false)
    expect(metadataOnly.timeline.new_event_signature_count).toBe(0)
    expect(JSON.stringify(metadataOnly)).not.toMatch(/SENTINEL|Private St|2026-12-25/u)

    const metadataPlusUnrelated = compareContractDiscovery(
      {
        status: 'open',
        timeline: [{ event: 'rto_requested', updated_at: '2026-12-24T00:00:00Z', note: 'OLD-SENTINEL' }],
      },
      { status: 'ok' },
      {
        status: 'open',
        timeline: [
          { event: 'rto_requested', updated_at: '2026-12-25T10:00:00Z', note: secretText },
          { event: 'ndr', updated_at: '2026-12-25T10:01:00Z', note: secretText },
        ],
      },
      requestKey,
    )
    expect(metadataPlusUnrelated.timeline.entry_count_delta).toBe(1)
    expect(metadataPlusUnrelated.return_signals.initiation_observed).toBe(false)
    expect(metadataPlusUnrelated.timeline.new_event_signature_count).toBe(1)

    const prependedNewAction = compareContractDiscovery(
      {
        status: 'open',
        timeline: [{ event: 'rto_requested', note: 'first' }],
      },
      { status: 'ok' },
      {
        status: 'open',
        timeline: [
          { event: 'rto_requested', note: 'second' },
          { event: 'rto_requested', note: 'first' },
        ],
      },
      requestKey,
    )
    expect(prependedNewAction.return_signals.initiation_observed).toBe(true)
    expect(prependedNewAction.timeline.new_event_signature_count).toBe(1)
    expect(prependedNewAction.timeline.baseline_recognized_events).toHaveLength(1)
    expect(prependedNewAction.timeline.new_recognized_events).toHaveLength(1)
  })

  it('excludes baseline envelope and timeline IDs, separates exact requestKey from opaque IDs, and flags cross-field reuse separately', () => {
    const staticEnvId = 'STATIC-ENV-ID-SENTINEL'
    const staticTimelineId = 'STATIC-TL-ID-SENTINEL'
    const crossFieldId = 'CROSS-FIELD-ID-SENTINEL'
    const sameFieldId = 'SAME-FIELD-ID-SENTINEL'

    const staticAndCross = compareContractDiscovery(
      {
        status: 'open',
        request_id: staticEnvId,
        timeline: [{ event: 'ndr', event_id: staticTimelineId }],
      },
      {
        status: 'accepted',
        idempotency_key: requestKey,
        request_id: staticEnvId,
        event_id: staticTimelineId,
        action_id: crossFieldId,
      },
      {
        status: 'open',
        request_id: staticEnvId,
        event_id: crossFieldId,
        timeline: [
          { event: 'ndr', event_id: staticTimelineId },
          { event: 'opted_out', idempotency_key: requestKey, event_id: staticTimelineId, reference_id: crossFieldId },
        ],
      },
      requestKey,
    )
    expect(staticAndCross.request_identifiers.exact_request_key_matched_in_after).toEqual({
      matched: true,
      fields: ['timeline[].idempotency_key'],
    })
    expect(staticAndCross.request_identifiers.receipt_identifier_matched_in_after).toEqual({
      matched: false,
      fields: [],
    })
    expect(staticAndCross.request_identifiers.receipt_identifier_cross_field_matched_in_after).toEqual({
      matched: true,
      fields: ['event_id', 'timeline[].reference_id'],
    })
    expect(staticAndCross.timeline.new_recognized_events[0]).toMatchObject({
      has_matching_request_key: true,
      matching_request_id_fields: [],
    })
    const serializedStatic = JSON.stringify(staticAndCross)
    expect(serializedStatic).not.toMatch(/SENTINEL/u)
    expect(serializedStatic).not.toContain(requestKey)

    const sameFieldAndKey = compareContractDiscovery(
      { status: 'open', timeline: [] },
      { status: 'accepted', idempotency_key: requestKey, request_id: sameFieldId },
      {
        status: 'open',
        timeline: [{ event: 'opted_out', idempotency_key: requestKey, request_id: sameFieldId }],
      },
      requestKey,
    )
    expect(sameFieldAndKey.request_identifiers.exact_request_key_matched_in_after).toEqual({
      matched: true,
      fields: ['timeline[].idempotency_key'],
    })
    expect(sameFieldAndKey.request_identifiers.receipt_identifier_matched_in_after).toEqual({
      matched: true,
      fields: ['timeline[].request_id'],
    })
    expect(sameFieldAndKey.timeline.new_recognized_events[0]).toMatchObject({
      has_matching_request_key: true,
      matching_request_id_fields: ['request_id'],
    })
    expect(JSON.stringify(sameFieldAndKey)).not.toMatch(/SENTINEL/u)
  })

  it.each([
    ['rto', 'CUSTOMER_REFUSED', { status: 'open', events: [{ event_type: 'rto_requested' }] }],
    ['rto', 'CUSTOMER_REFUSED', { status: 'open', events: [], history: [] }],
    ['rto', 'CUSTOMER_REFUSED', { status: 'open', events: Array.from({ length: 257 }, () => ({ event: 'ndr' })) }],
    ['opt-out', 'CUSTOMER_NOT_REACHABLE', { status: 'open', events: [{ action: 'opted_out' }] }],
    ['prepaid', 'COD_NOT_READY', { status: 'rto_initiated', payment_mode: 'cod', timeline: [] }],
    ['opt-out', 'CUSTOMER_NOT_REACHABLE', { status: 'rto_initiated', timeline: [] }],
    ['rto', 'CUSTOMER_REFUSED', { status: 'rto_initiated', timeline: [] }],
  ] as const)('fails closed before POST on %s probe with unsafe or non-timeline baseline %#', async (sample, reason, baselineBody) => {
    const awb = 'SYNTHETIC-BASELINE-AWB'
    const ndr = { awb, ndr_id: 'fixture', reason_code: reason, attempted_at: '2026-12-24T00:00:00Z' }
    let posts = 0
    const result = await probe(['--sandbox', '--case', sample, '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        posts++
        return Response.json({ awb })
      }
      return Response.json({ awb, ...baselineBody })
    }, createTmsReliability(), 'SYNTHETIC-KEY-SENTINEL')

    expect(posts).toBe(0)
    expect(result).toMatchObject({ ok: false, missing: 'matching_eligible_baseline' })
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL/u)
  })

  it('fails closed before POST on address probe with rto_initiated status or ambiguous non-timeline containers', async () => {
    const awb = 'SYNTHETIC-ADDR-AWB'
    const ndr = { awb, ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z' }
    const baseAddr = { line1: 'Old Synthetic Lane', landmark: 'Old Gate', city: 'Chennai', pincode: '600010' }
    for (const patch of [
      { status: 'rto_initiated', timeline: [] },
      { status: 'open', events: [], history: [] },
      { status: 'open', events: [{ event_type: 'address_update_requested' }] },
      { status: 'open', events: Array.from({ length: 257 }, () => ({ event: 'ndr' })) },
    ]) {
      let posts = 0
      const result = await probe(['--sandbox', '--case', 'address', '--allow-write'], async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === '/v1/pincodes/600010') return Response.json({ pincode: '600010', serviceable: true })
        if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
        if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
        if (init?.method === 'POST') {
          posts++
          return Response.json({ awb })
        }
        return Response.json({ awb, address: baseAddr, ...patch })
      }, createTmsReliability(), 'SYNTHETIC-KEY-SENTINEL')

      expect(posts).toBe(0)
      expect(result).toMatchObject({ ok: false, missing: 'matching_eligible_baseline' })
      expect(JSON.stringify(result)).not.toMatch(/SENTINEL|600010|Chennai/u)
    }
  })

  it('drops nested AWB mismatches on address probe receipt and after snapshot before discovery comparison', async () => {
    const awb = 'SYNTHETIC-ADDR-NESTED-AWB'
    const ndr = { awb, ndr_id: 'fixture', reason_code: 'ADDRESS_ISSUE', attempted_at: '2026-12-24T00:00:00Z' }
    const baseAddr = { line1: 'Old Synthetic Lane', landmark: 'Old Gate', city: 'Chennai', pincode: '600010' }
    const nextAddr = { line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010' }

    let receiptGets = 0
    const receiptMismatch = await probe(['--sandbox', '--case', 'address', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/pincodes/600010') return Response.json({ pincode: '600010', serviceable: true })
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        return Response.json({
          awb,
          address: nextAddr,
          status: 'address_updated',
          data: { awb: 'OTHER-RECEIPT-AWB-SENTINEL', payment_url: 'https://pay.invalid/SECRET' },
        })
      }
      receiptGets++
      return Response.json({ awb, address: receiptGets === 1 ? baseAddr : nextAddr, status: 'open' })
    }, createTmsReliability(), 'SYNTHETIC-KEY-SENTINEL')

    expect(receiptMismatch).toMatchObject({
      contract_discovery: {
        diagnostic_only: true,
        payment_signals: { payment_link_field_present_in_receipt: false },
        address_signals: { update_applied_observed: false },
      },
    })
    expect((receiptMismatch as { contract_discovery: { shipment_status_vs_outcome: { receipt_statuses: unknown } } })
      .contract_discovery.shipment_status_vs_outcome.receipt_statuses).toEqual({})
    expect(JSON.stringify(receiptMismatch)).not.toMatch(/SENTINEL|SECRET|pay\.invalid/u)

    let gets = 0
    const afterMismatch = await probe(['--sandbox', '--case', 'address', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/pincodes/600010') return Response.json({ pincode: '600010', serviceable: true })
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        return Response.json({ awb, address: nextAddr, status: 'address_updated' })
      }
      gets++
      return Response.json(gets === 1
        ? { awb, address: baseAddr, status: 'open', timeline: [] }
        : {
          awb,
          address: nextAddr,
          status: 'open',
          result: { shipment: { awb: 'OTHER-AFTER-AWB-SENTINEL' } },
          timeline: [{ event: 'address_updated' }],
        })
    }, createTmsReliability(), 'SYNTHETIC-KEY-SENTINEL')

    expect(afterMismatch).toMatchObject({
      contract_discovery: null,
      timeline_evidence_delta: null,
    })
    expect(JSON.stringify(afterMismatch)).not.toMatch(/SENTINEL/u)
  })
})
