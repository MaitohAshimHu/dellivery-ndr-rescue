-- Distinguish non-quota pre-dispatch deferrals from actual quota deferrals on v1 re-attempts.
-- Previously applied migrations 001–005 are preserved unchanged.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'actions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%outcome_code%'
      AND pg_get_constraintdef(oid) LIKE '%quota_deferred%'
  LOOP
    EXECUTE format('ALTER TABLE actions DROP CONSTRAINT %I', c.conname);
  END LOOP;

  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'timeline_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%event_type%'
      AND pg_get_constraintdef(oid) LIKE '%action_quota_deferred%'
  LOOP
    EXECUTE format('ALTER TABLE timeline_events DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE actions
  ADD CONSTRAINT actions_outcome_code_v2_check CHECK (
    outcome_code IN ('confirmed','rejected','unconfirmed','retry_safe','lease_expired','cancelled')
    OR (payload_version=1 AND outcome_code IN (
      'quota_deferred','database_deferred','configuration_deferred','deadline_deferred','dispatch_deferred'
    ))
  );

ALTER TABLE timeline_events
  ADD CONSTRAINT timeline_events_event_type_v2_check CHECK (
    event_type IN (
      'conversation_started','message_received','message_saved','proposal_presented','proposal_superseded',
      'proposal_expired','proposal_drafted','action_created','action_succeeded','action_failed','action_pending',
      'action_uncertain','dispatch_authorized','human_takeover','outreach_suppressed','reminder_cancelled',
      'reminder_recorded','grant_revoked','conversation_closed','action_blocked','pin_unavailable',
      'pin_unserviceable','action_review_requested','action_quota_deferred','action_replay_verified',
      'action_reconciliation_pending','action_cancelled','action_evidence_confirmed','action_evidence_rejected',
      'action_rejection_received','action_database_deferred','action_configuration_deferred',
      'action_deadline_deferred','action_dispatch_deferred'
    )
  );

CREATE OR REPLACE FUNCTION guard_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Immutable action'; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'pending' OR NEW.attempt_count<>0 OR NEW.dispatch_started_at IS NOT NULL
      THEN RAISE EXCEPTION 'Invalid initial action'; END IF;
    IF NEW.kind='opt_out' AND NOT EXISTS (
      SELECT FROM suppressions s JOIN ndr_events n USING (tenant_id)
      WHERE s.tenant_id=NEW.tenant_id AND s.suppression_id=NEW.suppression_id
        AND n.ndr_id=NEW.ndr_id AND s.policy_scope='delivery-chat'
        AND (s.target_ndr_id=n.ndr_id OR (s.target_type='customer' AND s.target_ref=n.customer_ref))
    ) THEN RAISE EXCEPTION 'Unrelated suppression'; END IF;
    IF NEW.kind<>'opt_out' AND NOT EXISTS (
      SELECT 1 FROM proposals p JOIN conversations c USING (tenant_id,conversation_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.conversation_id=NEW.conversation_id
        AND p.version=NEW.proposal_version AND p.version=c.current_proposal_version
        AND p.status='consumed' AND p.kind=NEW.kind AND c.state='awaiting_confirmation'
        AND c.owner='bot' AND NEW.expected_version=c.version+1
    ) THEN RAISE EXCEPTION 'Unconfirmed proposal'; END IF;
  ELSIF (OLD.state='uncertain' AND NEW.state NOT IN ('succeeded','failed')
    AND NOT (OLD.payload_version=1 AND NEW.state='pending' AND NEW.outcome_code IS NOT DISTINCT FROM 'retry_safe'
      AND OLD.attempt_count=1 AND NEW.attempt_count=OLD.attempt_count
      AND reattempt_authorized(OLD.tenant_id,OLD.ndr_id,OLD.conversation_id,OLD.proposal_version,OLD.expected_version,'needs_review')
      AND EXISTS (SELECT FROM reattempt_replays r WHERE r.tenant_id=OLD.tenant_id AND r.ndr_id=OLD.ndr_id
        AND r.action_id=OLD.action_id AND r.attempt_no=OLD.attempt_count
        AND r.expires_at>greatest(clock_timestamp(),NEW.next_retry_at))))
    OR (OLD.dispatch_started_at IS NOT NULL AND NEW.state='processing' AND
        (NEW.lease_token,NEW.dispatch_started_at,NEW.attempt_count)
          IS DISTINCT FROM (OLD.lease_token,OLD.dispatch_started_at,OLD.attempt_count))
    OR (OLD.state='pending' AND NEW.state<>'processing'
      AND NOT (OLD.payload_version=1 AND NEW.state='failed' AND NEW.outcome_code IS NOT DISTINCT FROM 'cancelled'
        AND NEW.dispatch_started_at IS NULL AND NOT reattempt_authorized(OLD.tenant_id,OLD.ndr_id,
          OLD.conversation_id,OLD.proposal_version,OLD.expected_version,'action_pending')))
    OR (OLD.state='processing' AND NEW.state='pending' AND NOT (
      (OLD.payload_version=0 AND NEW.outcome_code IS NOT DISTINCT FROM 'retry_safe') OR
      (OLD.payload_version=1 AND NEW.outcome_code IN (
          'quota_deferred','database_deferred','configuration_deferred','deadline_deferred','dispatch_deferred'
        )
        AND OLD.dispatch_started_at IS NULL AND NEW.dispatch_started_at IS NULL
        AND OLD.lease_expires_at>clock_timestamp()
        AND NEW.lease_token IS NULL AND NEW.lease_expires_at IS NULL
        AND NEW.attempt_count=OLD.attempt_count)))
    OR OLD.state IN ('succeeded','failed') OR
    (NEW.action_id,NEW.tenant_id,NEW.ndr_id,NEW.conversation_id,NEW.proposal_version,
     NEW.suppression_id,NEW.shipment_ref,NEW.kind,NEW.idempotency_key,NEW.payload_ciphertext,NEW.expected_version,NEW.payload_version)
    IS DISTINCT FROM
    (OLD.action_id,OLD.tenant_id,OLD.ndr_id,OLD.conversation_id,OLD.proposal_version,
     OLD.suppression_id,OLD.shipment_ref,OLD.kind,OLD.idempotency_key,OLD.payload_ciphertext,OLD.expected_version,OLD.payload_version)
    THEN RAISE EXCEPTION 'Immutable action'; END IF;
  IF NEW.payload_version=1 THEN
    IF TG_OP='INSERT' AND NOT EXISTS (SELECT FROM tenants JOIN ndr_events USING (tenant_id)
      WHERE tenant_id=NEW.tenant_id AND ndr_id=NEW.ndr_id AND scope='evaluator'
        AND reason_code='CUSTOMER_NOT_REACHABLE' AND lower(status)='open')
      THEN RAISE EXCEPTION 'Evaluator re-attempt required'; END IF;
    IF NEW.state='uncertain' AND (NEW.outcome_code IS NULL OR NEW.outcome_code NOT IN ('unconfirmed','lease_expired'))
      OR (NEW.state='failed' AND NEW.dispatch_started_at IS NOT NULL AND NEW.outcome_code IS DISTINCT FROM 'rejected')
      THEN RAISE EXCEPTION 'Invalid re-attempt outcome'; END IF;
    IF TG_OP='UPDATE' AND (NEW.attempt_count,NEW.dispatch_started_at)
      IS DISTINCT FROM (OLD.attempt_count,OLD.dispatch_started_at) AND NOT (
        (OLD.state='uncertain' AND NEW.state='pending' AND NEW.dispatch_started_at IS NULL
          AND NEW.attempt_count=OLD.attempt_count)
        OR (OLD.state='processing' AND NEW.state='processing' AND OLD.dispatch_started_at IS NULL
          AND NEW.dispatch_started_at IS NOT NULL AND NEW.attempt_count=OLD.attempt_count+1
          AND OLD.lease_token=NEW.lease_token AND OLD.lease_expires_at>clock_timestamp()
          AND reattempt_authorized(OLD.tenant_id,OLD.ndr_id,OLD.conversation_id,OLD.proposal_version,OLD.expected_version,'action_pending')
          AND (NEW.attempt_count=1 OR EXISTS (SELECT FROM reattempt_replays r WHERE r.tenant_id=OLD.tenant_id
            AND r.ndr_id=OLD.ndr_id AND r.action_id=OLD.action_id
            AND r.attempt_no=OLD.attempt_count AND r.expires_at>clock_timestamp())))
      ) THEN RAISE EXCEPTION 'Invalid re-attempt marker'; END IF;
    IF NEW.result_message_seq IS NOT NULL AND NOT EXISTS (
      SELECT FROM messages m WHERE m.tenant_id=NEW.tenant_id AND m.conversation_id=NEW.conversation_id
        AND m.sequence_no=NEW.result_message_seq AND m.proposal_version=NEW.proposal_version
        AND m.actor='assistant' AND m.content_ciphertext IS NOT NULL
    ) THEN RAISE EXCEPTION 'Invalid re-attempt result'; END IF;
  END IF;
  RETURN NEW;
END $$;
