-- Additive partial index for bounded demo opening catch-up scans.
-- Previously applied migrations 001–013 are preserved unchanged.
CREATE INDEX ndr_events_open_eligible
  ON ndr_events (tenant_id, received_at, ndr_id)
  WHERE lower(status) = 'open'
    AND customer_ref IS NOT NULL
    AND reason_code IN (
      'CUSTOMER_NOT_REACHABLE',
      'FUTURE_DELIVERY_REQUESTED',
      'ADDRESS_ISSUE',
      'CUSTOMER_REFUSED',
      'COD_NOT_READY'
    );
