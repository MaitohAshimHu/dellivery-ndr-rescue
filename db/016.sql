-- NULL preserves legacy and incomplete reservations without extending their life.
-- Only the provisioner writes the keyed baseline. Runtime can lease a read check.
ALTER TABLE sandbox_desks
  ADD COLUMN inventory_seal bytea CHECK (inventory_seal IS NULL OR (octet_length(inventory_seal)=32 AND ready_at IS NOT NULL)),
  ADD COLUMN check_until timestamptz;
