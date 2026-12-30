import crypto from 'node:crypto';
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { Pool } from 'pg';

export type ActorRole = 'DISPATCHER' | 'DRIVER' | 'SYSTEM';
export type AuthScope =
  | 'documents:write'
  | 'dashboard:read'
  | 'agents:execute'
  | 'gate-events:write';

export const AUTH_SCOPES: readonly AuthScope[] = [
  'documents:write',
  'dashboard:read',
  'agents:execute',
  'gate-events:write',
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
  DISPATCHER: ['documents:write', 'dashboard:read', 'agents:execute'],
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

/**
 * Shared webhook authentication retained for the current provider adapters.
 * Provider signature verification and provider-to-fleet identity mapping are
 * separate security work; this middleware does not establish fleet identity.
 */
export function createWebhookAuthMiddleware() {
  const secret = process.env.DOCKGUARD_WEBHOOK_SECRET?.trim() ?? '';
  const requireAuth =
    process.env.DOCKGUARD_REQUIRE_WEBHOOK_AUTH === 'true' ||
    process.env.NODE_ENV === 'production';

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!secret) {
      if (requireAuth) {
        res.status(503).json({ error: 'Webhook authentication is not configured.' });
        return;
      }
      next();
      return;
    }

    const authHeader = String(req.headers.authorization ?? '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const token = authHeader.slice(7).trim();
      if (safeEqual(token, secret)) {
        next();
        return;
      }
    }

    const signatureHeader = String(
      req.headers['x-dockguard-signature'] ?? req.headers['x-signature'] ?? ''
    ).trim();

    if (signatureHeader) {
      const payload = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body ?? {});
      const expected = 'sha256=' +
        crypto.createHmac('sha256', secret).update(payload).digest('hex');
      if (safeEqual(signatureHeader, expected)) {
        next();
        return;
      }
    }

    const bodyToken = String(
      (req.body as Record<string, unknown>)?.webhookToken ??
      (req.body as Record<string, unknown>)?.apiKey ??
      ''
    ).trim();
    if (bodyToken && safeEqual(bodyToken, secret)) {
      next();
      return;
    }

    res.status(401).json({ error: 'Unauthorized webhook request.' });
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
