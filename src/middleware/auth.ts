import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';

export type ActorRole = 'DISPATCHER' | 'DRIVER' | 'SYSTEM';

export interface AuthenticatedAgentRequest extends Request {
  agentAuth?: {
    fleetId: string;
    actorId: string;
    actorRole: ActorRole;
    apiKeyId?: string;
  };
}

/**
 * Timing-safe string compare for secrets.
 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Webhook authentication for USSD, inbound-email, and QR gate endpoints.
 *
 * Accepts either:
 *   - Authorization: Bearer <DOCKGUARD_WEBHOOK_SECRET>
 *   - X-DockGuard-Signature: sha256=<hmac_hex> over raw body (or JSON.stringify of body)
 *
 * When DOCKGUARD_WEBHOOK_SECRET is unset, requests are allowed (local/dev/CI).
 * Set DOCKGUARD_REQUIRE_WEBHOOK_AUTH=true to force rejection when secret is missing.
 */
export function createWebhookAuthMiddleware() {
  const secret = process.env.DOCKGUARD_WEBHOOK_SECRET?.trim() ?? '';
  const requireAuth =
    process.env.DOCKGUARD_REQUIRE_WEBHOOK_AUTH === 'true' ||
    process.env.NODE_ENV === 'production';

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!secret) {
      if (requireAuth) {
        res.status(503).json({
          error: 'Webhook authentication is required but DOCKGUARD_WEBHOOK_SECRET is not configured.',
        });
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
      const payload =
        typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? {});
      const expected =
        'sha256=' +
        crypto.createHmac('sha256', secret).update(payload).digest('hex');
      if (safeEqual(signatureHeader, expected)) {
        next();
        return;
      }
    }

    // USSD providers sometimes send a shared token in the body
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

/**
 * Hash an API key for storage / lookup (sha256 hex).
 */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * Agent tool authentication.
 *
 * Resolution order:
 *  1. Authorization: Bearer dg_...  → lookup api_keys.key_hash (fleet-scoped)
 *  2. X-Api-Key: dg_...             → same
 *  3. Bootstrap env key DOCKGUARD_BOOTSTRAP_API_KEY + DOCKGUARD_BOOTSTRAP_FLEET_ID
 *  4. Dev-only: body.fleetId when secrets unset and not production
 *
 * On success attaches req.agentAuth = { fleetId, actorId, actorRole, apiKeyId? }
 */
export function createAgentAuthMiddleware(pool: Pool) {
  const bootstrapKey = process.env.DOCKGUARD_BOOTSTRAP_API_KEY?.trim() ?? '';
  const bootstrapFleetId = process.env.DOCKGUARD_BOOTSTRAP_FLEET_ID?.trim() ?? '';
  const requireAuth =
    process.env.DOCKGUARD_REQUIRE_AGENT_AUTH === 'true' ||
    process.env.NODE_ENV === 'production';

  return async (
    req: AuthenticatedAgentRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const authHeader = String(req.headers.authorization ?? '');
      let rawKey = '';
      if (authHeader.toLowerCase().startsWith('bearer ')) {
        rawKey = authHeader.slice(7).trim();
      } else {
        rawKey = String(req.headers['x-api-key'] ?? '').trim();
      }

      // 1) Bootstrap env key (ops / emergency)
      if (rawKey && bootstrapKey && bootstrapFleetId && safeEqual(rawKey, bootstrapKey)) {
        req.agentAuth = {
          fleetId: bootstrapFleetId,
          actorId: String(req.body?.actorId ?? 'bootstrap').trim() || 'bootstrap',
          actorRole: normalizeRole(req.body?.actorRole),
        };
        next();
        return;
      }

      // 2) DB-backed API key
      if (rawKey) {
        const keyHash = hashApiKey(rawKey);
        const keyRes = await pool.query<{
          id: string;
          fleet_id: string;
          actor_role: string;
          label: string | null;
        }>(
          `SELECT id, fleet_id, actor_role, label
           FROM api_keys
           WHERE key_hash = $1 AND is_active = TRUE
           LIMIT 1`,
          [keyHash]
        );

        if ((keyRes.rowCount ?? 0) > 0) {
          const row = keyRes.rows[0];
          // fire-and-forget last_used_at
          void pool.query(
            `UPDATE api_keys SET last_used_at = NOW() WHERE id = $1`,
            [row.id]
          );

          req.agentAuth = {
            fleetId: row.fleet_id,
            actorId:
              String(req.body?.actorId ?? row.label ?? row.id).trim() || row.id,
            actorRole: normalizeRole(row.actor_role),
            apiKeyId: row.id,
          };
          next();
          return;
        }

        res.status(401).json({ error: 'Invalid API key.' });
        return;
      }

      // 3) Dev / CI fallback: trust body.fleetId only when auth not required
      if (!requireAuth) {
        const fleetId = String(req.body?.fleetId ?? '').trim();
        if (!fleetId) {
          res.status(400).json({
            error: 'fleetId is required when no API key is presented.',
          });
          return;
        }
        req.agentAuth = {
          fleetId,
          actorId: String(req.body?.actorId ?? 'system').trim() || 'system',
          actorRole: normalizeRole(req.body?.actorRole),
        };
        next();
        return;
      }

      res.status(401).json({
        error: 'Missing API key. Provide Authorization: Bearer <key> or X-Api-Key.',
      });
    } catch (err) {
      console.error('[Agent Auth Error]', err);
      res.status(500).json({ error: 'Authentication failed.' });
    }
  };
}

function normalizeRole(value: unknown): ActorRole {
  const role = String(value ?? 'DISPATCHER').toUpperCase();
  if (role === 'DRIVER' || role === 'SYSTEM' || role === 'DISPATCHER') {
    return role;
  }
  return 'DISPATCHER';
}

/**
 * Optional helper to mint a new fleet API key (returns raw key once).
 */
export async function createFleetApiKey(
  pool: Pool,
  params: {
    fleetId: string;
    label?: string;
    actorRole?: ActorRole;
  }
): Promise<{ apiKeyId: string; rawKey: string }> {
  const rawKey = `dg_${crypto.randomBytes(24).toString('base64url')}`;
  const keyHash = hashApiKey(rawKey);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO api_keys (fleet_id, key_hash, label, actor_role)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      params.fleetId,
      keyHash,
      params.label ?? null,
      params.actorRole ?? 'DISPATCHER',
    ]
  );
  return { apiKeyId: res.rows[0].id, rawKey };
}
