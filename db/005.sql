-- Preserve existing action keys and ciphertext. Only newly authorized evaluator re-attempts use v1.
ALTER TABLE actions
  ADD COLUMN payload_version smallint NOT NULL DEFAULT 0 CHECK (payload_version IN (0,1)),
  ADD COLUMN result_message_seq bigint,
  ADD CHECK (payload_version=0 OR (kind='reattempt' AND attempt_count<=2)),
  ADD CHECK (result_message_seq IS NULL OR (payload_version=1 AND state='succeeded')),
  ADD FOREIGN KEY (tenant_id,conversation_id,result_message_seq,proposal_version)
    REFERENCES messages(tenant_id,conversation_id,sequence_no,proposal_version),
  DROP CONSTRAINT actions_outcome_code_check,
  ADD CHECK (outcome_code IN ('confirmed','rejected','unconfirmed','retry_safe','lease_expired','cancelled')
    OR (payload_version=1 AND outcome_code='quota_deferred'));

CREATE TABLE reattempt_attempts (
  tenant_id text NOT NULL,
  ndr_id text NOT NULL,
  action_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no IN (1,2)),
  authorized_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,ndr_id,action_id,attempt_no),
  FOREIGN KEY (tenant_id,ndr_id,action_id) REFERENCES actions(tenant_id,ndr_id,action_id)
);

CREATE TABLE reattempt_replays (
  tenant_id text NOT NULL,
  ndr_id text NOT NULL,
  action_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no=1),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,ndr_id,action_id,attempt_no),
  FOREIGN KEY (tenant_id,ndr_id,action_id,attempt_no) REFERENCES reattempt_attempts,
  CHECK (expires_at>verified_at AND expires_at<=verified_at+interval '1 day')
);

CREATE FUNCTION reattempt_authorized(t text, n text, c_id uuid, p integer, v bigint, stage text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM conversations c JOIN tenants t1 USING (tenant_id,scope)
    JOIN ndr_events n1 USING (tenant_id,ndr_id)
    WHERE c.tenant_id=t AND c.ndr_id=n AND c.conversation_id=c_id AND c.scope='evaluator'
      AND n1.reason_code='CUSTOMER_NOT_REACHABLE' AND lower(n1.status)='open'
      AND c.current_proposal_version=p AND c.action_version=v AND c.state=stage
      AND t1.disabled_at IS NULL AND c.revoked_at IS NULL AND c.closed_at IS NULL AND c.owner='bot'
      AND c.session_expires_at>clock_timestamp() AND c.credential_expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=t AND s.policy_scope='delivery-chat'
        AND (s.target_ref=n1.customer_ref AND s.target_type='customer' OR s.target_ndr_id=n))
  )
$$;

CREATE FUNCTION guard_reattempt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Immutable re-attempt history'; END IF;
  IF TG_TABLE_NAME='reattempt_replays' THEN
    IF NOT EXISTS (
      SELECT FROM actions a JOIN reattempt_attempts h USING (tenant_id,ndr_id,action_id)
      WHERE a.tenant_id=NEW.tenant_id AND a.ndr_id=NEW.ndr_id AND a.action_id=NEW.action_id
        AND a.state='uncertain' AND a.payload_version=1 AND a.attempt_count=NEW.attempt_no AND h.attempt_no=NEW.attempt_no
        AND NEW.expires_at<=a.created_at+interval '1 day' AND NEW.verified_at BETWEEN h.authorized_at AND clock_timestamp()
        AND reattempt_authorized(a.tenant_id,a.ndr_id,a.conversation_id,a.proposal_version,a.expected_version,'needs_review')
    ) THEN RAISE EXCEPTION 'Unauthorized re-attempt replay'; END IF;
  ELSE
    IF NOT EXISTS (
      SELECT FROM actions a WHERE a.tenant_id=NEW.tenant_id AND a.ndr_id=NEW.ndr_id AND a.action_id=NEW.action_id
        AND a.state='processing' AND a.payload_version=1 AND a.attempt_count=NEW.attempt_no
        AND a.dispatch_started_at=NEW.authorized_at
    ) THEN RAISE EXCEPTION 'Unrelated re-attempt marker'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER reattempt_attempt_guard BEFORE INSERT OR UPDATE OR DELETE ON reattempt_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_reattempt_history();
CREATE TRIGGER reattempt_replay_guard BEFORE INSERT OR UPDATE OR DELETE ON reattempt_replays
  FOR EACH ROW EXECUTE FUNCTION guard_reattempt_history();

CREATE FUNCTION record_reattempt_marker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO reattempt_attempts (tenant_id,ndr_id,action_id,attempt_no,authorized_at)
    VALUES (NEW.tenant_id,NEW.ndr_id,NEW.action_id,NEW.attempt_count,NEW.dispatch_started_at);
  RETURN NEW;
END $$;

CREATE TRIGGER reattempt_marker AFTER UPDATE ON actions FOR EACH ROW
  WHEN (NEW.payload_version=1 AND NEW.attempt_count>OLD.attempt_count)
  EXECUTE FUNCTION record_reattempt_marker();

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
      (OLD.payload_version=1 AND NEW.outcome_code IS NOT DISTINCT FROM 'quota_deferred'
        AND OLD.dispatch_started_at IS NULL AND OLD.lease_expires_at>clock_timestamp()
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

ALTER TABLE timeline_events DROP CONSTRAINT timeline_events_event_type_check,
  ADD CHECK (event_type IN
    ('conversation_started','message_received','message_saved','proposal_presented','proposal_superseded',
     'proposal_expired','proposal_drafted','action_created','action_succeeded','action_failed','action_pending',
     'action_uncertain','dispatch_authorized','human_takeover','outreach_suppressed','reminder_cancelled',
     'reminder_recorded','grant_revoked','conversation_closed','action_blocked','pin_unavailable',
     'pin_unserviceable','action_review_requested','action_quota_deferred','action_replay_verified',
     'action_reconciliation_pending','action_cancelled','action_evidence_confirmed','action_evidence_rejected',
     'action_rejection_received'));

CREATE INDEX reattempt_recovery ON actions(updated_at,action_id)
  WHERE payload_version=1 AND (state='uncertain' OR (state='processing' AND dispatch_started_at IS NOT NULL));
