import { Pool, PoolClient } from 'pg';

export type GateEventType =
  | 'GATE_ARRIVAL'
  | 'CONTAINER_PULLED'
  | 'EMPTY_RETURNED'
  | 'GATE_CLOSED_OR_REJECTED';

export type GateEventSource = 'USSD_*384*77#' | 'QR_PASS';

export interface RecordGateEventInput {
  fleetId: string;
  idempotencyKey: string;
  containerId: string;
  eventType: GateEventType;
  source: GateEventSource;
  driverPhone?: string;
  gpsLat?: number;
  gpsLng?: number;
  photoUrl?: string;
  notes?: string;
  recordedAt: string;
}

export interface GateEventResult {
  deduplicated: boolean;
  eventId: string;
  containerId: string;
  containerNumber: string;
  newStatus: string;
}

const NEXT_STATUS_BY_EVENT: Record<GateEventType, string> = {
  GATE_ARRIVAL: 'AT_GATE',
  CONTAINER_PULLED: 'PULLED',
  EMPTY_RETURNED: 'RETURNED',
  GATE_CLOSED_OR_REJECTED: 'GATE_REJECTED',
};

export class GateEventService {
  constructor(private readonly pool: Pool) {}

  async recordEvent(input: RecordGateEventInput): Promise<GateEventResult> {
    if (!input.fleetId?.trim() || !input.containerId?.trim() || !input.idempotencyKey?.trim()) {
      throw new Error('Fleet ID, container ID and idempotency key are required.');
    }

    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      // Serialize updates within the fleet/container boundary.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${input.fleetId}:${input.containerId}`,
      ]);

      const containerRes = await client.query<{
        id: string;
        fleet_id: string;
        container_number: string;
        status: string;
      }>(
        `SELECT id, fleet_id, container_number, status
         FROM containers
         WHERE id = $1 AND fleet_id = $2
         FOR UPDATE`,
        [input.containerId, input.fleetId]
      );

      if (containerRes.rowCount !== 1) {
        throw new Error('Container not found for authenticated fleet.');
      }

      const container = containerRes.rows[0];

      const insertRes = await client.query<{
        id: string;
        event_type: GateEventType;
      }>(
        `INSERT INTO gate_events (
           fleet_id,
           idempotency_key,
           container_id,
           event_type,
           source,
           driver_phone,
           gps_lat,
           gps_lng,
           photo_url,
           notes,
           recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id, event_type`,
        [
          input.fleetId,
          input.idempotencyKey,
          input.containerId,
          input.eventType,
          input.source,
          input.driverPhone ?? null,
          input.gpsLat ?? null,
          input.gpsLng ?? null,
          input.photoUrl ?? null,
          input.notes ?? null,
          input.recordedAt,
        ]
      );

      if (insertRes.rowCount === 0) {
        const existingRes = await client.query<{
          id: string;
          fleet_id: string;
          container_id: string;
          event_type: GateEventType;
          source: GateEventSource;
        }>(
          `SELECT id, fleet_id, container_id, event_type, source
           FROM gate_events
           WHERE idempotency_key = $1
           FOR UPDATE`,
          [input.idempotencyKey]
        );

        const existing = existingRes.rows[0];
        if (
          existingRes.rowCount !== 1 ||
          existing.fleet_id !== input.fleetId ||
          existing.container_id !== input.containerId ||
          existing.event_type !== input.eventType ||
          existing.source !== input.source
        ) {
          throw new Error('Idempotency key is already bound to a different fleet event.');
        }

        await client.query('COMMIT');
        return {
          deduplicated: true,
          eventId: existing.id,
          containerId: container.id,
          containerNumber: container.container_number,
          newStatus: container.status,
        };
      }

      const nextStatus = NEXT_STATUS_BY_EVENT[input.eventType];
      const updateRes = await client.query(
        `UPDATE containers
         SET status = $1,
             last_event_at = GREATEST(COALESCE(last_event_at, $2::timestamptz), $2::timestamptz),
             updated_at = NOW()
         WHERE id = $3 AND fleet_id = $4`,
        [nextStatus, input.recordedAt, input.containerId, input.fleetId]
      );
      if ((updateRes.rowCount ?? 0) !== 1) {
        throw new Error('Container ownership changed while recording gate event.');
      }

      await this.enqueuePostEventSideEffects(client, {
        containerId: container.id,
        eventId: insertRes.rows[0].id,
        eventType: input.eventType,
      });

      await client.query('COMMIT');

      return {
        deduplicated: false,
        eventId: insertRes.rows[0].id,
        containerId: container.id,
        containerNumber: container.container_number,
        newStatus: nextStatus,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async enqueuePostEventSideEffects(
    _client: PoolClient,
    payload: { containerId: string; eventId: string; eventType: GateEventType }
  ): Promise<void> {
    if (payload.eventType === 'GATE_CLOSED_OR_REJECTED') {
      console.info('[DockGuard] Queuing reroute/dispute check:', payload);
    }
  }
}
