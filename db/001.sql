-- Initial identity and deduplication boundary. Raw customer messages do not belong here.
CREATE TABLE IF NOT EXISTS ndr_events (
  tenant_id text NOT NULL,
  ndr_id text NOT NULL,
  awb text NOT NULL,
  reason_code text NOT NULL,
  attempted_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ndr_id)
);
CREATE INDEX IF NOT EXISTS ndr_by_awb ON ndr_events (tenant_id, awb);
