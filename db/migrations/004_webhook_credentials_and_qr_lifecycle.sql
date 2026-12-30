-- Per-fleet webhook credentials with short-lived replay protection,
-- plus expiring/revocable dynamic QR passes.
-- No provider-specific signature semantics are assumed here: inbound systems
-- must send a tenant-specific secret over TLS with timestamp and unique nonce.

ALTER TABLE containers
  ADD COLUMN IF NOT EXISTS qr_token_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_token_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_token_last_used_at TIMESTAMPTZ;

-- Existing passes receive a seven-day transition window from migration
-- time because the original container schema did not record QR issue time.
UPDATE containers
SET qr_token_expires_at = NOW() + INTERVAL '7 days'
WHERE qr_token_expires_at IS NULL;

ALTER TABLE containers
  ALTER COLUMN qr_token_expires_at SET NOT NULL,
  ALTER COLUMN qr_token_expires_at SET DEFAULT (NOW() + INTERVAL '7 days');

CREATE INDEX IF NOT EXISTS idx_containers_qr_active
  ON containers (fleet_id, qr_token_expires_at)
  WHERE qr_token_revoked_at IS NULL;

ALTER TABLE api_keys
  DROP CONSTRAINT IF EXISTS api_keys_scopes_allowlist;

ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_scopes_allowlist
  CHECK (scopes <@ ARRAY[
    'documents:write',
    'dashboard:read',
    'agents:execute',
    'gate-events:write',
    'gate-passes:manage'
  ]::TEXT[]);

CREATE TABLE IF NOT EXISTS fleet_webhook_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('INBOUND_EMAIL', 'USSD', 'QR')),
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fleet_id, purpose, label)
);

CREATE INDEX IF NOT EXISTS idx_fleet_webhook_credentials_active
  ON fleet_webhook_credentials (fleet_id, purpose, expires_at)
  WHERE is_active = TRUE AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS webhook_request_nonces (
  credential_id UUID NOT NULL REFERENCES fleet_webhook_credentials(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL CHECK (length(nonce) BETWEEN 16 AND 128),
  signed_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (credential_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_webhook_request_nonces_expiry
  ON webhook_request_nonces (expires_at);
