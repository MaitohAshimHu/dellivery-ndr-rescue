ALTER TABLE conversations ADD COLUMN dispute_clarified boolean NOT NULL DEFAULT false,
  ADD COLUMN opt_out_grant_invalid boolean NOT NULL DEFAULT false;

ALTER TABLE actions
  ADD COLUMN delivery_wire boolean NOT NULL DEFAULT false,
  ADD COLUMN delivery_receipt bigint,
  ADD CHECK (NOT delivery_wire OR (payload_version=0 AND NOT address_wire
    AND kind IN ('prepaid','rto') AND attempt_count<=1)),
  ADD CHECK (delivery_receipt IS NULL OR (delivery_wire AND state='succeeded')),
  ADD FOREIGN KEY (tenant_id,conversation_id,delivery_receipt,proposal_version)
    REFERENCES messages (tenant_id,conversation_id,sequence_no,proposal_version);

CREATE INDEX opt_out_work ON actions(updated_at,action_id)
  WHERE kind='opt_out' AND state IN ('pending','processing','blocked');

CREATE INDEX delivery_marked_leases ON actions(lease_expires_at,action_id)
  WHERE state='processing' AND dispatch_started_at IS NOT NULL AND (delivery_wire OR kind='opt_out');

CREATE FUNCTION delivery_action_authorized(t text, n text, c_id uuid, p integer, v bigint, k text, stage text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM conversations c JOIN tenants t1 USING (tenant_id,scope)
    JOIN ndr_events e USING (tenant_id,ndr_id) JOIN proposals q USING (tenant_id,conversation_id)
    WHERE c.tenant_id=t AND c.ndr_id=n AND c.conversation_id=c_id AND c.scope='evaluator'
      AND ((k='prepaid' AND e.reason_code='COD_NOT_READY') OR (k='rto' AND e.reason_code='CUSTOMER_REFUSED'))
      AND lower(e.status)='open' AND c.current_proposal_version=p AND q.version=p AND q.kind=k AND q.status='consumed'
      AND q.consumed_at IS NOT NULL AND (q.expires_at IS NULL OR q.consumed_at<q.expires_at)
      AND c.state=CASE WHEN stage='receipt' THEN 'action_pending' ELSE stage END
      AND (stage='awaiting_confirmation' OR c.action_version=v)
      AND (stage<>'action_pending' OR q.consumed_at+interval '15 minutes'>clock_timestamp())
      AND t1.disabled_at IS NULL AND c.revoked_at IS NULL AND c.closed_at IS NULL AND c.owner='bot'
      AND c.credential_ciphertext IS NOT NULL AND c.session_expires_at>clock_timestamp()
      AND c.credential_expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=t AND s.policy_scope='delivery-chat'
        AND (s.target_type='customer' AND s.target_ref=e.customer_ref OR s.target_ndr_id=n))
  )
$$;

CREATE FUNCTION guard_delivery_wire() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.delivery_wire<>OLD.delivery_wire THEN RAISE EXCEPTION 'Immutable wire format'; END IF;
  IF NOT NEW.delivery_wire THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NOT delivery_action_authorized(NEW.tenant_id,NEW.ndr_id,NEW.conversation_id,
    NEW.proposal_version,NEW.expected_version,NEW.kind,'awaiting_confirmation')
    THEN RAISE EXCEPTION 'Unauthorized delivery action'; END IF;
  IF TG_OP='UPDATE' AND (NEW.dispatch_started_at,NEW.attempt_count)
    IS DISTINCT FROM (OLD.dispatch_started_at,OLD.attempt_count) AND NOT (
      OLD.state='processing' AND NEW.state='processing' AND OLD.lease_token=NEW.lease_token
      AND OLD.lease_expires_at>clock_timestamp() AND OLD.dispatch_started_at IS NULL
      AND NEW.dispatch_started_at IS NOT NULL AND NEW.attempt_count=1
      AND delivery_action_authorized(NEW.tenant_id,NEW.ndr_id,NEW.conversation_id,
        NEW.proposal_version,NEW.expected_version,NEW.kind,'action_pending')
    ) THEN RAISE EXCEPTION 'Invalid delivery action marker'; END IF;
  IF NEW.delivery_receipt IS NOT NULL AND NOT (
    TG_OP='UPDATE' AND OLD.state='processing' AND OLD.dispatch_started_at IS NOT NULL
    AND OLD.lease_expires_at>clock_timestamp()
    AND delivery_action_authorized(NEW.tenant_id,NEW.ndr_id,NEW.conversation_id,
      NEW.proposal_version,NEW.expected_version,NEW.kind,'receipt')
    AND EXISTS (
      SELECT FROM messages m JOIN proposals p ON p.tenant_id=m.tenant_id AND p.conversation_id=m.conversation_id
        AND p.version=m.proposal_version
      WHERE m.tenant_id=NEW.tenant_id AND m.conversation_id=NEW.conversation_id
        AND m.sequence_no=NEW.delivery_receipt AND m.proposal_version=NEW.proposal_version
        AND m.sequence_no>p.presented_message_seq AND m.actor='assistant' AND m.content_ciphertext IS NOT NULL
    )
  ) THEN RAISE EXCEPTION 'Invalid delivery action receipt'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER delivery_wire_guard BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION guard_delivery_wire();
