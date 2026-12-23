-- Preserve installed 003 databases. Only confirmation sets the business authorization version.
ALTER TABLE conversations ADD COLUMN action_version bigint CHECK (action_version>0);
UPDATE conversations c SET action_version=a.expected_version
FROM actions a WHERE a.tenant_id=c.tenant_id AND a.conversation_id=c.conversation_id
  AND c.current_proposal_version=a.proposal_version AND (
    (c.state='action_pending' AND c.version=a.expected_version AND a.state IN ('pending','processing'))
    OR (a.dispatch_started_at IS NOT NULL AND a.state IN ('processing','uncertain'))
  );

ALTER TABLE actions
  DROP CONSTRAINT actions_state_check,
  ADD CHECK (state IN ('pending','processing','succeeded','failed','uncertain','blocked')),
  ADD COLUMN block_reason text CHECK (block_reason IN ('authorization_required','lease_limit','review')),
  ADD COLUMN lease_recoveries integer NOT NULL DEFAULT 0 CHECK (lease_recoveries>=0),
  ADD CHECK ((state='blocked')=(block_reason IS NOT NULL)),
  ADD CHECK (state<>'blocked' OR dispatch_started_at IS NULL);
-- 003 could mark an opt-out uncertain before dispatch. Restrict the repair to those records.
-- This transaction holds the ALTER TABLE exclusive lock. Preserve immutable keys and bodies.
ALTER TABLE actions DISABLE TRIGGER immutable_action;
UPDATE actions SET state='blocked',block_reason='authorization_required',outcome_code=NULL,
  updated_at=clock_timestamp()
  WHERE kind='opt_out' AND state='uncertain' AND dispatch_started_at IS NULL;
ALTER TABLE actions ENABLE TRIGGER immutable_action;
ALTER TABLE actions ADD CHECK (state<>'uncertain' OR dispatch_started_at IS NOT NULL);
CREATE INDEX actions_blocked ON actions(tenant_id,block_reason) WHERE state='blocked';
CREATE INDEX evaluator_grants ON conversations(tenant_id,credential_expires_at DESC)
  WHERE scope='evaluator' AND revoked_at IS NULL;

ALTER TABLE scheduled_jobs
  DROP CONSTRAINT scheduled_jobs_state_check,
  ADD CHECK (state IN ('pending','leased','completed','cancelled','review'));
CREATE INDEX jobs_review ON scheduled_jobs(tenant_id,due_at) WHERE state='review';

ALTER TABLE timeline_events DROP CONSTRAINT timeline_events_event_type_check,
  ADD CHECK (event_type IN
    ('conversation_started','message_received','message_saved','proposal_presented','proposal_superseded',
     'proposal_expired','proposal_drafted','action_created','action_succeeded','action_failed','action_pending',
     'action_uncertain','dispatch_authorized','human_takeover','outreach_suppressed','reminder_cancelled',
     'reminder_recorded','grant_revoked','conversation_closed','action_blocked','pin_unavailable',
     'pin_unserviceable','action_review_requested'));

-- Never allow a blocked queue entry to erase evidence or bypass review.
CREATE FUNCTION guard_blocked_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.state='blocked' AND OLD.dispatch_started_at IS NOT NULL)
    OR (OLD.state='blocked' AND NOT (
      OLD.kind='opt_out' AND OLD.block_reason='authorization_required'
      AND NEW.state='processing' AND NEW.dispatch_started_at IS NULL
    )) THEN RAISE EXCEPTION 'Action requires review'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER blocked_action BEFORE UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION guard_blocked_action();

INSERT INTO timeline_events (tenant_id,ndr_id,conversation_id,action_id,event_type,actor)
SELECT tenant_id,ndr_id,conversation_id,action_id,'action_blocked','system'
FROM actions WHERE state='blocked';
