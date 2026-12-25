-- Distinguish payment-link initiation from resolved/rescued outcomes and
-- record whether confirmed actions used keyed correlation or synchronous corroboration.
-- Previously applied migrations 001–009 are preserved unchanged.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'conversations'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%close_reason%'
  LOOP
    EXECUTE format('ALTER TABLE conversations DROP CONSTRAINT %I', c.conname);
  END LOOP;

  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'timeline_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%event_type%'
      AND pg_get_constraintdef(oid) LIKE '%action_dispatch_deferred%'
  LOOP
    EXECUTE format('ALTER TABLE timeline_events DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE conversations
  ADD CONSTRAINT conversations_close_reason_v2_check CHECK (
    close_reason IN ('stop','resolved','rto','payment_pending','closed')
  );

ALTER TABLE actions
  ADD COLUMN evidence_source text CHECK (
    evidence_source IS NULL OR (
      state = 'succeeded' AND evidence_source IN ('keyed_receipt','keyed_readback','sync_corroborated')
    )
  );

ALTER TABLE timeline_events
  ADD CONSTRAINT timeline_events_event_type_v3_check CHECK (
    event_type IN (
      'conversation_started','message_received','message_saved','proposal_presented','proposal_superseded',
      'proposal_expired','proposal_drafted','action_created','action_succeeded','action_failed','action_pending',
      'action_uncertain','dispatch_authorized','human_takeover','outreach_suppressed','reminder_cancelled',
      'reminder_recorded','grant_revoked','conversation_closed','action_blocked','pin_unavailable',
      'pin_unserviceable','action_review_requested','action_quota_deferred','action_replay_verified',
      'action_reconciliation_pending','action_cancelled','action_evidence_confirmed','action_evidence_rejected',
      'action_rejection_received','action_database_deferred','action_configuration_deferred',
      'action_deadline_deferred','action_dispatch_deferred',
      'payment_link_initiated','action_evidence_keyed','action_evidence_corroborated','action_already_suppressed'
    )
  );
