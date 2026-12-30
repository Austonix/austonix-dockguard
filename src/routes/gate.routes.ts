import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { GateEventService, GateEventType } from '../services/gateEvent.service';
import { createWebhookAuthMiddleware } from '../middleware/auth';

export function createGateRouter(pool: Pool): Router {
  const router = Router();
  const gateService = new GateEventService(pool);
  const webhookAuth = createWebhookAuthMiddleware();

  const USSD_MENU_MAP: Record<string, { eventType: GateEventType; label: string }> = {
    '1': { eventType: 'GATE_ARRIVAL', label: 'Gate Arrival' },
    '2': { eventType: 'CONTAINER_PULLED', label: 'Container Pulled' },
    '3': { eventType: 'EMPTY_RETURNED', label: 'Empty Returned' },
    '4': { eventType: 'GATE_CLOSED_OR_REJECTED', label: 'Gate Closed / Empty Rejected' },
  };

  router.post('/webhooks/ussd', webhookAuth, async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.body.sessionId ?? '').trim();
      const phoneNumber = String(req.body.phoneNumber ?? '').trim();
      const rawText = String(req.body.text ?? '').trim();

      if (!sessionId || !phoneNumber) {
        res.status(400).type('text/plain').send('END Missing session or phone number.');
        return;
      }

      const activeRes = await pool.query<{
        id: string;
        fleet_id: string;
        container_number: string;
        terminal: string;
      }>(
        `SELECT id, fleet_id, container_number, terminal
         FROM containers
         WHERE assigned_driver_phone = $1
           AND status <> 'RETURNED'
         ORDER BY updated_at DESC
         LIMIT 2`,
        [phoneNumber]
      );

      if (activeRes.rowCount === 0) {
        res
          .status(200)
          .type('text/plain')
          .send('END No active DockGuard container found for this number.');
        return;
      }
      if (activeRes.rowCount !== 1) {
        res
          .status(409)
          .type('text/plain')
          .send('END Multiple active fleet assignments found. Contact your fleet dispatcher.');
        return;
      }

      const container = activeRes.rows[0];
      const choice = rawText.split('*').pop()?.trim() ?? '';

      if (!choice) {
        res
          .status(200)
          .type('text/plain')
          .send(
            `CON DockGuard (${container.container_number} @ ${container.terminal}):\n` +
              `1. Gate Arrival\n` +
              `2. Container Pulled\n` +
              `3. Empty Returned\n` +
              `4. Gate Closed / Empty Rejected`
          );
        return;
      }

      const selected = USSD_MENU_MAP[choice];
      if (!selected) {
        res
          .status(200)
          .type('text/plain')
          .send('END Invalid option. Dial *384*77# to try again.');
        return;
      }

      const idempotencyKey = `ussd:${container.fleet_id}:${sessionId}:${choice}`;
      const recordedAt = new Date().toISOString();

      const result = await gateService.recordEvent({
        fleetId: container.fleet_id,
        idempotencyKey,
        containerId: container.id,
        eventType: selected.eventType,
        source: 'USSD_*384*77#',
        driverPhone: phoneNumber,
        recordedAt,
      });

      const prefix = result.deduplicated ? 'Already logged' : 'Logged';
      res
        .status(200)
        .type('text/plain')
        .send(
          `END ${prefix}: ${selected.label} for ${container.container_number}. Status: ${result.newStatus}.`
        );
    } catch (err) {
      console.error('[USSD Webhook Error]', err);
      res
        .status(500)
        .type('text/plain')
        .send('END Temporary error logging gate event. Please retry.');
    }
  });

  router.post('/api/gate-events/qr', webhookAuth, async (req: Request, res: Response) => {
    try {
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
         WHERE qr_token = $1`,
        [token]
      );

      if (passRes.rowCount === 0) {
        res.status(404).json({ error: 'Invalid or expired QR gate pass token.' });
        return;
      }

      const container = passRes.rows[0];
      const idempotencyKey =
        typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
          ? req.body.idempotencyKey.trim()
          : `qr:${token}:${eventType}:${recordedAt}`;

      const result = await gateService.recordEvent({
        fleetId: container.fleet_id,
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
      console.error('[QR Gate Event Error]', err);
      res.status(500).json({ error: 'Failed to record QR gate event.' });
    }
  });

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
