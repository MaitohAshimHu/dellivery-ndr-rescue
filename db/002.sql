ALTER TABLE ndr_events
  ADD COLUMN brand text,
  ADD COLUMN status text,
  ADD COLUMN preferred_language text;

CREATE TABLE ndr_poll_progress (
  tenant_id text PRIMARY KEY,
  next_page integer NOT NULL CHECK (next_page > 0),
  scan_started_at timestamptz NOT NULL
);
