CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS fleets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  dispatcher_email TEXT NOT NULL,
  dispatcher_phone TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS containers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  container_number TEXT NOT NULL,
  terminal TEXT NOT NULL,
  carrier TEXT NOT NULL,
  qr_token TEXT UNIQUE NOT NULL,
  assigned_driver_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'READY_TO_PULL',
  last_event_at TIMESTAMPTZ,
  lfd_at TIMESTAMPTZ,
  daily_rate_usd NUMERIC(10, 2) NOT NULL DEFAULT 225.00,
  is_empty_return BOOLEAN NOT NULL DEFAULT FALSE,
  reroute_terminal TEXT,
  reroute_instructions TEXT,
  bol_number TEXT,
  do_number TEXT,
  customs_hold BOOLEAN NOT NULL DEFAULT FALSE,
  hold_notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gate_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  container_id UUID NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  driver_phone TEXT,
  gps_lat DOUBLE PRECISION,
  gps_lng DOUBLE PRECISION,
  photo_url TEXT,
  notes TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS terminal_return_closures (
  terminal TEXT NOT NULL,
  carrier TEXT NOT NULL,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  reroute_terminal TEXT,
  reroute_instructions TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (terminal, carrier)
);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  fleet_id UUID NOT NULL,
  container_id UUID REFERENCES containers(id) ON DELETE SET NULL,
  alert_type TEXT NOT NULL,
  recipient TEXT NOT NULL,
  channel TEXT NOT NULL,
  message_body TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS carrier_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  container_id UUID NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL,
  billing_party TEXT NOT NULL,
  charge_type TEXT NOT NULL,
  billed_amount_usd NUMERIC(10, 2) NOT NULL,
  invoice_issued_at TIMESTAMPTZ NOT NULL,
  last_charge_incurred_at TIMESTAMPTZ NOT NULL,
  billed_dates JSONB NOT NULL DEFAULT '[]',
  invoice_metadata JSONB NOT NULL DEFAULT '{}',
  source_pdf_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fleet_id, invoice_number)
);

CREATE TABLE IF NOT EXISTS dispute_packets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL,
  container_id UUID NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  invoice_id UUID UNIQUE NOT NULL REFERENCES carrier_invoices(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  disputed_amount_usd NUMERIC(10, 2) NOT NULL DEFAULT 0,
  grounds JSONB NOT NULL DEFAULT '[]',
  evidence_manifest JSONB NOT NULL DEFAULT '[]',
  packet_pdf_url TEXT,
  generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inbound_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  sender_email TEXT,
  subject TEXT,
  attachment_url TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/pdf',
  doc_type TEXT NOT NULL DEFAULT 'UNKNOWN',
  extraction_status TEXT NOT NULL DEFAULT 'QUEUED',
  confidence_score NUMERIC(4, 3),
  extracted_payload JSONB NOT NULL DEFAULT '{}',
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  key_hash TEXT UNIQUE NOT NULL,
  label TEXT,
  actor_role TEXT NOT NULL DEFAULT 'DISPATCHER',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_containers_phone ON containers(assigned_driver_phone);
CREATE INDEX IF NOT EXISTS idx_containers_lookup ON containers(fleet_id, container_number);
CREATE INDEX IF NOT EXISTS idx_containers_lfd_active ON containers(fleet_id, lfd_at) WHERE status <> 'RETURNED';
CREATE INDEX IF NOT EXISTS idx_gate_events_container ON gate_events(container_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_gate_events_container_type ON gate_events(container_id, event_type, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispute_packets_fleet ON dispute_packets(fleet_id, status);
CREATE INDEX IF NOT EXISTS idx_inbound_docs_fleet ON inbound_documents(fleet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_keys_fleet ON api_keys(fleet_id) WHERE is_active = TRUE;
