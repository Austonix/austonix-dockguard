import crypto from 'node:crypto';
import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import {
  AuthenticatedAgentRequest,
  WebhookAuthenticatedRequest,
  createAgentAuthMiddleware,
  createWebhookAuthMiddleware,
  requirePermission,
} from '../middleware/auth';
import { GateEventService, GateEventType } from '../services/gateEvent.service';

export function createGateRouter(pool: Pool): Router {
  const router = Router();
  const gateService = new GateEventService(pool);
  const ussdWebhookAuth = createWebhookAuthMiddleware(pool, 'USSD');
  const qrWebhookAuth = createWebhookAuthMiddleware(pool, 'QR');
  const agentAuth = createAgentAuthMiddleware(pool);

  const USSD_MENU_MAP: Record<string, { eventType: GateEventType; label: string }> = {
    '1': { eventType: 'GATE_ARRIVAL', label: 'Gate Arrival' },
    '2': { eventType: 'CONTAINER_PULLED', label: 'Container Pulled' },
    '3': { eventType: 'EMPTY_RETURNED', label: 'Empty Returned' },
    '4': { eventType: 'GATE_CLOSED_OR_REJECTED', label: 'Gate Closed / Empty Rejected' },
  };

  router.post('/webhooks/ussd', ussdWebhookAuth, async (req: WebhookAuthenticatedRequest, res: Response) => {
    try {
      const fleetId = req.webhookAuth?.fleetId;
      if (!fleetId || req.webhookAuth?.purpose !== 'USSD') {
        res.status(401).type('text/plain').send('END Authenticated fleet context required.');
        return;
      }

      const sessionId = String(req.body.sessionId ?? '').trim();
      const phoneNumber = String(req.body.phoneNumber ?? '').trim();
      const rawText = String(req.body.text ?? '').trim();

      if (!sessionId || !phoneNumber) {
        res.status(400).type('text/plain').send('END Missing session or phone number.');
        return;
      }

      // Tenant is selected by the server-issued webhook credential. A matching
      // phone number in another fleet is not visible to this assignment lookup.
      const activeRes = await pool.query<{
        id: string;
        fleet_id: string;
        container_number: string;
        terminal: string;
      }>(
        `SELECT id, fleet_id, container_number, terminal
         FROM containers
         WHERE fleet_id = $1
           AND assigned_driver_phone = $2
           AND status <> 'RETURNED'
         ORDER BY updated_at DESC
         LIMIT 2`,
        [fleetId, phoneNumber]
      );

      if (activeRes.rowCount === 0) {
        res.status(200).type('text/plain')
          .send('END No active DockGuard container found for this fleet and number.');
        return;
      }
      if (activeRes.rowCount !== 1) {
        res.status(409).type('text/plain')
          .send('END Multiple active assignments found. Contact your fleet dispatcher.');
        return;
      }

      const container = activeRes.rows[0];
      const choice = rawText.split('*').pop()?.trim() ?? '';

      if (!choice) {
        res.status(200).type('text/plain').send(
          `CON DockGuard (${container.container_number} @ ${container.terminal}):\n` +
          '1. Gate Arrival\n' +
          '2. Container Pulled\n' +
          '3. Empty Returned\n' +
          '4. Gate Closed / Empty Rejected'
        );
        return;
      }

      const selected = USSD_MENU_MAP[choice];
      if (!selected) {
        res.status(200).type('text/plain')
          .send('END Invalid option. Dial *384*77# to try again.');
        return;
      }

      const idempotencyKey = `ussd:${fleetId}:${sessionId}:${choice}`;
      const result = await gateService.recordEvent({
        fleetId,
        idempotencyKey,
        containerId: container.id,
        eventType: selected.eventType,
        source: 'USSD_*384*77#',
        driverPhone: phoneNumber,
        recordedAt: new Date().toISOString(),
      });

      const prefix = result.deduplicated ? 'Already logged' : 'Logged';
      res.status(200).type('text/plain').send(
        `END ${prefix}: ${selected.label} for ${container.container_number}. Status: ${result.newStatus}.`
      );
    } catch (err) {
      console.error('[USSD Webhook Error]', err instanceof Error ? err.message : 'USSD request failed');
      res.status(500).type('text/plain')
        .send('END Temporary error logging gate event. Please retry.');
    }
  });

  router.post('/api/gate-events/qr', qrWebhookAuth, async (req: WebhookAuthenticatedRequest, res: Response) => {
    try {
      const fleetId = req.webhookAuth?.fleetId;
      if (!fleetId || req.webhookAuth?.purpose !== 'QR') {
        res.status(401).json({ error: 'Authenticated fleet context required.' });
        return;
      }

      const token = String(req.body.token ?? '').trim();
      const eventType = req.body.eventType as GateEventType;
      const recordedAt = req.body.recordedAt
        ? new Date(String(req.body.recordedAt)).toISOString()
        : new Date().toISOString();

      if (!token || !isValidGateEvent(eventType)) {
        res.status(400).json({ error: 'Valid pass token and eventType are required.' });
        return;
      }

      const passRes = await pool.query<{
        id: string;
        fleet_id: string;
        assigned_driver_phone: string;
      }>(
        `SELECT id, fleet_id, assigned_driver_phone
         FROM containers
         WHERE qr_token = $1
           AND fleet_id = $2
           AND qr_token_revoked_at IS NULL
           AND qr_token_expires_at > NOW()`,
        [token, fleetId]
      );

      if (passRes.rowCount !== 1) {
        res.status(404).json({ error: 'Invalid, expired or revoked QR gate pass.' });
        return;
      }

      const container = passRes.rows[0];
      const passUse = await pool.query(
        `UPDATE containers
         SET qr_token_last_used_at = NOW()
         WHERE id = $1
           AND fleet_id = $2
           AND qr_token = $3
           AND qr_token_revoked_at IS NULL
           AND qr_token_expires_at > NOW()
         RETURNING id`,
        [container.id, fleetId, token]
      );
      if ((passUse.rowCount ?? 0) !== 1) {
        res.status(404).json({ error: 'Invalid, expired or revoked QR gate pass.' });
        return;
      }

      const idempotencyKey =
        typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
          ? req.body.idempotencyKey.trim()
          : `qr:${fleetId}:${container.id}:${eventType}:${recordedAt}`;

      const result = await gateService.recordEvent({
        fleetId,
        idempotencyKey,
        containerId: container.id,
        eventType,
        source: 'QR_PASS',
        driverPhone: container.assigned_driver_phone,
        gpsLat: typeof req.body.gpsLat === 'number' ? req.body.gpsLat : undefined,
        gpsLng: typeof req.body.gpsLng === 'number' ? req.body.gpsLng : undefined,
        photoUrl: typeof req.body.photoUrl === 'string' ? req.body.photoUrl : undefined,
        notes: typeof req.body.notes === 'string' ? req.body.notes : undefined,
        recordedAt,
      });

      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      console.error('[QR Gate Event Error]', err instanceof Error ? err.message : 'QR request failed');
      res.status(500).json({ error: 'Failed to record QR gate event.' });
    }
  });

  router.post(
    '/api/fleets/:fleetId/containers/:containerId/qr-pass/rotate',
    agentAuth,
    requirePermission('gate-passes:manage'),
    async (req: AuthenticatedAgentRequest, res: Response) => {
      try {
        const fleetId = req.agentAuth?.fleetId;
        if (!fleetId || req.params.fleetId !== fleetId) {
          res.status(404).json({ error: 'Container not found.' });
          return;
        }

        const newToken = `qr_${crypto.randomBytes(24).toString('base64url')}`;
        const updated = await pool.query<{ qr_token_expires_at: string }>(
          `UPDATE containers
           SET qr_token = $1,
               qr_token_expires_at = NOW() + INTERVAL '7 days',
               qr_token_revoked_at = NULL,
               qr_token_last_used_at = NULL,
               updated_at = NOW()
           WHERE id = $2 AND fleet_id = $3
           RETURNING qr_token_expires_at`,
          [newToken, req.params.containerId, fleetId]
        );
        if ((updated.rowCount ?? 0) !== 1) {
          res.status(404).json({ error: 'Container not found.' });
          return;
        }
        res.status(200).json({
          ok: true,
          qrToken: newToken,
          expiresAt: updated.rows[0].qr_token_expires_at,
        });
      } catch (err) {
        console.error('[QR Pass Rotate Error]', err instanceof Error ? err.message : 'Rotate failed');
        res.status(500).json({ error: 'Failed to rotate QR pass.' });
      }
    }
  );

  router.post(
    '/api/fleets/:fleetId/containers/:containerId/qr-pass/revoke',
    agentAuth,
    requirePermission('gate-passes:manage'),
    async (req: AuthenticatedAgentRequest, res: Response) => {
      try {
        const fleetId = req.agentAuth?.fleetId;
        if (!fleetId || req.params.fleetId !== fleetId) {
          res.status(404).json({ error: 'Container not found.' });
          return;
        }
        const revoked = await pool.query(
          `UPDATE containers
           SET qr_token_revoked_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND fleet_id = $2 AND qr_token_revoked_at IS NULL
           RETURNING id`,
          [req.params.containerId, fleetId]
        );
        if ((revoked.rowCount ?? 0) !== 1) {
          res.status(404).json({ error: 'Active QR pass not found.' });
          return;
        }
        res.status(200).json({ ok: true, revoked: true });
      } catch (err) {
        console.error('[QR Pass Revoke Error]', err instanceof Error ? err.message : 'Revoke failed');
        res.status(500).json({ error: 'Failed to revoke QR pass.' });
      }
    }
  );

  return router;
}

function isValidGateEvent(val: unknown): val is GateEventType {
  return (
    val === 'GATE_ARRIVAL' ||
    val === 'CONTAINER_PULLED' ||
    val === 'EMPTY_RETURNED' ||
    val === 'GATE_CLOSED_OR_REJECTED'
  );
}
