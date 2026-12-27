-- Each administrative request is reserved before any fixture POST. A missing
-- ready_at after interruption never authorizes reuse or an automatic replay.
CREATE TABLE sandbox_desks (
  tenant_id text NOT NULL REFERENCES tenants,
  batch_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz,
  token_digest bytea UNIQUE CHECK (octet_length(token_digest)=32),
  operator_id uuid UNIQUE,
  expires_at timestamptz,
  ended_at timestamptz,
  retired_at timestamptz,
  writes integer NOT NULL DEFAULT 0,
  recent integer NOT NULL DEFAULT 0,
  reset_at timestamptz,
  PRIMARY KEY (tenant_id,batch_id),
  CHECK (tenant_id ~ '^sandbox-desk-[a-f0-9]{64}$'),
  CHECK (num_nonnulls(token_digest,operator_id,expires_at,reset_at) IN (0,4)),
  CHECK (token_digest IS NULL OR ready_at IS NOT NULL)
);
CREATE INDEX sandbox_desks_age ON sandbox_desks (tenant_id,created_at);
CREATE INDEX sandbox_desks_expiry ON sandbox_desks (tenant_id,expires_at) WHERE ended_at IS NULL;

CREATE INDEX sandbox_desks_cleanup ON sandbox_desks (tenant_id,created_at) WHERE retired_at IS NULL;

CREATE TABLE sandbox_cases (
  tenant_id text NOT NULL,
  batch_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 6),
  ndr_id text NOT NULL,
  conversation_id uuid NOT NULL UNIQUE,
  awb text NOT NULL,
  customer_ref bytea NOT NULL CHECK (octet_length(customer_ref)=32),
  PRIMARY KEY (tenant_id,batch_id,position),
  UNIQUE (tenant_id,ndr_id),
  UNIQUE (tenant_id,awb),
  UNIQUE (tenant_id,customer_ref),
  FOREIGN KEY (tenant_id,batch_id) REFERENCES sandbox_desks,
  FOREIGN KEY (tenant_id,ndr_id,conversation_id) REFERENCES conversations(tenant_id,ndr_id,conversation_id)
);

-- Additional fence on the reserved tenant only. Preserve migration 013's
-- original guards and allow post-dispatch evidence after session expiry.
CREATE FUNCTION guard_sandbox_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.dispatch_started_at IS NOT NULL OR NEW.dispatch_started_at IS NULL)
    THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT FROM sandbox_cases f JOIN sandbox_desks d USING(tenant_id,batch_id)
    JOIN ndr_events n USING(tenant_id,ndr_id)
    WHERE f.tenant_id=NEW.tenant_id AND f.ndr_id=NEW.ndr_id
      AND f.awb=n.awb AND f.customer_ref=n.customer_ref AND d.token_digest IS NOT NULL
      AND (NEW.kind='opt_out' OR (
        f.conversation_id=NEW.conversation_id AND d.ended_at IS NULL AND d.expires_at>clock_timestamp()
        AND EXISTS (SELECT FROM browser_customer_sessions s WHERE s.tenant_id=f.tenant_id
          AND s.conversation_id=f.conversation_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())))
  ) THEN RAISE EXCEPTION 'Sandbox assignment unavailable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sandbox_assignment BEFORE INSERT OR UPDATE OF dispatch_started_at ON actions
  FOR EACH ROW WHEN (NEW.tenant_id ~ '^sandbox-desk-[a-f0-9]{64}$')
  EXECUTE FUNCTION guard_sandbox_assignment();
