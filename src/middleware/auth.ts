import crypto from 'node:crypto';
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { Pool } from 'pg';

export type ActorRole = 'DISPATCHER' | 'DRIVER' | 'SYSTEM';
export type AuthScope =
  | 'documents:write'
  | 'dashboard:read'
  | 'agents:execute'
  | 'gate-events:write'
  | 'gate-passes:manage';

export const AUTH_SCOPES: readonly AuthScope[] = [
  'documents:write',
  'dashboard:read',
  'agents:execute',
  'gate-events:write',
  'gate-passes:manage',
];

export interface AgentAuthContext {
  readonly fleetId: string;
  readonly actorId: string;
  readonly actorRole: ActorRole;
  readonly permissions: readonly AuthScope[];
  readonly credentialId: string;
  readonly authMethod: 'api_key';
}

export interface AuthenticatedAgentRequest extends Request {
  agentAuth?: AgentAuthContext;
}

const ROLE_ALLOWED_SCOPES: Record<ActorRole, readonly AuthScope[]> = {
  DISPATCHER: ['documents:write', 'dashboard:read', 'agents:execute', 'gate-passes:manage'],
  DRIVER: ['gate-events:write'],
  // SYSTEM credentials are intentionally powerless unless a future, explicit
  // platform-operator policy defines a separately reviewed scope.
  SYSTEM: [],
};

function isActorRole(value: unknown): value is ActorRole {
  return value === 'DISPATCHER' || value === 'DRIVER' || value === 'SYSTEM';
}

function isAuthScope(value: unknown): value is AuthScope {
  return typeof value === 'string' && AUTH_SCOPES.includes(value as AuthScope);
}

function freezeAuthContext(context: AgentAuthContext): AgentAuthContext {
  return Object.freeze({
    ...context,
    permissions: Object.freeze([...context.permissions]),
  });
}

/** Timing-safe comparison for credentials and signatures. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export type WebhookPurpose = 'INBOUND_EMAIL' | 'USSD' | 'QR';

export interface WebhookAuthContext {
  readonly fleetId: string;
  readonly credentialId: string;
  readonly purpose: WebhookPurpose;
}

export interface WebhookAuthenticatedRequest extends Request {
  webhookAuth?: WebhookAuthContext;
}

export async function createFleetWebhookCredential(
  pool: Pool,
  params: {
    fleetId: string;
    purpose: WebhookPurpose;
    label: string;
    expiresInDays?: number;
  }
): Promise<{ credentialId: string; rawToken: string; expiresAt: string }> {
  if (!params.fleetId?.trim() || !params.label?.trim()) {
    throw new Error('Fleet ID and webhook credential label are required.');
  }
  if (!['INBOUND_EMAIL', 'USSD', 'QR'].includes(params.purpose)) {
    throw new Error('Unsupported webhook purpose.');
  }
  const expiresInDays = params.expiresInDays ?? 90;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    throw new Error('Webhook credential expiry must be between 1 and 365 days.');
  }

  const rawToken = `dgwh_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = hashApiKey(rawToken);
  const result = await pool.query<{ id: string; expires_at: string }>(
    `INSERT INTO fleet_webhook_credentials
       (fleet_id, purpose, label, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + ($5::int * INTERVAL '1 day'))
     RETURNING id, expires_at`,
    [params.fleetId, params.purpose, params.label.trim(), tokenHash, expiresInDays]
  );

  return {
    credentialId: result.rows[0].id,
    rawToken,
    expiresAt: result.rows[0].expires_at,
  };
}

/**
 * Authenticates a single-fleet webhook credential and rejects stale or replayed
 * requests. This is DockGuard's normalized gateway contract; it does not claim
 * to validate a third-party provider's native signature. Providers unable to
 * send these headers must use a trusted relay that verifies their native
 * signature and forwards this credential + timestamp + nonce contract.
 */
export function createWebhookAuthMiddleware(
  pool: Pool,
  expectedPurpose: WebhookPurpose
): RequestHandler {
  return async (
    req: WebhookAuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const authHeader = String(req.headers.authorization ?? '');
    const rawToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : String(req.headers['x-dockguard-webhook-key'] ?? '').trim();
    const timestampHeader = String(req.headers['x-dockguard-timestamp'] ?? '').trim();
    const nonce = String(req.headers['x-dockguard-nonce'] ?? '').trim();
    const timestamp = Number(timestampHeader);
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (
      !rawToken ||
      !/^\d{10}$/.test(timestampHeader) ||
      !Number.isSafeInteger(timestamp) ||
      Math.abs(nowSeconds - timestamp) > 300 ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)
    ) {
      res.status(401).json({ error: 'Webhook credentials, timestamp or nonce are invalid.' });
      return;
    }

    let client: import('pg').PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const credentialRes = await client.query<{
        id: string;
        fleet_id: string;
      }>(
        `SELECT id, fleet_id
         FROM fleet_webhook_credentials
         WHERE token_hash = $1
           AND purpose = $2
           AND is_active = TRUE
           AND revoked_at IS NULL
           AND expires_at > NOW()
         LIMIT 1
         FOR UPDATE`,
        [hashApiKey(rawToken), expectedPurpose]
      );

      if ((credentialRes.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        res.status(401).json({ error: 'Invalid or expired webhook credential.' });
        return;
      }

      const credential = credentialRes.rows[0];

      await client.query(
        `DELETE FROM webhook_request_nonces
         WHERE credential_id = $1 AND expires_at < NOW()`,
        [credential.id]
      );

      const nonceRes = await client.query(
        `INSERT INTO webhook_request_nonces
           (credential_id, nonce, signed_at, expires_at)
         VALUES ($1, $2, to_timestamp($3), NOW() + INTERVAL '10 minutes')
         ON CONFLICT (credential_id, nonce) DO NOTHING
         RETURNING nonce`,
        [credential.id, nonce, timestamp]
      );

      if ((nonceRes.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'Webhook request replay detected.' });
        return;
      }

      const used = await client.query(
        `UPDATE fleet_webhook_credentials
         SET last_used_at = NOW()
         WHERE id = $1
           AND is_active = TRUE
           AND revoked_at IS NULL
           AND expires_at > NOW()
         RETURNING id`,
        [credential.id]
      );
      if ((used.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        res.status(401).json({ error: 'Invalid or expired webhook credential.' });
        return;
      }

      await client.query('COMMIT');
      req.webhookAuth = Object.freeze({
        fleetId: credential.fleet_id,
        credentialId: credential.id,
        purpose: expectedPurpose,
      });
      next();
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      console.error(
        '[Webhook Auth Error]',
        error instanceof Error ? error.message : 'Webhook authentication failed'
      );
      res.status(503).json({ error: 'Webhook authentication service unavailable.' });
    } finally {
      client?.release();
    }
  };
}

/** Hash an API key for storage / lookup (SHA-256 hex). */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * Authenticate a fleet API key. There is deliberately no body.fleetId fallback
 * and no environment bootstrap credential path. Tenant and actor identity are
 * sourced only from the active, unexpired, non-revoked credential record.
 */
export function createAgentAuthMiddleware(pool: Pool): RequestHandler {
  return async (
    req: AuthenticatedAgentRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const authHeader = String(req.headers.authorization ?? '');
      const rawKey = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : String(req.headers['x-api-key'] ?? '').trim();

      if (!rawKey) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const keyHash = hashApiKey(rawKey);
      const keyRes = await pool.query<{
        id: string;
        fleet_id: string;
        actor_id: string;
        actor_role: string;
        scopes: string[];
      }>(
        `SELECT id, fleet_id, actor_id, actor_role, scopes
         FROM api_keys
         WHERE key_hash = $1
           AND is_active = TRUE
           AND revoked_at IS NULL
           AND expires_at > NOW()
         LIMIT 1`,
        [keyHash]
      );

      if ((keyRes.rowCount ?? 0) === 0) {
        res.status(401).json({ error: 'Invalid or expired API key.' });
        return;
      }

      const row = keyRes.rows[0];
      if (!isActorRole(row.actor_role) || !row.actor_id?.trim()) {
        res.status(403).json({ error: 'API credential identity is invalid.' });
        return;
      }

      const storedScopes = Array.isArray(row.scopes) ? row.scopes : [];
      if (!storedScopes.every(isAuthScope)) {
        res.status(403).json({ error: 'API credential permissions are invalid.' });
        return;
      }
      const permissions = storedScopes as AuthScope[];
      const roleAllowed = ROLE_ALLOWED_SCOPES[row.actor_role];
      if (permissions.some((scope) => !roleAllowed.includes(scope))) {
        res.status(403).json({ error: 'API credential role does not allow its permissions.' });
        return;
      }

      const usedCredential = await pool.query(
        `UPDATE api_keys
         SET last_used_at = NOW()
         WHERE id = $1
           AND is_active = TRUE
           AND revoked_at IS NULL
           AND expires_at > NOW()
         RETURNING id`,
        [row.id]
      );
      // Re-check conditions atomically so a key revoked/expired after SELECT
      // cannot win a lookup-vs-use race.
      if ((usedCredential.rowCount ?? 0) !== 1) {
        res.status(401).json({ error: 'Invalid or expired API key.' });
        return;
      }

      req.agentAuth = freezeAuthContext({
        fleetId: row.fleet_id,
        actorId: row.actor_id,
        actorRole: row.actor_role,
        permissions,
        credentialId: row.id,
        authMethod: 'api_key',
      });
      next();
    } catch (err) {
      // Avoid logging credentials, request bodies or untrusted payloads.
      console.error(
        '[Agent Auth Error]',
        err instanceof Error ? err.message : 'Authentication operation failed'
      );
      res.status(503).json({ error: 'Authentication service unavailable.' });
    }
  };
}

export function requirePermission(scope: AuthScope): RequestHandler {
  return (req: AuthenticatedAgentRequest, res: Response, next: NextFunction): void => {
    if (!req.agentAuth) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!req.agentAuth.permissions.includes(scope)) {
      res.status(403).json({ error: 'Insufficient permission.' });
      return;
    }
    next();
  };
}

/** Mint a single-use-visible fleet API key with role-bounded permissions. */
export async function createFleetApiKey(
  pool: Pool,
  params: {
    fleetId: string;
    actorId: string;
    label?: string;
    actorRole?: ActorRole;
    permissions?: readonly AuthScope[];
    expiresInDays?: number;
  }
): Promise<{ apiKeyId: string; rawKey: string; expiresAt: string }> {
  const actorId = params.actorId.trim();
  if (!params.fleetId.trim() || !actorId) {
    throw new Error('Fleet ID and trusted actor ID are required to create an API key.');
  }

  const actorRole = params.actorRole ?? 'DISPATCHER';
  if (!isActorRole(actorRole)) throw new Error('Unsupported API-key actor role.');

  const allowed = ROLE_ALLOWED_SCOPES[actorRole];
  const permissions = params.permissions ?? allowed;
  if (
    permissions.some((scope) => !isAuthScope(scope) || !allowed.includes(scope)) ||
    new Set(permissions).size !== permissions.length
  ) {
    throw new Error('Requested API-key permissions exceed the actor role policy.');
  }

  const expiresInDays = params.expiresInDays ?? 90;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    throw new Error('API-key expiry must be between 1 and 365 days.');
  }

  const rawKey = `dg_${crypto.randomBytes(24).toString('base64url')}`;
  const keyHash = hashApiKey(rawKey);
  const result = await pool.query<{ id: string; expires_at: string }>(
    `INSERT INTO api_keys
       (fleet_id, actor_id, key_hash, label, actor_role, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::text[], NOW() + ($7::int * INTERVAL '1 day'))
     RETURNING id, expires_at`,
    [
      params.fleetId,
      actorId,
      keyHash,
      params.label ?? null,
      actorRole,
      [...permissions],
      expiresInDays,
    ]
  );
  return {
    apiKeyId: result.rows[0].id,
    rawKey,
    expiresAt: result.rows[0].expires_at,
  };
}
