-- DockGuard Agentic Runtime foundation.
-- Existing application tenancy is fleet_id; it is the tenant boundary in this migration.
-- RLS is intentionally not enabled until every connection sets app.fleet_id transaction-locally.

CREATE TABLE IF NOT EXISTS agent_run_traces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  document_id UUID,
  idempotency_key TEXT NOT NULL,
  graph_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model_id TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  memory_snapshot JSONB NOT NULL DEFAULT '{}',
  raw_model_output JSONB,
  validator_results JSONB NOT NULL DEFAULT '[]',
  final_action TEXT NOT NULL,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fleet_id, idempotency_key),
  UNIQUE (fleet_id, id)
);

CREATE TABLE IF NOT EXISTS extraction_field_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  document_id UUID NOT NULL,
  field_name TEXT NOT NULL,
  field_value TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('pdf_bbox','email_header','terminal_api','dispatcher_override')),
  source_id TEXT NOT NULL,
  page_number INTEGER,
  bbox JSONB,
  line_reference TEXT,
  raw_text_snippet TEXT NOT NULL,
  verified_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS carrier_terminal_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  carrier TEXT NOT NULL,
  terminal TEXT NOT NULL,
  profile_version INTEGER NOT NULL DEFAULT 1,
  rules JSONB NOT NULL DEFAULT '{}',
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fleet_id, carrier, terminal)
);

CREATE TABLE IF NOT EXISTS dispatcher_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  document_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','CORRECTED','REJECTED','ESCALATED')),
  exception_reasons JSONB NOT NULL DEFAULT '[]',
  proposed_values JSONB NOT NULL DEFAULT '{}',
  verified_values JSONB,
  assigned_to TEXT,
  due_at TIMESTAMPTZ,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_eval_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID REFERENCES fleets(id) ON DELETE SET NULL,
  case_key TEXT NOT NULL UNIQUE,
  dataset_version TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  expected_fields JSONB NOT NULL,
  labels JSONB NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_cost_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  run_id UUID,
  component TEXT NOT NULL CHECK (component IN ('ocr','llm','sms','email','storage')),
  amount_usd NUMERIC(12,6) NOT NULL CHECK (amount_usd >= 0),
  units NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (units >= 0),
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fleet-aware references prevent evidence and cost rows from attaching
-- to records owned by another fleet. The parent composite keys also support
-- the application-level ownership invariant before RLS is enabled.
DO $
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'inbound_documents'::regclass
      AND conname = 'inbound_documents_fleet_id_id_unique'
  ) THEN
    ALTER TABLE inbound_documents
      ADD CONSTRAINT inbound_documents_fleet_id_id_unique UNIQUE (fleet_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_run_traces'::regclass
      AND conname = 'agent_run_traces_fleet_id_id_unique'
  ) THEN
    ALTER TABLE agent_run_traces
      ADD CONSTRAINT agent_run_traces_fleet_id_id_unique UNIQUE (fleet_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_run_traces'::regclass
      AND conname = 'agent_run_traces_document_fleet_fk'
  ) THEN
    ALTER TABLE agent_run_traces
      ADD CONSTRAINT agent_run_traces_document_fleet_fk
      FOREIGN KEY (fleet_id, document_id)
      REFERENCES inbound_documents (fleet_id, id)
      ON DELETE SET NULL (document_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'extraction_field_evidence'::regclass
      AND conname = 'extraction_field_evidence_document_fleet_fk'
  ) THEN
    ALTER TABLE extraction_field_evidence
      ADD CONSTRAINT extraction_field_evidence_document_fleet_fk
      FOREIGN KEY (fleet_id, document_id)
      REFERENCES inbound_documents (fleet_id, id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'dispatcher_reviews'::regclass
      AND conname = 'dispatcher_reviews_document_fleet_fk'
  ) THEN
    ALTER TABLE dispatcher_reviews
      ADD CONSTRAINT dispatcher_reviews_document_fleet_fk
      FOREIGN KEY (fleet_id, document_id)
      REFERENCES inbound_documents (fleet_id, id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tenant_cost_events'::regclass
      AND conname = 'tenant_cost_events_run_fleet_fk'
  ) THEN
    ALTER TABLE tenant_cost_events
      ADD CONSTRAINT tenant_cost_events_run_fleet_fk
      FOREIGN KEY (fleet_id, run_id)
      REFERENCES agent_run_traces (fleet_id, id)
      ON DELETE SET NULL (run_id);
  END IF;
END $;

CREATE INDEX IF NOT EXISTS idx_agent_traces_fleet_created ON agent_run_traces(fleet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_field_evidence_document ON extraction_field_evidence(fleet_id, document_id, field_name);
CREATE INDEX IF NOT EXISTS idx_dispatcher_reviews_queue ON dispatcher_reviews(fleet_id, status, due_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_cost_events_fleet_created ON tenant_cost_events(fleet_id, created_at DESC);
