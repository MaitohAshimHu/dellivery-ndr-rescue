import { describe, expect, it } from 'vitest'
import { classifyRtoDiagnosticToken, compareRtoDiscovery, hasActiveRtoBaseline } from '../scripts/phase3-rto-evidence.ts'
import { probe } from '../scripts/phase3-probe.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

const requestKey = '11111111-2222-4333-8444-555555555555'
const apiKeySentinel = 'RTO-API-KEY-SENTINEL'
const awb = 'SYNTHETIC-RTO-AWB'
const piiText = 'PRIYA-SHARMA-SENTINEL 9876543210 600010 99 Private St https://pay.invalid/SECRET user@example.invalid'

describe('RTO bounded token-level diagnostic classifier', () => {
  it.each([
    ['rto_requested', 'return_request', ['rto', 'requested']],
    ['returnToOriginRequested', 'return_request', ['return', 'to', 'origin', 'requested']],
    ['rto_request_created', 'return_request', ['rto', 'request', 'created']],
    ['rto_request_received', 'return_request', ['rto', 'request', 'received']],
    ['rto_request_submitted', 'return_request', ['rto', 'request', 'submitted']],
    ['rto_request_initiated', 'return_request', ['rto', 'request', 'initiated']],
    ['rto_requested_by_customer', 'return_request', ['rto', 'requested', 'by', 'customer']],
    ['rto_approved', 'return_approval', ['rto', 'approved']],
    ['rto_request_approved', 'return_approval', ['rto', 'request', 'approved']],
    ['rto_approved_request', 'return_approval', ['rto', 'approved', 'request']],
    ['rto_request_accepted', 'return_approval', ['rto', 'request', 'accepted']],
    ['rto_approval_granted', 'return_approval', ['rto', 'approval', 'granted']],
    ['RTO_AUTHORIZED', 'return_approval', ['rto', 'authorized']],
    ['rto_initiated', 'return_initiation', ['rto', 'initiated']],
    ['return.to.origin:initiated', 'return_initiation', ['return', 'to', 'origin', 'initiated']],
    ['rtoInitiated', 'return_initiation', ['rto', 'initiated']],
    ['RTOInitiatedBySystem', 'return_initiation', ['rto', 'initiated', 'by', 'system']],
    ['marked_for_rto', 'return_initiation', ['marked', 'for', 'rto']],
    ['ndr_to_rto', 'return_initiation', ['ndr', 'to', 'rto']],
    ['shipment_moved_to_rto', 'return_initiation', ['shipment', 'moved', 'to', 'rto']],
    ['rto_pickup_scheduled', 'return_initiation', ['rto', 'pickup', 'scheduled']],
    ['rto_initiated_by_customer', 'return_initiation', ['rto', 'initiated', 'by', 'customer']],
    ['rts_triggered', 'return_initiation', ['rts', 'triggered']],
    ['rto_in_progress', 'return_pending', ['rto', 'in', 'progress']],
    ['rto_pending', 'return_pending', ['rto', 'pending']],
    ['rto_queued', 'return_pending', ['rto', 'queued']],
    ['rto_processing', 'return_pending', ['rto', 'processing']],
    ['rto_in_process', 'return_pending', ['rto', 'in', 'process']],
    ['rto_on_hold', 'return_pending', ['rto', 'on', 'hold']],
    ['rto_under_review', 'return_pending', ['rto', 'under', 'review']],
    ['rto_approval_pending', 'return_pending', ['rto', 'approval', 'pending']],
    ['pending_rto_approval', 'return_pending', ['pending', 'rto', 'approval']],
    ['rto_awaiting_approval', 'return_pending', ['rto', 'awaiting', 'approval']],
    ['rto_initiation_pending', 'return_pending', ['rto', 'initiation', 'pending']],
    ['rto_request_pending', 'return_pending', ['rto', 'request', 'pending']],
    ['rto_in_transit', 'return_in_transit', ['rto', 'in', 'transit']],
    ['rtoIntransit', 'return_in_transit', ['rto', 'in', 'transit']],
    ['in_transit_to_origin', 'return_in_transit', ['in', 'transit', 'to', 'origin']],
    ['en_route_to_origin', 'return_in_transit', ['enroute', 'to', 'origin']],
    ['rto_sent_to_origin', 'return_in_transit', ['rto', 'sent', 'to', 'origin']],
    ['rto_out_for_delivery', 'return_in_transit', ['rto', 'out', 'for', 'delivery']],
    ['rto_ofd', 'return_in_transit', ['rto', 'ofd']],
    ['return_pickup_completed', 'return_in_transit', ['return', 'pickup', 'completed']],
    ['returned_to_hub', 'return_in_transit', ['returned', 'to', 'hub']],
    ['rto_received_by_courier', 'return_in_transit', ['rto', 'received', 'by', 'courier']],
    ['rto_delivered_to_hub', 'return_in_transit', ['rto', 'delivered', 'to', 'hub']],
    ['rto_dispatched', 'return_in_transit', ['rto', 'dispatched']],
    ['returned_to_origin', 'return_completion', ['returned', 'to', 'origin']],
    ['returned_to_the_origin', 'return_completion', ['returned', 'to', 'the', 'origin']],
    ['returned_to_sender', 'return_completion', ['returned', 'to', 'sender']],
    ['returned_to_seller', 'return_completion', ['returned', 'to', 'seller']],
    ['rto_completed', 'return_completion', ['rto', 'completed']],
    ['rto_delivered', 'return_completion', ['rto', 'delivered']],
    ['rto_received', 'return_completion', ['rto', 'received']],
    ['rto_received_by_seller', 'return_completion', ['rto', 'received', 'by', 'seller']],
    ['delivered_to_origin', 'return_completion', ['delivered', 'to', 'origin']],
    ['reached_origin', 'return_completion', ['reached', 'origin']],
    ['rts_completed', 'return_completion', ['rts', 'completed']],
    ['rto_rejected', 'return_rejection', ['rto', 'rejected']],
    ['rto_request_rejected', 'return_rejection', ['rto', 'request', 'rejected']],
    ['rto_approval_rejected', 'return_rejection', ['rto', 'approval', 'rejected']],
    ['rto_approval_denied', 'return_rejection', ['rto', 'approval', 'denied']],
    ['rto_ineligible', 'return_rejection', ['rto', 'ineligible']],
    ['rto_not_eligible', 'return_rejection', ['rto', 'not', 'eligible']],
    ['rto_not_approved', 'return_rejection', ['rto', 'not', 'approved']],
    ['rto_not_allowed', 'return_rejection', ['rto', 'not', 'allowed']],
    ['seller_refused_rto', 'return_rejection', ['seller', 'refused', 'rto']],
    ['rto_failed', 'return_failure', ['rto', 'failed']],
    ['rto_initiation_failed', 'return_failure', ['rto', 'initiation', 'failed']],
    ['rto_request_failed', 'return_failure', ['rto', 'request', 'failed']],
    ['rto_undelivered', 'return_failure', ['rto', 'undelivered']],
    ['rto_delivery_failed', 'return_failure', ['rto', 'delivery', 'failed']],
    ['rto_expired', 'return_failure', ['rto', 'expired']],
    ['rto_cancelled', 'return_cancellation', ['rto', 'cancelled']],
    ['rto_canceled', 'return_cancellation', ['rto', 'cancelled']],
    ['rto_aborted', 'return_cancellation', ['rto', 'aborted']],
    ['rto_stopped', 'return_cancellation', ['rto', 'stopped']],
    ['rto_request_cancelled', 'return_cancellation', ['rto', 'request', 'cancelled']],
    ['rto_approval_cancelled', 'return_cancellation', ['rto', 'approval', 'cancelled']],
    ['rto_initiated_cancelled', 'return_cancellation', ['rto', 'initiated', 'cancelled']],
    ['rto_cancelled_by_customer', 'return_cancellation', ['rto', 'cancelled', 'by', 'customer']],
    ['rto_prevented', 'return_cancellation', ['rto', 'prevented']],
  ] as const)('classifies %s as %s with ordered approved tokens', (input, expectedClass, expectedTokens) => {
    const result = classifyRtoDiagnosticToken(input)
    expect(result.semantic_class).toBe(expectedClass)
    expect(result.tokens).toEqual(expectedTokens)
    expect(result.has_unknown_tokens).toBe(false)
    expect(result.unknown_token_count).toBe(0)
    expect(result.truncated).toBe(false)
  })

  it.each([
    'delivered',
    'out_for_delivery',
    'returned',
    'rto',
    'return_to_origin',
    'returned_to_customer',
    'return_to_customer',
    'return_to_the_customer',
    'delivered_to_buyer',
    'rto_to_consignee',
    'rto_closed',
    'rto_confirmed',
    'rto_accepted',
    'rto_ok',
    'rto_success',
    'rto_done',
    'rto_resolved',
    'rto_processed',
    'rto_updated',
    'rto_sent',
    'rto_eligible',
    'rto_notification_sent',
    'rto_webhook_sent',
    'rto_payment_pending',
    'rto_reattempt_scheduled',
    'rto_request_completed',
    'rto_not_initiated',
    'rto_not_yet_initiated',
    'rto_not_completed',
    'rto_not_delivered',
    'rto_not_cancelled',
    'non_rto',
    'without_rto',
    'rto_without_approval',
    'ndr',
    'ndr_open',
    'rto_refused',
    'rto_delivery_confirmed',
  ])('avoids false-positive RTO classification for %s', input => {
    const result = classifyRtoDiagnosticToken(input)
    expect(result.semantic_class).toBe('unknown')
    expect(result.has_unknown_tokens).toBe(false)
  })

  it.each([
    'customer_refused',
    'customer_refused_delivery',
    'refused_by_customer',
    'delivery_refused',
    'refused',
    'consignee_refused',
    'buyer_refused',
    'customer_rejected',
    'rejected_by_customer',
    'rto_customer_refused',
    'rto_due_to_customer_refusal',
  ])('keeps %s as customer_refusal_only rather than provider RTO initiation', input => {
    const result = classifyRtoDiagnosticToken(input)
    expect(result.semantic_class).toBe('customer_refusal_only')
    expect(result.has_unknown_tokens).toBe(false)
  })

  it.each([
    'rto_cancelled_initiated',
    'rto_rejected_initiated',
    'rto_approved_rejected',
    'rto_rejected_approved',
    'rto_completed_cancelled',
    'rto_cancelled_completed',
    'rto_completed_failed',
    'rto_delivered_undelivered',
    'rto_initiated_completed',
    'rto_initiated_pending',
    'rto_initiated_in_progress',
    'rto_completed_pending',
    'rto_in_transit_completed',
    'rto_request_delivered',
    'rto_approved_initiated',
    'rto_request_approved_initiated',
    'rto_request_approved_completed',
    'rto_request_in_transit',
    'rto_rejected_in_transit',
    'rto_request_rejected_completed',
    'rto_returned_to_origin_in_transit',
    'rto_not_approved_initiated',
    'rto_not_eligible_initiated',
    'rto_not_authorized_returned_to_origin',
    'rto_not_approved_pending',
    'rto_not_approved_cancelled',
    'rto_not_approved_granted',
  ])('flags contradictory word ordering or multi-stage token %s as conflicting', input => {
    const result = classifyRtoDiagnosticToken(input)
    expect(result.semantic_class).toBe('conflicting')
  })

  it.each([
    'customer_not_refused',
    'customer_not_rejected',
    'not_refused',
    'no_customer_refusal',
    'customer_refused_not_rto',
    'rto_before_initiated',
    'rto_before_completed',
    'rto_before_approved',
    'rto_before_authorized',
    'rto_before_cancelled',
    'rto_before_rejected',
    'rto_before_delivered',
    'rto_before_returned',
    'rto_before_requested',
    'rto_before_not_approved',
    'rto_not_approved_not_cancelled',
  ])('fails closed to unknown with negation recorded for %s', input => {
    const result = classifyRtoDiagnosticToken(input)
    expect(result.semantic_class).toBe('unknown')
    expect(result.negated).toBe(true)
    expect(result.has_unknown_tokens).toBe(false)
  })

  it('redacts unknown words while keeping approved word order and failing closed to unknown', () => {
    const mixed = classifyRtoDiagnosticToken('rto_XYZZY_SENTINEL_initiated')
    expect(mixed).toMatchObject({
      value_state: 'classified',
      tokens: ['rto', '[redacted]', '[redacted]', 'initiated'],
      recognized_token_count: 2,
      unknown_token_count: 2,
      has_unknown_tokens: true,
      has_return_domain: true,
      semantic_class: 'unknown',
    })
    expect(JSON.stringify(mixed)).not.toMatch(/XYZZY|SENTINEL/u)

    const withDigits = classifyRtoDiagnosticToken('rto_9876543210_approved')
    expect(withDigits).toMatchObject({
      tokens: ['rto', '[redacted]', 'approved'],
      unknown_token_count: 1,
      semantic_class: 'unknown',
    })
    expect(JSON.stringify(withDigits)).not.toContain('9876543210')

    const onlyConnector = classifyRtoDiagnosticToken('Alice to Bob')
    expect(onlyConnector).toMatchObject({
      tokens: [],
      recognized_token_count: 1,
      unknown_token_count: 2,
      semantic_class: 'unknown',
    })
    expect(JSON.stringify(onlyConnector)).not.toMatch(/Alice|Bob/u)

    const allUnknown = classifyRtoDiagnosticToken('PRIYA SHARMA PRIVATE')
    expect(allUnknown).toMatchObject({
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: 3,
      has_unknown_tokens: true,
      semantic_class: 'unknown',
    })
    expect(JSON.stringify(allUnknown)).not.toMatch(/PRIYA|SHARMA|PRIVATE/u)
  })

  it('rejects URLs, emails, query strings, paths, non-ASCII, control chars, long strings and prose without leaking', () => {
    for (const input of [
      'https://pay.invalid/rto/initiated',
      '/rto/initiated',
      'user@rto.example',
      'rto_initiated?awb=SECRET',
      'rto_initiated=true',
      'rto_initiated\nSECRET',
      'आरटीओ_initiated',
      'rto_initiated_' + 'X'.repeat(100),
      'customer refused delivery at gate please return to origin now',
      '   ',
      '---___---',
      12345,
      null,
      undefined,
      { rto: 'initiated' },
    ]) {
      const result = classifyRtoDiagnosticToken(input)
      expect(result.semantic_class).toBe('unknown')
      expect(result.tokens).toEqual([])
      expect(JSON.stringify(result)).not.toMatch(/pay\.invalid|SECRET|user@|XXXX|आरटीओ|12345|customer/u)
    }
    expect(classifyRtoDiagnosticToken('rto_' + 'X'.repeat(100))).toMatchObject({ value_state: 'too_long', truncated: true })
    expect(classifyRtoDiagnosticToken('a b c d e f g h i')).toMatchObject({ value_state: 'too_many_tokens', truncated: true })
    expect(classifyRtoDiagnosticToken('https://pay.invalid/rto')).toMatchObject({ value_state: 'rejected_pattern' })
    expect(classifyRtoDiagnosticToken(42)).toMatchObject({ value_state: 'invalid_type', input_type: 'number' })
  })
})

describe('compareRtoDiscovery', () => {
  it('discovers unseen token combinations across status and new timeline events without leaking sentinels', () => {
    const result = compareRtoDiscovery(
      { awb, status: 'ndr', timeline: [{ event: 'ndr_created', note: piiText }] },
      { awb, status: 'RTO_Request_Approved', idempotency_key: requestKey, unknownFieldSentinel: piiText },
      {
        awb,
        status: 'return_to_origin_in_transit',
        timeline: [
          { event: 'ndr_created', note: piiText },
          {
            event_type: 'rto_in_transit',
            code: 'CUSTOM_CODE_SENTINEL',
            idempotency_key: requestKey,
            note: piiText,
            secretFieldSentinel: piiText,
          },
        ],
      },
      requestKey,
    )

    expect(result.diagnostic_only).toBe(true)
    expect(result.status_tokens.before.status).toMatchObject({ tokens: ['ndr'], semantic_class: 'unknown' })
    expect(result.status_tokens.receipt.status).toMatchObject({
      tokens: ['rto', 'request', 'approved'],
      semantic_class: 'return_approval',
    })
    expect(result.status_tokens.after.status).toMatchObject({
      tokens: ['return', 'to', 'origin', 'in', 'transit'],
      semantic_class: 'return_in_transit',
    })
    expect(result.status_tokens.after_changes.status).toEqual({ value_changed_from_before: true })
    expect(result.timeline).toMatchObject({
      status: 'compared',
      before_entry_count: 1,
      after_entry_count: 2,
      new_entry_count: 1,
      new_event_signature_count: 1,
      metadata_modified_event_count: 0,
      omitted_new_event_count: 0,
    })
    expect(result.timeline.new_timeline_events[0]).toMatchObject({
      is_new: true,
      signature_is_new: true,
      entry_semantic_class: 'return_in_transit',
      has_matching_request_key: true,
      conflicting_fields: false,
      unknown_field_count: 2,
    })
    expect(result.summary).toMatchObject({
      receipt_semantic_class: 'return_approval',
      after_status_semantic_class: 'return_in_transit',
      new_events_semantic_class: 'return_in_transit',
      corroborated_in_after: true,
      overall_classification: 'return_in_transit',
      return_approval_observed: true,
      return_in_transit_observed: true,
      physical_return_completion_observed: false,
      return_initiation_observed: false,
      unknown_tokens_observed: true,
      conflicting_evidence: false,
      baseline_had_rto_signal: false,
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/SENTINEL|SECRET|9876543210|600010|Private St|pay\.invalid|example\.invalid|unknownField|secretField|CUSTOM_CODE/u)
    expect(serialized).not.toContain(requestKey)
    expect(serialized).not.toContain(awb)
  })

  it('does not treat customer refusal alone or receipt-only claims as corroborated RTO initiation', () => {
    const refusalOnly = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'customer_refused_delivery' },
      { status: 'ndr', timeline: [{ event: 'customer_refused' }] },
      requestKey,
    )
    expect(refusalOnly.summary).toMatchObject({
      customer_refusal_only_observed: true,
      return_initiation_observed: false,
      corroborated_in_after: false,
      overall_classification: 'customer_refusal_only',
    })

    const receiptOnly = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated' },
      { status: 'ndr', timeline: [] },
      requestKey,
    )
    expect(receiptOnly.summary).toMatchObject({
      receipt_semantic_class: 'return_initiation',
      after_status_semantic_class: 'unknown',
      new_events_semantic_class: 'unknown',
      corroborated_in_after: false,
      overall_classification: 'unknown',
    })
  })

  it('detects conflicting evidence across fields, stages, receipt flags and booleans', () => {
    const receiptVsAfter = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated' },
      { status: 'rto_cancelled', timeline: [] },
      requestKey,
    )
    expect(receiptVsAfter.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const statusVsEvent = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'ok' },
      { status: 'rto_initiated', timeline: [{ event: 'rto_rejected' }] },
      requestKey,
    )
    expect(statusVsEvent.summary).toMatchObject({
      conflicting_evidence: true,
      overall_classification: 'conflicting',
    })

    const entryConflict = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'ok' },
      { status: 'ndr', timeline: [{ event: 'rto_initiated', status: 'rto_failed' }] },
      requestKey,
    )
    expect(entryConflict.timeline.new_timeline_events[0]).toMatchObject({
      entry_semantic_class: 'conflicting',
      conflicting_fields: true,
    })
    expect(entryConflict.summary.overall_classification).toBe('conflicting')

    const negativeReceiptFlag = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', ok: false, error: 'SENTINEL-ERROR' },
      { status: 'rto_initiated', timeline: [] },
      requestKey,
    )
    expect(negativeReceiptFlag.summary).toMatchObject({
      conflicting_evidence: true,
      overall_classification: 'conflicting',
    })
    expect(JSON.stringify(negativeReceiptFlag)).not.toContain('SENTINEL-ERROR')

    const pendingReceiptFlag = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', pending: true },
      { status: 'rto_initiated', timeline: [] },
      requestKey,
    )
    expect(pendingReceiptFlag.summary).toMatchObject({
      conflicting_evidence: true,
      overall_classification: 'conflicting',
    })

    const boolMismatch = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'ok' },
      { status: 'rto_completed', rto_completed: false, timeline: [] },
      requestKey,
    )
    expect(boolMismatch.summary).toMatchObject({
      conflicting_evidence: true,
      overall_classification: 'conflicting',
    })

    const pendingNegativeReceipt = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_pending', ok: false },
      { status: 'rto_pending', timeline: [] },
      requestKey,
    )
    expect(pendingNegativeReceipt.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const receiptBoolMismatch = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', rto_initiated: false },
      { status: 'rto_initiated', timeline: [] },
      requestKey,
    )
    expect(receiptBoolMismatch.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const receiptNegativeWithBool = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'ok', ok: false, rto_initiated: true },
      { status: 'rto_initiated', timeline: [] },
      requestKey,
    )
    expect(receiptNegativeWithBool.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const receiptCrossBoolConflict = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_completed', rto_initiated: false, rto_completed: true },
      { status: 'ndr', timeline: [] },
      requestKey,
    )
    expect(receiptCrossBoolConflict.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const sameGroupBoolConflict = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', rto_initiated: true, return_initiated: false },
      { status: 'ndr', timeline: [] },
      requestKey,
    )
    expect(sameGroupBoolConflict.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const receiptAfterBoolRegression = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', rto_initiated: true },
      { status: 'ndr', rto_initiated: false, timeline: [] },
      requestKey,
    )
    expect(receiptAfterBoolRegression.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })

    const validStagedBools = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated', rto_initiated: true, rto_completed: false },
      { status: 'rto_initiated', rto_initiated: true, rto_completed: false, timeline: [] },
      requestKey,
    )
    expect(validStagedBools.summary).toMatchObject({
      conflicting_evidence: false,
      corroborated_in_after: true,
      overall_classification: 'return_initiation',
    })

    const validAsyncReceiptFalse = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_pending', rto_initiated: false, rto_completed: false },
      { status: 'rto_initiated', rto_initiated: true, rto_completed: false, timeline: [] },
      requestKey,
    )
    expect(validAsyncReceiptFalse.summary).toMatchObject({
      conflicting_evidence: false,
      corroborated_in_after: true,
      overall_classification: 'return_initiation',
    })

    const validReceiptPendingFlag = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_pending', pending: true },
      { status: 'rto_pending', timeline: [] },
      requestKey,
    )
    expect(validReceiptPendingFlag.summary).toMatchObject({
      conflicting_evidence: false,
      corroborated_in_after: true,
      overall_classification: 'return_pending',
    })
  })

  it('deduplicates metadata-only edits on recognized entries while keeping unknown-token events visible', () => {
    const metadataOnly = compareRtoDiscovery(
      { status: 'ndr', timeline: [{ event: 'ndr_created', updated_at: '2026-12-24T00:00:00Z' }] },
      { status: 'ok' },
      { status: 'ndr', timeline: [{ event: 'ndr_created', updated_at: '2026-12-25T00:00:00Z' }] },
      requestKey,
    )
    expect(metadataOnly.timeline).toMatchObject({
      new_entry_count: 1,
      new_event_signature_count: 0,
      metadata_modified_event_count: 1,
    })
    expect(metadataOnly.timeline.new_timeline_events[0]).toMatchObject({ signature_is_new: false })

    const distinctUnknown = compareRtoDiscovery(
      { status: 'ndr', timeline: [{ event: 'ALPHA_SENTINEL' }] },
      { status: 'ok' },
      { status: 'ndr', timeline: [{ event: 'ALPHA_SENTINEL' }, { event: 'BETA_SENTINEL' }] },
      requestKey,
    )
    expect(distinctUnknown.timeline).toMatchObject({
      new_entry_count: 1,
      new_event_signature_count: 1,
      metadata_modified_event_count: 0,
    })
    expect(distinctUnknown.summary.unknown_tokens_observed).toBe(true)
    expect(JSON.stringify(distinctUnknown)).not.toMatch(/ALPHA|BETA|SENTINEL/u)

    const unknownStatusSwap = compareRtoDiscovery(
      { status: 'OLD_UNKNOWN_SENTINEL', timeline: [] },
      { status: 'ok' },
      { status: 'NEW_UNKNOWN_SENTINEL', timeline: [] },
      requestKey,
    )
    expect(unknownStatusSwap.status_tokens.after_changes.status).toEqual({ value_changed_from_before: true })
    expect(JSON.stringify(unknownStatusSwap)).not.toMatch(/OLD_UNKNOWN|NEW_UNKNOWN|SENTINEL/u)
  })

  it('tracks unknown_tokens_observed even when more than 10 new timeline entries are returned', () => {
    const entries = [
      ...Array.from({ length: 10 }, () => ({ event: 'rto_pending' })),
      { event: 'MYSTERY_ELEVENTH_SENTINEL' },
    ]
    const result = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'ok' },
      { status: 'ndr', timeline: entries },
      requestKey,
    )
    expect(result.timeline).toMatchObject({
      new_entry_count: 11,
      omitted_new_event_count: 1,
    })
    expect(result.timeline.new_timeline_events).toHaveLength(10)
    expect(result.summary.unknown_tokens_observed).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/MYSTERY|ELEVENTH|SENTINEL/u)
  })

  it.each([
    ['before_unavailable', {}, { status: 'rto_initiated', timeline: [{ event: 'rto_initiated' }] }],
    ['before_unavailable', { timeline: 'not-an-array' }, { status: 'rto_initiated', timeline: [] }],
    ['before_unavailable', { timeline: [], events: [] }, { status: 'rto_initiated', timeline: [] }],
    ['after_unavailable', { timeline: [] }, { status: 'rto_initiated' }],
    ['after_unavailable', { timeline: [] }, { status: 'rto_initiated', timeline: 'invalid' }],
    ['after_unavailable', { timeline: [] }, { status: 'rto_initiated', timeline: [], events: [] }],
    ['truncated', { timeline: [] }, { status: 'rto_initiated', timeline: Array.from({ length: 257 }, () => ({ event: 'ndr' })) }],
  ] as const)('fails closed without corroboration when timeline status is %s (%#)', (expectedStatus, beforePatch, afterPatch) => {
    const result = compareRtoDiscovery(
      { status: 'ndr', ...beforePatch },
      { status: 'ok' },
      { ...afterPatch },
      requestKey,
    )
    expect(result.timeline).toMatchObject({
      status: expectedStatus,
      new_entry_count: null,
      new_event_signature_count: null,
      metadata_modified_event_count: null,
      new_timeline_events: [],
    })
    expect(result.summary).toMatchObject({
      after_status_semantic_class: 'return_initiation',
      return_initiation_observed: true,
      corroborated_in_after: false,
      conflicting_evidence: false,
      overall_classification: 'unknown',
    })
  })

  it('keeps overall_classification as conflicting when a 257-entry truncated timeline accompanies conflicting evidence', () => {
    const truncated = Array.from({ length: 257 }, () => ({ event: 'ndr' }))
    const result = compareRtoDiscovery(
      { status: 'ndr', timeline: [] },
      { status: 'rto_initiated' },
      { status: 'rto_cancelled', timeline: truncated },
      requestKey,
    )
    expect(result.timeline).toMatchObject({
      status: 'truncated',
      new_entry_count: null,
      new_timeline_events: [],
    })
    expect(result.summary).toMatchObject({
      conflicting_evidence: true,
      corroborated_in_after: false,
      overall_classification: 'conflicting',
    })
  })
})

describe('RTO probe integration and safety invariants', () => {
  it('blocks active unseen compound RTO baselines and active return booleans before POST', () => {
    expect(hasActiveRtoBaseline({ status: 'ndr', timeline: [] })).toBe(false)
    expect(hasActiveRtoBaseline({ status: 'ndr', rto_initiated: false, returned: false, timeline: [] })).toBe(false)
    expect(hasActiveRtoBaseline({ status: 'customer_refused_delivery', timeline: [] })).toBe(false)
    expect(hasActiveRtoBaseline({ status: 'rto_in_progress', timeline: [] })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'return_to_origin_requested', timeline: [] })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', timeline: [{ event: 'rto_approval_pending' }] })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', rto_initiated: true })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', returned: true })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', data: { rto: true } })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', result: { shipment: { is_rto: true } } })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', shipment: { return_initiated: true } })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', data: { rto_completed: true } })).toBe(true)
    expect(hasActiveRtoBaseline({ status: 'ndr', data: { return_completed: true } })).toBe(true)
  })

  it('emits rto_discovery on the existing RTO probe without settlement promotion or POST replay', async () => {
    const ndr = { awb, ndr_id: 'fixture-rto', reason_code: 'CUSTOMER_REFUSED', attempted_at: '2026-12-24T00:00:00Z' }
    let rtoPosts = 0
    let posted = false
    const result = await probe(['--sandbox', '--case', 'rto', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        rtoPosts++
        posted = true
        return Response.json({ awb, status: 'return_to_origin_approval_pending', note: piiText })
      }
      return Response.json(posted
        ? {
          awb,
          status: 'rto_in_progress',
          timeline: [
            { event: 'ndr_created', note: piiText },
            { event: 'rto_approval_pending', note: piiText, secretKeySentinel: piiText },
          ],
        }
        : { awb, status: 'ndr', timeline: [{ event: 'ndr_created', note: piiText }] })
    }, createTmsReliability(), apiKeySentinel)

    expect(rtoPosts).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      classification: 'unconfirmed',
      missing: 'verified_exact_effect',
      contract_discovery: { diagnostic_only: true },
      rto_discovery: {
        diagnostic_only: true,
        status_tokens: {
          receipt: { status: { tokens: ['return', 'to', 'origin', 'approval', 'pending'], semantic_class: 'return_pending' } },
          after: { status: { tokens: ['rto', 'in', 'progress'], semantic_class: 'return_pending' } },
        },
        summary: {
          corroborated_in_after: true,
          overall_classification: 'return_pending',
          return_pending_observed: true,
          return_initiation_observed: false,
          physical_return_completion_observed: false,
          conflicting_evidence: false,
        },
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL|SECRET|9876543210|600010|Private St|pay\.invalid|example\.invalid|secretKey/u)
  })

  it.each([
    { status: 'rto_in_progress', timeline: [] },
    { status: 'ndr', rto_initiated: true, timeline: [] },
    { status: 'ndr', returned: true, timeline: [] },
    { status: 'ndr', data: { rto_initiated: true }, timeline: [] },
    { status: 'ndr', result: { shipment: { return_completed: true } }, timeline: [] },
  ])('refuses POST when baseline already carries an active RTO status or boolean %j', async baselineBody => {
    const ndr = { awb, ndr_id: 'fixture-rto', reason_code: 'CUSTOMER_REFUSED', attempted_at: '2026-12-24T00:00:00Z' }
    let rtoPosts = 0
    const result = await probe(['--sandbox', '--case', 'rto', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        rtoPosts++
        return Response.json({ awb })
      }
      return Response.json({ awb, ...baselineBody })
    }, createTmsReliability(), apiKeySentinel)

    expect(rtoPosts).toBe(0)
    expect(result).toMatchObject({ ok: false, missing: 'matching_eligible_baseline' })
  })

  it('drops nested AWB mismatches from rto_discovery and omits rto_discovery on non-RTO probes', async () => {
    const ndr = { awb, ndr_id: 'fixture-rto', reason_code: 'CUSTOMER_REFUSED', attempted_at: '2026-12-24T00:00:00Z' }
    let posted = false
    const receiptMismatch = await probe(['--sandbox', '--case', 'rto', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') {
        posted = true
        return Response.json({ awb, status: 'rto_initiated', data: { awb: 'OTHER-AWB-SENTINEL' } })
      }
      return Response.json({ awb, status: posted ? 'rto_pending' : 'ndr', timeline: [] })
    }, createTmsReliability(), apiKeySentinel)

    expect(receiptMismatch).toMatchObject({
      rto_discovery: {
        status_tokens: { receipt: {} },
        summary: { receipt_semantic_class: 'unknown', overall_classification: 'return_pending' },
      },
    })
    expect(JSON.stringify(receiptMismatch)).not.toContain('OTHER-AWB-SENTINEL')

    let afterGets = 0
    const afterMismatch = await probe(['--sandbox', '--case', 'rto', '--allow-write'], async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
      if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
      if (init?.method === 'POST') return Response.json({ awb, status: 'rto_initiated' })
      afterGets++
      return Response.json(afterGets === 1
        ? { awb, status: 'ndr', timeline: [] }
        : { awb, status: 'ndr', result: { shipment: { awb: 'OTHER-AFTER-SENTINEL' } }, timeline: [] })
    }, createTmsReliability(), apiKeySentinel)
    expect(afterGets).toBe(2)
    expect(afterMismatch).toMatchObject({ contract_discovery: null, rto_discovery: null })
    expect(JSON.stringify(afterMismatch)).not.toContain('OTHER-AFTER-SENTINEL')

    const optOut = await probe(['--offline', '--case', 'opt-out'], async () => { throw Error('unexpected network') })
    expect(optOut).not.toHaveProperty('rto_discovery')
  })

  it('never replays RTO POST on lost response, HTTP 500 or HTTP 429', async () => {
    const ndr = { awb, ndr_id: 'fixture-rto', reason_code: 'CUSTOMER_REFUSED', attempted_at: '2026-12-24T00:00:00Z' }
    for (const mode of ['lost', '500', '429'] as const) {
      let rtoPosts = 0
      const result = await probe(['--sandbox', '--case', 'rto', '--allow-write'], async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === '/v1/sandbox/ndr') return Response.json(ndr, { status: 201 })
        if (path === '/v1/ndr') return Response.json({ data: [{ ...ndr, brand: 'synthetic', status: 'open' }], next_page: null })
        if (init?.method === 'POST') {
          rtoPosts++
          if (mode === 'lost') throw Error('synthetic network drop')
          if (mode === '500') return new Response('', { status: 500 })
          return new Response('', { status: 429, headers: { 'Retry-After': '15' } })
        }
        return Response.json({ awb, status: 'ndr', timeline: [] })
      }, createTmsReliability({ sleep: async () => true }), apiKeySentinel)

      expect(rtoPosts).toBe(1)
      expect(result.ok).toBe(false)
      if (mode === '429') expect(result).toMatchObject({ rto_discovery: null, after_result: { category: 'skipped_rate_limit' } })
    }
  })
})
