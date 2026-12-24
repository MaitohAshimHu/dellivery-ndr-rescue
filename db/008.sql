-- Legacy v0 actions remain queue-only. Frozen address actions require an exact claim.
ALTER TABLE actions
  ADD COLUMN address_wire boolean NOT NULL DEFAULT false,
  ADD COLUMN address_receipt bigint,
  ADD CHECK (NOT address_wire OR (payload_version=0 AND kind='address_update' AND attempt_count<=1)),
  ADD CHECK (address_receipt IS NULL OR (address_wire AND state='succeeded')),
  ADD FOREIGN KEY (tenant_id,conversation_id,address_receipt,proposal_version)
    REFERENCES messages (tenant_id,conversation_id,sequence_no,proposal_version);

CREATE FUNCTION guard_address_wire() RETURNS trigger LANGUAGE plpgsql AS $$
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
        AND c.scope='evaluator' AND n.reason_code='ADDRESS_ISSUE' AND lower(n.status)='open'
        AND n.customer_ref IS NOT NULL AND c.owner='bot' AND c.closed_at IS NULL
        AND c.current_proposal_version=NEW.proposal_version AND p.version=NEW.proposal_version
        AND p.kind='address_update' AND p.status='consumed' AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp())
        AND (TG_OP='INSERT' OR (c.state='action_pending' AND c.action_version=NEW.expected_version))
        AND t.disabled_at IS NULL AND c.revoked_at IS NULL AND c.credential_ciphertext IS NOT NULL
        AND c.session_expires_at>clock_timestamp() AND c.credential_expires_at>clock_timestamp()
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
CREATE TRIGGER address_wire_guard BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION guard_address_wire();
