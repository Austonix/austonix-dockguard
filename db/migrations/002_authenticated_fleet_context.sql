-- Authenticated fleet context and least-privilege API-key credentials.
-- Additive only. This migration is applied by CI/test environments, never production automatically.

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS actor_id TEXT,
  ADD COLUMN IF NOT EXISTS scopes TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

-- Backfill only legacy keys (identified by the newly added NULL actor_id).
-- This predicate is stable on rerun, so later intentional scope revocations are
-- never overwritten by the idempotent migration.
UPDATE api_keys
SET scopes = CASE actor_role
  WHEN 'DISPATCHER' THEN ARRAY['documents:write', 'dashboard:read', 'agents:execute']::TEXT[]
  WHEN 'DRIVER' THEN ARRAY['gate-events:write']::TEXT[]
  ELSE ARRAY[]::TEXT[]
END
WHERE actor_id IS NULL;

-- Existing credentials receive a stable credential-level actor identity.
UPDATE api_keys
SET actor_id = 'api-key:' || id::text
WHERE actor_id IS NULL OR BTRIM(actor_id) = '';

-- Existing keys expire 90 days after their original creation date.
-- Keys already older than that are expired immediately and must be rotated.
UPDATE api_keys
SET expires_at = created_at + INTERVAL '90 days'
WHERE expires_at IS NULL;

ALTER TABLE api_keys
  ALTER COLUMN actor_id SET NOT NULL,
  ALTER COLUMN expires_at SET NOT NULL,
  ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '90 days');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'api_keys_scopes_allowlist'
      AND conrelid = 'api_keys'::regclass
  ) THEN
    ALTER TABLE api_keys
      ADD CONSTRAINT api_keys_scopes_allowlist
      CHECK (scopes <@ ARRAY[
        'documents:write',
        'dashboard:read',
        'agents:execute',
        'gate-events:write'
      ]::TEXT[]);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_api_keys_active_expiry
  ON api_keys (fleet_id, expires_at)
  WHERE is_active = TRUE AND revoked_at IS NULL;
