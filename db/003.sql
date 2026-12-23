CREATE TABLE tenants (
  tenant_id text PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('demo','evaluator')),
  credential_fingerprint bytea CHECK (octet_length(credential_fingerprint)=32),
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  UNIQUE (tenant_id, scope),
  UNIQUE (scope, credential_fingerprint),
  CHECK (scope='demo' OR credential_fingerprint IS NOT NULL)
);

-- The two previous migrations only accepted demo data, including progress-only tenants.
INSERT INTO tenants (tenant_id, scope)
SELECT tenant_id, 'demo' FROM ndr_events
UNION SELECT tenant_id, 'demo' FROM ndr_poll_progress;

ALTER TABLE ndr_events
  ADD FOREIGN KEY (tenant_id) REFERENCES tenants,
  ADD COLUMN customer_ref bytea CHECK (octet_length(customer_ref)=32);
CREATE INDEX ndr_by_customer ON ndr_events (tenant_id, customer_ref) WHERE customer_ref IS NOT NULL;
ALTER TABLE ndr_poll_progress ADD FOREIGN KEY (tenant_id) REFERENCES tenants;

CREATE TABLE conversations (
  conversation_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  scope text NOT NULL,
  ndr_id text NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN
    ('open','collecting','awaiting_confirmation','action_pending','needs_review','resolved','closed')),
  owner text NOT NULL DEFAULT 'bot' CHECK (owner IN ('bot','human')),
  owner_ref uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  current_proposal_version integer,
  next_message_seq bigint NOT NULL DEFAULT 1 CHECK (next_message_seq>0),
  language text,
  credential_ciphertext bytea,
  credential_expires_at timestamptz,
  session_expires_at timestamptz,
  token_digest bytea UNIQUE CHECK (octet_length(token_digest)=32),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_inbound_at timestamptz,
  closed_at timestamptz,
  close_reason text CHECK (close_reason IN ('stop','resolved','rto','closed')),
  FOREIGN KEY (tenant_id,scope) REFERENCES tenants(tenant_id,scope),
  FOREIGN KEY (tenant_id,ndr_id) REFERENCES ndr_events,
  UNIQUE (tenant_id,conversation_id),
  UNIQUE (tenant_id,ndr_id,conversation_id),
  CHECK (owner='human' OR owner_ref IS NULL),
  CHECK (state NOT IN ('awaiting_confirmation','action_pending','needs_review') OR current_proposal_version IS NOT NULL),
  CHECK ((state IN ('resolved','closed')) = (closed_at IS NOT NULL)),
  CHECK ((closed_at IS NULL) = (close_reason IS NULL)),
  CHECK (CASE WHEN scope='demo' THEN
    num_nonnulls(credential_ciphertext,credential_expires_at,session_expires_at,token_digest)=0
  ELSE credential_expires_at IS NOT NULL AND session_expires_at IS NOT NULL AND
    (revoked_at IS NOT NULL OR (credential_ciphertext IS NOT NULL AND token_digest IS NOT NULL)) END)
);
CREATE UNIQUE INDEX conversations_one_active ON conversations(tenant_id,ndr_id) WHERE closed_at IS NULL;
CREATE INDEX conversations_inbox ON conversations(tenant_id,state,updated_at DESC);
CREATE INDEX conversations_owner ON conversations(tenant_id,owner,updated_at DESC);

CREATE TABLE proposals (
  tenant_id text NOT NULL,
  conversation_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  kind text NOT NULL CHECK (kind IN ('reattempt','address_update','prepaid','rto')),
  status text NOT NULL CHECK (status IN ('draft','presented','superseded','consumed','expired')),
  payload_ciphertext bytea NOT NULL,
  presented_message_seq bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  consumed_at timestamptz,
  PRIMARY KEY (tenant_id,conversation_id,version),
  UNIQUE (tenant_id,conversation_id,version,kind),
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,conversation_id),
  CHECK ((status='consumed') = (consumed_at IS NOT NULL)),
  CHECK (status NOT IN ('presented','consumed') OR presented_message_seq IS NOT NULL)
);
CREATE UNIQUE INDEX proposals_current ON proposals(tenant_id,conversation_id)
  WHERE status IN ('draft','presented');
ALTER TABLE conversations ADD FOREIGN KEY (tenant_id,conversation_id,current_proposal_version)
  REFERENCES proposals;

CREATE FUNCTION guard_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.status IN ('consumed','superseded','expired') OR
     NEW.created_at IS DISTINCT FROM OLD.created_at OR
     (OLD.status='presented' AND NEW.status NOT IN ('consumed','superseded','expired')) OR
     (NEW.tenant_id,NEW.conversation_id,NEW.version,NEW.kind,NEW.payload_ciphertext,NEW.presented_message_seq,NEW.expires_at)
     IS DISTINCT FROM
     (OLD.tenant_id,OLD.conversation_id,OLD.version,OLD.kind,OLD.payload_ciphertext,OLD.presented_message_seq,OLD.expires_at)
     THEN RAISE EXCEPTION 'Immutable proposal'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_proposal BEFORE UPDATE OR DELETE ON proposals
  FOR EACH ROW EXECUTE FUNCTION guard_proposal();

CREATE TABLE messages (
  tenant_id text NOT NULL,
  conversation_id uuid NOT NULL,
  sequence_no bigint NOT NULL CHECK (sequence_no>0),
  actor text NOT NULL CHECK (actor IN ('customer','assistant','human','system')),
  content_ciphertext bytea,
  language text,
  proposal_version integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  purge_after timestamptz,
  PRIMARY KEY (tenant_id,conversation_id,sequence_no),
  UNIQUE (tenant_id,conversation_id,sequence_no,proposal_version),
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,conversation_id),
  FOREIGN KEY (tenant_id,conversation_id,proposal_version) REFERENCES proposals
);
ALTER TABLE proposals ADD FOREIGN KEY (tenant_id,conversation_id,presented_message_seq,version)
  REFERENCES messages(tenant_id,conversation_id,sequence_no,proposal_version) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX messages_retention ON messages(purge_after) WHERE content_ciphertext IS NOT NULL;

CREATE TABLE suppressions (
  suppression_id uuid PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants,
  policy_scope text NOT NULL,
  target_type text NOT NULL CHECK (target_type IN ('customer','ndr')),
  target_ndr_id text,
  FOREIGN KEY (tenant_id,target_ndr_id) REFERENCES ndr_events,
  CHECK ((target_type='ndr')=(target_ndr_id IS NOT NULL)),
  target_ref bytea NOT NULL CHECK (octet_length(target_ref)=32),
  created_at timestamptz NOT NULL DEFAULT now(),
  ack_reserved_at timestamptz,
  UNIQUE (tenant_id,suppression_id),
  UNIQUE (tenant_id,policy_scope,target_type,target_ref)
);

CREATE TABLE actions (
  action_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  ndr_id text NOT NULL,
  conversation_id uuid,
  proposal_version integer,
  suppression_id uuid,
  shipment_ref bytea CHECK (octet_length(shipment_ref)=32),
  kind text NOT NULL CHECK (kind IN ('reattempt','address_update','prepaid','rto','opt_out')),
  idempotency_key uuid NOT NULL UNIQUE,
  payload_ciphertext bytea NOT NULL,
  expected_version bigint,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','succeeded','failed','uncertain')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count>=0),
  next_retry_at timestamptz DEFAULT now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  dispatch_started_at timestamptz,
  outcome_code text CHECK (outcome_code IN
    ('confirmed','rejected','unconfirmed','retry_safe','lease_expired','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id,ndr_id,action_id),
  UNIQUE (tenant_id,conversation_id,proposal_version,kind),
  UNIQUE (tenant_id,shipment_ref),
  FOREIGN KEY (tenant_id,ndr_id) REFERENCES ndr_events,
  FOREIGN KEY (tenant_id,ndr_id,conversation_id) REFERENCES conversations(tenant_id,ndr_id,conversation_id),
  FOREIGN KEY (tenant_id,conversation_id,proposal_version,kind)
    REFERENCES proposals(tenant_id,conversation_id,version,kind),
  FOREIGN KEY (tenant_id,suppression_id) REFERENCES suppressions(tenant_id,suppression_id),
  CHECK (CASE WHEN kind='opt_out' THEN
    suppression_id IS NOT NULL AND shipment_ref IS NOT NULL AND proposal_version IS NULL
    ELSE suppression_id IS NULL AND shipment_ref IS NULL AND proposal_version IS NOT NULL
      AND conversation_id IS NOT NULL AND expected_version IS NOT NULL END),
  CHECK ((state='processing')=(lease_token IS NOT NULL)),
  CHECK (state<>'pending' OR (dispatch_started_at IS NULL AND next_retry_at IS NOT NULL)),
  CHECK ((lease_token IS NULL)=(lease_expires_at IS NULL)),
  CHECK ((state IN ('succeeded','failed'))=(completed_at IS NOT NULL)),
  CHECK (dispatch_started_at IS NULL OR attempt_count>0),
  CHECK (state<>'succeeded' OR dispatch_started_at IS NOT NULL),
  CHECK (state<>'succeeded' OR outcome_code IS NOT DISTINCT FROM 'confirmed')
);
CREATE INDEX actions_due ON actions(tenant_id,next_retry_at) WHERE state='pending';
CREATE INDEX actions_expired ON actions(tenant_id,lease_expires_at) WHERE state='processing';
CREATE INDEX actions_review ON actions(tenant_id,updated_at) WHERE state='uncertain';

CREATE FUNCTION guard_action() RETURNS trigger LANGUAGE plpgsql AS $$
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
  ELSIF (OLD.state='uncertain' AND NEW.state NOT IN ('succeeded','failed'))
    OR (OLD.dispatch_started_at IS NOT NULL AND NEW.state='processing' AND
        (NEW.lease_token,NEW.dispatch_started_at,NEW.attempt_count)
          IS DISTINCT FROM (OLD.lease_token,OLD.dispatch_started_at,OLD.attempt_count))
    OR (OLD.state='pending' AND NEW.state<>'processing')
    OR (OLD.state='processing' AND NEW.state='pending' AND NEW.outcome_code IS DISTINCT FROM 'retry_safe')
    OR OLD.state IN ('succeeded','failed') OR
    (NEW.action_id,NEW.tenant_id,NEW.ndr_id,NEW.conversation_id,NEW.proposal_version,
     NEW.suppression_id,NEW.shipment_ref,NEW.kind,NEW.idempotency_key,NEW.payload_ciphertext,NEW.expected_version)
    IS DISTINCT FROM
    (OLD.action_id,OLD.tenant_id,OLD.ndr_id,OLD.conversation_id,OLD.proposal_version,
     OLD.suppression_id,OLD.shipment_ref,OLD.kind,OLD.idempotency_key,OLD.payload_ciphertext,OLD.expected_version)
    THEN RAISE EXCEPTION 'Immutable action'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_action BEFORE INSERT OR UPDATE OR DELETE ON actions
  FOR EACH ROW EXECUTE FUNCTION guard_action();

CREATE TABLE timeline_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL,
  ndr_id text NOT NULL,
  conversation_id uuid,
  proposal_version integer,
  action_id uuid,
  event_type text NOT NULL CHECK (event_type IN
    ('conversation_started','message_received','message_saved','proposal_presented','proposal_superseded',
     'proposal_expired','proposal_drafted','action_created','action_succeeded','action_failed','action_pending',
     'action_uncertain','dispatch_authorized','human_takeover','outreach_suppressed','reminder_cancelled',
     'reminder_recorded','grant_revoked','conversation_closed')),
  actor text NOT NULL CHECK (actor IN ('customer','assistant','human','system')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,ndr_id) REFERENCES ndr_events,
  FOREIGN KEY (tenant_id,ndr_id,conversation_id) REFERENCES conversations(tenant_id,ndr_id,conversation_id),
  FOREIGN KEY (tenant_id,conversation_id,proposal_version) REFERENCES proposals,
  FOREIGN KEY (tenant_id,ndr_id,action_id) REFERENCES actions(tenant_id,ndr_id,action_id),
  CHECK (proposal_version IS NULL OR conversation_id IS NOT NULL)
);
CREATE INDEX timeline_shipment ON timeline_events(tenant_id,ndr_id,event_id);

-- Opt-outs can lack a conversation or proposal. Nullable FK components alone skip those checks.
CREATE FUNCTION guard_timeline_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM actions a WHERE a.tenant_id=NEW.tenant_id AND a.ndr_id=NEW.ndr_id
      AND a.action_id=NEW.action_id AND a.conversation_id IS NOT DISTINCT FROM NEW.conversation_id
      AND a.proposal_version IS NOT DISTINCT FROM NEW.proposal_version
  ) THEN RAISE EXCEPTION 'Unrelated timeline action'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER timeline_action BEFORE INSERT OR UPDATE ON timeline_events
  FOR EACH ROW WHEN (NEW.action_id IS NOT NULL) EXECUTE FUNCTION guard_timeline_action();

CREATE TABLE scheduled_jobs (
  job_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  conversation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('reminder','silence_handoff')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','completed','cancelled')),
  expected_version bigint NOT NULL CHECK (expected_version>0),
  due_at timestamptz NOT NULL,
  lease_token uuid,
  lease_expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count>=0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  cancel_reason text CHECK (cancel_reason IN ('reply','takeover','stop','stale','closed','revoked')),
  UNIQUE (tenant_id,conversation_id,kind),
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,conversation_id),
  CHECK ((state='leased')=(lease_token IS NOT NULL)),
  CHECK ((state IN ('completed','cancelled'))=(completed_at IS NOT NULL)),
  CHECK ((state='cancelled')=(cancel_reason IS NOT NULL)),
  CHECK ((lease_token IS NULL)=(lease_expires_at IS NULL))
);
CREATE INDEX jobs_due ON scheduled_jobs(tenant_id,due_at,job_id) WHERE state='pending';
CREATE INDEX jobs_expired ON scheduled_jobs(tenant_id,lease_expires_at) WHERE state='leased';

CREATE TABLE tms_rate_limits (
  quota_ref bytea PRIMARY KEY CHECK (octet_length(quota_ref)=32),
  attempt_times timestamptz[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(attempt_times)<=30 AND array_position(attempt_times,NULL) IS NULL),
  cooldown_until_ms numeric,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A single statement/transaction per attempt. Take the clock reading after acquiring the row.
CREATE FUNCTION reserve_tms_attempt(ref bytea, capacity integer)
RETURNS TABLE(source text, delay_ms numeric) LANGUAGE plpgsql AS $$
DECLARE
  attempts timestamptz[];
  cooldown numeric;
  instant timestamptz;
  local_until numeric;
BEGIN
  IF capacity NOT IN (24,30) OR capacity IS NULL THEN RAISE EXCEPTION 'Invalid capacity'; END IF;
  INSERT INTO tms_rate_limits(quota_ref) VALUES(ref) ON CONFLICT DO NOTHING;
  SELECT attempt_times,cooldown_until_ms INTO STRICT attempts,cooldown
    FROM tms_rate_limits WHERE quota_ref=ref FOR UPDATE;
  instant := clock_timestamp();
  attempts := ARRAY(SELECT stamp FROM unnest(attempts) AS stamp
    WHERE stamp>instant-interval '60 seconds' ORDER BY stamp);
  local_until := extract(epoch FROM attempts[cardinality(attempts)-capacity+1])*1000 + 60000;
  IF greatest(cooldown,local_until)>extract(epoch FROM instant)*1000 THEN
    source := CASE WHEN cooldown=greatest(cooldown,local_until) THEN 'upstream' ELSE 'local' END;
    delay_ms := ceil(greatest(cooldown,local_until)-extract(epoch FROM instant)*1000);
  ELSE
    UPDATE tms_rate_limits SET attempt_times=array_append(attempts,instant),updated_at=instant WHERE quota_ref=ref;
    source := 'admitted';
    delay_ms := 0;
  END IF;
  RETURN NEXT;
END $$;
