-- Extend database-level shipment mutation authorization to bound, enabled demo tenants.
-- Previously applied migrations 001–012 are preserved unchanged.
-- Demo conversations keep credential/session/token columns NULL (db/003.sql) and rely on
-- an enabled demo tenant with a non-null credential_fingerprint; evaluator conversations
-- retain strict encrypted credential, expiry and revocation requirements.

CREATE OR REPLACE FUNCTION reattempt_authorized(t text, n text, c_id uuid, p integer, v bigint, stage text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM conversations c JOIN tenants t1 USING (tenant_id,scope)
    JOIN ndr_events n1 USING (tenant_id,ndr_id)
    WHERE c.tenant_id=t AND c.ndr_id=n AND c.conversation_id=c_id
      AND n1.reason_code IN ('CUSTOMER_NOT_REACHABLE','FUTURE_DELIVERY_REQUESTED','COD_NOT_READY') AND lower(n1.status)='open'
      AND c.current_proposal_version=p AND c.action_version=v AND c.state=stage
      AND t1.disabled_at IS NULL AND c.revoked_at IS NULL AND c.closed_at IS NULL AND c.owner='bot'
      AND ((c.scope='evaluator' AND c.credential_ciphertext IS NOT NULL
            AND c.session_expires_at>clock_timestamp() AND c.credential_expires_at>clock_timestamp())
        OR (c.scope='demo' AND t1.credential_fingerprint IS NOT NULL))
      AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=t AND s.policy_scope='delivery-chat'
        AND (s.target_ref=n1.customer_ref AND s.target_type='customer' OR s.target_ndr_id=n))
  )
$$;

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
      WHERE tenant_id=NEW.tenant_id AND ndr_id=NEW.ndr_id AND disabled_at IS NULL
        AND (scope='evaluator' OR (scope='demo' AND credential_fingerprint IS NOT NULL))
        AND reason_code IN ('CUSTOMER_NOT_REACHABLE','FUTURE_DELIVERY_REQUESTED','COD_NOT_READY') AND lower(status)='open')
      THEN RAISE EXCEPTION 'Authorized re-attempt required'; END IF;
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

CREATE OR REPLACE FUNCTION guard_address_wire() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.address_wire<>OLD.address_wire THEN
    RAISE EXCEPTION 'Immutable wire format';
  END IF;
  IF NOT NEW.address_wire THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' OR (OLD.dispatch_started_at IS NULL AND NEW.dispatch_started_at IS NOT NULL) THEN
    IF NOT EXISTS (
      SELECT FROM conversations c JOIN tenants t USING (tenant_id,scope)
      JOIN ndr_events n USING (tenant_id,ndr_id)
      JOIN proposals p USING (tenant_id,conversation_id)
      WHERE c.tenant_id=NEW.tenant_id AND c.conversation_id=NEW.conversation_id AND c.ndr_id=NEW.ndr_id
        AND n.reason_code='ADDRESS_ISSUE' AND lower(n.status)='open'
        AND n.customer_ref IS NOT NULL AND c.owner='bot' AND c.closed_at IS NULL
        AND c.current_proposal_version=NEW.proposal_version AND p.version=NEW.proposal_version
        AND p.kind='address_update' AND p.status='consumed' AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp())
        AND (TG_OP='INSERT' OR (c.state='action_pending' AND c.action_version=NEW.expected_version))
        AND t.disabled_at IS NULL AND c.revoked_at IS NULL
        AND ((c.scope='evaluator' AND c.credential_ciphertext IS NOT NULL
              AND c.session_expires_at>clock_timestamp() AND c.credential_expires_at>clock_timestamp())
          OR (c.scope='demo' AND t.credential_fingerprint IS NOT NULL))
        AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.policy_scope='delivery-chat'
          AND ((s.target_type='customer' AND s.target_ref=n.customer_ref) OR s.target_ndr_id=c.ndr_id))
    ) THEN RAISE EXCEPTION 'Unauthorized address'; END IF;
  END IF;
  IF TG_OP='UPDATE' AND (OLD.dispatch_started_at,OLD.attempt_count)
    IS DISTINCT FROM (NEW.dispatch_started_at,NEW.attempt_count) AND NOT (
      OLD.state='processing' AND NEW.state='processing' AND OLD.lease_token=NEW.lease_token
      AND OLD.lease_expires_at>clock_timestamp() AND OLD.dispatch_started_at IS NULL
      AND NEW.dispatch_started_at IS NOT NULL AND NEW.attempt_count=1
    ) THEN RAISE EXCEPTION 'Invalid address marker'; END IF;
  IF NEW.address_receipt IS NOT NULL AND NOT EXISTS (
    SELECT FROM messages WHERE tenant_id=NEW.tenant_id AND conversation_id=NEW.conversation_id
      AND sequence_no=NEW.address_receipt AND proposal_version=NEW.proposal_version
      AND actor='assistant' AND content_ciphertext IS NOT NULL
  ) THEN RAISE EXCEPTION 'Invalid address receipt'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION delivery_action_authorized(t text, n text, c_id uuid, p integer, v bigint, k text, stage text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM conversations c JOIN tenants t1 USING (tenant_id,scope)
    JOIN ndr_events e USING (tenant_id,ndr_id) JOIN proposals q USING (tenant_id,conversation_id)
    WHERE c.tenant_id=t AND c.ndr_id=n AND c.conversation_id=c_id
      AND ((k='prepaid' AND e.reason_code='COD_NOT_READY') OR (k='rto' AND e.reason_code='CUSTOMER_REFUSED'))
      AND lower(e.status)='open' AND c.current_proposal_version=p AND q.version=p AND q.kind=k AND q.status='consumed'
      AND q.consumed_at IS NOT NULL AND (q.expires_at IS NULL OR q.consumed_at<q.expires_at)
      AND c.state=CASE WHEN stage='receipt' THEN 'action_pending' ELSE stage END
      AND (stage='awaiting_confirmation' OR c.action_version=v)
      AND (stage<>'action_pending' OR q.consumed_at+interval '15 minutes'>clock_timestamp())
      AND t1.disabled_at IS NULL AND c.revoked_at IS NULL AND c.closed_at IS NULL AND c.owner='bot'
      AND ((c.scope='evaluator' AND c.credential_ciphertext IS NOT NULL
            AND c.session_expires_at>clock_timestamp() AND c.credential_expires_at>clock_timestamp())
        OR (c.scope='demo' AND t1.credential_fingerprint IS NOT NULL))
      AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=t AND s.policy_scope='delivery-chat'
        AND (s.target_type='customer' AND s.target_ref=e.customer_ref OR s.target_ndr_id=n))
  )
$$;
