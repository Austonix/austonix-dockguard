-- Enforce tenant ownership at the relational boundary for gate events,
-- carrier invoices, dispute packets and alert deliveries.
-- This migration is additive; it does not enable RLS.

-- Composite target keys used by tenant-aware foreign keys.
DO $mig$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'containers'::regclass
      AND conname = 'containers_fleet_id_id_unique'
  ) THEN
    ALTER TABLE containers
      ADD CONSTRAINT containers_fleet_id_id_unique UNIQUE (fleet_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'carrier_invoices'::regclass
      AND conname = 'carrier_invoices_fleet_id_id_container_unique'
  ) THEN
    ALTER TABLE carrier_invoices
      ADD CONSTRAINT carrier_invoices_fleet_id_id_container_unique
      UNIQUE (fleet_id, id, container_id);
  END IF;
END $mig$;

-- Gate events now carry the owning fleet as immutable relational data.
ALTER TABLE gate_events
  ADD COLUMN IF NOT EXISTS fleet_id UUID;

UPDATE gate_events ge
SET fleet_id = c.fleet_id
FROM containers c
WHERE ge.container_id = c.id
  AND ge.fleet_id IS NULL;

DO $mig$
BEGIN
  IF EXISTS (SELECT 1 FROM gate_events WHERE fleet_id IS NULL) THEN
    RAISE EXCEPTION 'Cannot derive fleet ownership for one or more gate events';
  END IF;
END $mig$;

ALTER TABLE gate_events
  ALTER COLUMN fleet_id SET NOT NULL;

-- Prevent cross-fleet event/container relationships.
DO $mig$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'gate_events'::regclass
      AND conname = 'gate_events_fleet_container_fk'
  ) THEN
    ALTER TABLE gate_events
      ADD CONSTRAINT gate_events_fleet_container_fk
      FOREIGN KEY (fleet_id, container_id)
      REFERENCES containers (fleet_id, id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'carrier_invoices'::regclass
      AND conname = 'carrier_invoices_fleet_container_fk'
  ) THEN
    ALTER TABLE carrier_invoices
      ADD CONSTRAINT carrier_invoices_fleet_container_fk
      FOREIGN KEY (fleet_id, container_id)
      REFERENCES containers (fleet_id, id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'dispute_packets'::regclass
      AND conname = 'dispute_packets_fleet_container_fk'
  ) THEN
    ALTER TABLE dispute_packets
      ADD CONSTRAINT dispute_packets_fleet_container_fk
      FOREIGN KEY (fleet_id, container_id)
      REFERENCES containers (fleet_id, id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'dispute_packets'::regclass
      AND conname = 'dispute_packets_invoice_fleet_container_fk'
  ) THEN
    ALTER TABLE dispute_packets
      ADD CONSTRAINT dispute_packets_invoice_fleet_container_fk
      FOREIGN KEY (fleet_id, invoice_id, container_id)
      REFERENCES carrier_invoices (fleet_id, id, container_id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'alert_deliveries'::regclass
      AND conname = 'alert_deliveries_fleet_fk'
  ) THEN
    ALTER TABLE alert_deliveries
      ADD CONSTRAINT alert_deliveries_fleet_fk
      FOREIGN KEY (fleet_id)
      REFERENCES fleets (id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'alert_deliveries'::regclass
      AND conname = 'alert_deliveries_fleet_container_fk'
  ) THEN
    ALTER TABLE alert_deliveries
      ADD CONSTRAINT alert_deliveries_fleet_container_fk
      FOREIGN KEY (fleet_id, container_id)
      REFERENCES containers (fleet_id, id)
      ON DELETE SET NULL (container_id);
  END IF;
END $mig$;

CREATE INDEX IF NOT EXISTS idx_gate_events_fleet_container_recorded
  ON gate_events (fleet_id, container_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_carrier_invoices_fleet_container
  ON carrier_invoices (fleet_id, container_id);

CREATE INDEX IF NOT EXISTS idx_dispute_packets_fleet_invoice
  ON dispute_packets (fleet_id, invoice_id);

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_fleet_container
  ON alert_deliveries (fleet_id, container_id);
