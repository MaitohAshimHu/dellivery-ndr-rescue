// Exact allowlist matching timeline_events_event_type_v3_check (db/010.sql).
// Raw provider payloads, message contents and credentials are never included.
const eventSummaries: Readonly<Record<string, string>> = {
  conversation_started: 'Conversation started',
  message_received: 'Customer message recorded',
  message_saved: 'Outbound message saved',
  proposal_presented: 'Proposal presented for confirmation',
  proposal_superseded: 'Previous proposal superseded',
  proposal_expired: 'Proposal expired',
  proposal_drafted: 'Proposal draft updated',
  action_created: 'Action created',
  action_succeeded: 'Action confirmed with evidence',
  action_failed: 'Action failed or cancelled',
  action_pending: 'Action pending processing',
  action_uncertain: 'Action outcome uncertain; review required',
  dispatch_authorized: 'Action dispatch marker committed',
  human_takeover: 'Conversation moved to human support',
  outreach_suppressed: 'Outreach suppressed after STOP',
  reminder_cancelled: 'Scheduled reminder cancelled',
  reminder_recorded: 'Scheduled reminder saved to chat (external delivery not sent)',
  grant_revoked: 'Session grant revoked',
  conversation_closed: 'Conversation closed',
  action_blocked: 'Action blocked before dispatch',
  pin_unavailable: 'PIN serviceability check unavailable',
  pin_unserviceable: 'PIN marked unserviceable',
  action_review_requested: 'Customer reply triggered action review',
  action_quota_deferred: 'Action deferred by provider quota',
  action_replay_verified: 'Safe re-attempt replay verified',
  action_reconciliation_pending: 'Action awaiting reconciliation',
  action_cancelled: 'Undispatched action cancelled',
  action_evidence_confirmed: 'Reconciliation confirmed action',
  action_evidence_rejected: 'Reconciliation recorded rejection',
  action_rejection_received: 'Provider rejection recorded',
  action_database_deferred: 'Action deferred by database availability',
  action_configuration_deferred: 'Action deferred by configuration',
  action_deadline_deferred: 'Action deferred by request deadline',
  action_dispatch_deferred: 'Action deferred before dispatch',
  payment_link_initiated: 'Payment link initiation recorded (settlement pending)',
  action_evidence_keyed: 'Action verified by keyed evidence',
  action_evidence_corroborated: 'Action verified by synchronous corroboration',
  action_already_suppressed: 'Remote shipment already suppressed; no duplicate sent',
}

export const allowedTimelineEventTypes = Object.keys(eventSummaries)

export function timelineEventSummary(eventType: string): string | null {
  return Object.hasOwn(eventSummaries, eventType) ? eventSummaries[eventType]! : null
}
