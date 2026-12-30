import { Pool } from 'pg';
import { Queue } from 'bullmq';
import {
  GateEventService,
  GateEventType,
} from '../services/gateEvent.service';
import { DockGuardDashboardService } from '../services/dashboard.service';
import { AlertJobData } from '../workers/alerts.worker';
import { GenerateDisputePacketJob } from '../workers/disputePacket.worker';

export type DockGuardAgentId =
  | 'demurrage-dispute-concierge'
  | 'terminal-appointment-assistant'
  | 'load-status-navigator';

export interface AgentExecutionContext {
  fleetId: string;
  actorId: string; // dispatcher user id or driver phone
  actorRole: 'DISPATCHER' | 'DRIVER' | 'SYSTEM';
}

export interface AgentToolDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  name: string;
  description: string;
  parametersSchema: Record<string, unknown>;
  execute: (ctx: AgentExecutionContext, input: TInput) => Promise<TOutput>;
}

export interface DockGuardAgentSpec {
  id: DockGuardAgentId;
  name: string;
  systemPrompt: string;
  tools: Record<string, AgentToolDefinition<any, any>>;
}

export interface RegistryDependencies {
  pool: Pool;
  alertsQueue: Queue<AlertJobData>;
  disputeQueue: Queue<GenerateDisputePacketJob>;
}

export function createDockGuardAgentRegistry(
  deps: RegistryDependencies
): Record<DockGuardAgentId, DockGuardAgentSpec> {
  const gateService = new GateEventService(deps.pool);
  const dashboardService = new DockGuardDashboardService(deps.pool);

  const disputeConciergeTools: Record<string, AgentToolDefinition<any, any>> = {
    audit_container_dispute_readiness: {
      name: 'audit_container_dispute_readiness',
      description:
        'Checks a container and its carrier invoice for FMC OSRA-2022 (46 CFR § 545.5 & Part 541) dispute eligibility, attached documents, and USSD/QR gate rejection proof.',
      parametersSchema: {
        type: 'object',
        properties: {
          containerNumber: { type: 'string' },
        },
        required: ['containerNumber'],
      },
      async execute(ctx, input: { containerNumber: string }) {
        const normalized = input.containerNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase();

        const containerRes = await deps.pool.query<{
          id: string;
          container_number: string;
          terminal: string;
          carrier: string;
          status: string;
          bol_number: string | null;
          do_number: string | null;
          lfd_at: string | null;
        }>(
          `SELECT id, container_number, terminal, carrier, status, bol_number, do_number, lfd_at
           FROM containers
           WHERE fleet_id = $1 AND container_number = $2
           LIMIT 1`,
          [ctx.fleetId, normalized]
        );

        if (containerRes.rowCount === 0) {
          return { found: false, message: `Container ${normalized} not found in fleet.` };
        }

        const container = containerRes.rows[0];

        const [invoicesRes, eventsRes, docsRes, packetRes] = await Promise.all([
          deps.pool.query<{
            id: string;
            invoice_number: string;
            charge_type: string;
            billed_amount_usd: string;
            invoice_issued_at: string;
            last_charge_incurred_at: string;
            invoice_metadata: Record<string, unknown>;
          }>(
            `SELECT id, invoice_number, charge_type, billed_amount_usd,
                    invoice_issued_at, last_charge_incurred_at, invoice_metadata
             FROM carrier_invoices
             WHERE fleet_id = $1 AND container_id = $2
             ORDER BY created_at DESC`,
            [ctx.fleetId, container.id]
          ),
          deps.pool.query<{
            id: string;
            event_type: string;
            source: string;
            gps_lat: number | null;
            gps_lng: number | null;
            photo_url: string | null;
            recorded_at: string;
          }>(
            `SELECT id, event_type, source, gps_lat, gps_lng, photo_url, recorded_at
             FROM gate_events
             WHERE container_id = $1
             ORDER BY recorded_at ASC`,
            [container.id]
          ),
          deps.pool.query<{
            id: string;
            doc_type: string;
            extraction_status: string;
            subject: string | null;
          }>(
            `SELECT id, doc_type, extraction_status, subject
             FROM inbound_documents
             WHERE fleet_id = $1
               AND UPPER(COALESCE(extracted_payload->>'containerNumber', '')) = $2`,
            [ctx.fleetId, normalized]
          ),
          deps.pool.query<{
            id: string;
            status: string;
            disputed_amount_usd: string;
            packet_pdf_url: string | null;
            grounds: unknown[];
          }>(
            `SELECT id, status, disputed_amount_usd, packet_pdf_url, grounds
             FROM dispute_packets
             WHERE fleet_id = $1 AND container_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [ctx.fleetId, container.id]
          ),
        ]);

        const rejectionEvents = eventsRes.rows.filter(
          (e) => e.event_type === 'GATE_CLOSED_OR_REJECTED'
        );
        const missingItems: string[] = [];

        if (!container.bol_number && !container.do_number) {
          missingItems.push('Bill of Lading (BOL) or Delivery Order (DO) reference');
        }
        if (invoicesRes.rowCount === 0) {
          missingItems.push('Carrier demurrage or per-diem invoice PDF');
        }
        if (rejectionEvents.length === 0) {
          missingItems.push('Gate closure or empty-return rejection proof (*384*77# or QR pass)');
        }

        return {
          found: true,
          container: {
            id: container.id,
            containerNumber: container.container_number,
            terminal: container.terminal,
            carrier: container.carrier,
            status: container.status,
            bolNumber: container.bol_number,
            doNumber: container.do_number,
            lfdAt: container.lfd_at,
          },
          invoices: invoicesRes.rows,
          gateEventsCount: eventsRes.rowCount ?? 0,
          gateRejectionsCount: rejectionEvents.length,
          hasPhotoProof: rejectionEvents.some((e) => Boolean(e.photo_url)),
          hasGpsProof: rejectionEvents.some((e) => e.gps_lat != null && e.gps_lng != null),
          supportingDocuments: docsRes.rows,
          latestPacket: packetRes.rows[0] ?? null,
          missingItems,
          readyToGenerate: (invoicesRes.rowCount ?? 0) > 0,
        };
      },
    },

    queue_osra_dispute_packet: {
      name: 'queue_osra_dispute_packet',
      description:
        'Queues automated FMC OSRA-2022 dispute packet PDF generation for a carrier invoice belonging to the fleet.',
      parametersSchema: {
        type: 'object',
        properties: {
          invoiceId: { type: 'string' },
        },
        required: ['invoiceId'],
      },
      async execute(ctx, input: { invoiceId: string }) {
        const invRes = await deps.pool.query<{ id: string; invoice_number: string }>(
          `SELECT id, invoice_number
           FROM carrier_invoices
           WHERE id = $1 AND fleet_id = $2`,
          [input.invoiceId, ctx.fleetId]
        );

        if (invRes.rowCount === 0) {
          throw new Error(`Invoice ${input.invoiceId} not found for this fleet.`);
        }

        await deps.disputeQueue.add(
          'generate-osra-packet',
          { invoiceId: input.invoiceId },
          { jobId: `invoice-${input.invoiceId}` }
        );

        return {
          queued: true,
          invoiceId: input.invoiceId,
          invoiceNumber: invRes.rows[0].invoice_number,
        };
      },
    },

    get_pilot_recovery_progress: {
      name: 'get_pilot_recovery_progress',
      description:
        'Returns current disputed/recovered dollar totals against the $7,500 60-day paid pilot ROI guarantee.',
      parametersSchema: {
        type: 'object',
        properties: {},
      },
      async execute(ctx) {
        const dashboard = await dashboardService.getFleetDashboard(ctx.fleetId);
        return dashboard.summary;
      },
    },
  };

  const terminalAppointmentTools: Record<string, AgentToolDefinition<any, any>> = {
    list_lfd_and_appointment_priorities: {
      name: 'list_lfd_and_appointment_priorities',
      description:
        'Lists active containers ranked by LFD urgency, customs holds, and gate-rejection flags so dispatchers can schedule terminal pickup or empty-return appointments.',
      parametersSchema: {
        type: 'object',
        properties: {
          terminal: { type: 'string' },
          carrier: { type: 'string' },
        },
      },
      async execute(ctx, input: { terminal?: string; carrier?: string }) {
        const dashboard = await dashboardService.getFleetDashboard(ctx.fleetId, {
          terminal: input.terminal,
          carrier: input.carrier,
        });

        return {
          summary: dashboard.summary,
          priorities: dashboard.riskRadar,
        };
      },
    },

    update_container_appointment_or_reroute: {
      name: 'update_container_appointment_or_reroute',
      description:
        'Updates terminal, empty-return flag, or reroute yard instructions for a fleet container.',
      parametersSchema: {
        type: 'object',
        properties: {
          containerNumber: { type: 'string' },
          terminal: { type: 'string' },
          isEmptyReturn: { type: 'boolean' },
          rerouteTerminal: { type: 'string' },
          rerouteInstructions: { type: 'string' },
        },
        required: ['containerNumber'],
      },
      async execute(
        ctx,
        input: {
          containerNumber: string;
          terminal?: string;
          isEmptyReturn?: boolean;
          rerouteTerminal?: string;
          rerouteInstructions?: string;
        }
      ) {
        const normalized = input.containerNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase();

        const res = await deps.pool.query<{
          id: string;
          container_number: string;
          terminal: string;
          is_empty_return: boolean;
          reroute_terminal: string | null;
          reroute_instructions: string | null;
        }>(
          `UPDATE containers
           SET terminal = COALESCE($3, terminal),
               is_empty_return = COALESCE($4, is_empty_return),
               reroute_terminal = COALESCE($5, reroute_terminal),
               reroute_instructions = COALESCE($6, reroute_instructions),
               updated_at = NOW()
           WHERE fleet_id = $1 AND container_number = $2
           RETURNING id, container_number, terminal, is_empty_return, reroute_terminal, reroute_instructions`,
          [
            ctx.fleetId,
            normalized,
            input.terminal ?? null,
            input.isEmptyReturn ?? null,
            input.rerouteTerminal ?? null,
            input.rerouteInstructions ?? null,
          ]
        );

        if (res.rowCount === 0) {
          throw new Error(`Container ${normalized} not found in fleet.`);
        }

        return { updated: true, container: res.rows[0] };
      },
    },

    broadcast_empty_return_reroute: {
      name: 'broadcast_empty_return_reroute',
      description:
        'Records a terminal/carrier empty-return closure and dispatches immediate SMS reroute alerts to affected active drivers.',
      parametersSchema: {
        type: 'object',
        properties: {
          terminal: { type: 'string' },
          carrier: { type: 'string' },
          rerouteTerminal: { type: 'string' },
          rerouteInstructions: { type: 'string' },
        },
        required: ['terminal', 'carrier', 'rerouteTerminal', 'rerouteInstructions'],
      },
      async execute(
        _ctx,
        input: {
          terminal: string;
          carrier: string;
          rerouteTerminal: string;
          rerouteInstructions: string;
        }
      ) {
        const closureEpoch = new Date().toISOString();

        await deps.pool.query(
          `INSERT INTO terminal_return_closures (
             terminal, carrier, is_closed, reroute_terminal, reroute_instructions, updated_at
           )
           VALUES ($1, $2, TRUE, $3, $4, NOW())
           ON CONFLICT (terminal, carrier) DO UPDATE SET
             is_closed = TRUE,
             reroute_terminal = EXCLUDED.reroute_terminal,
             reroute_instructions = EXCLUDED.reroute_instructions,
             updated_at = NOW()`,
          [
            input.terminal,
            input.carrier,
            input.rerouteTerminal,
            input.rerouteInstructions,
          ]
        );

        await deps.alertsQueue.add('empty-return-reroute', {
          kind: 'EMPTY_RETURN_REROUTE',
          terminal: input.terminal,
          carrier: input.carrier,
          rerouteTerminal: input.rerouteTerminal,
          rerouteInstructions: input.rerouteInstructions,
          closureEpoch,
        });

        return {
          queued: true,
          terminal: input.terminal,
          carrier: input.carrier,
          rerouteTerminal: input.rerouteTerminal,
          closureEpoch,
        };
      },
    },
  };

  const loadStatusNavigatorTools: Record<string, AgentToolDefinition<any, any>> = {
    get_load_status_and_gate_history: {
      name: 'get_load_status_and_gate_history',
      description:
        'Fetches live container status, LFD countdown, reroute instructions, and chronological USSD/QR gate events by container number or driver phone.',
      parametersSchema: {
        type: 'object',
        properties: {
          containerNumber: { type: 'string' },
          driverPhone: { type: 'string' },
        },
      },
      async execute(
        ctx,
        input: { containerNumber?: string; driverPhone?: string }
      ) {
        if (!input.containerNumber && !input.driverPhone) {
          throw new Error('Provide either containerNumber or driverPhone.');
        }

        const params: unknown[] = [ctx.fleetId];
        let filterSql = '';

        if (input.containerNumber) {
          params.push(input.containerNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase());
          filterSql = `c.container_number = $2`;
        } else {
          params.push(input.driverPhone!.trim());
          filterSql = `c.assigned_driver_phone = $2 AND c.status <> 'RETURNED'`;
        }

        const containerRes = await deps.pool.query<{
          id: string;
          container_number: string;
          terminal: string;
          carrier: string;
          status: string;
          lfd_at: string | null;
          customs_hold: boolean;
          hold_notes: string | null;
          assigned_driver_phone: string;
          reroute_terminal: string | null;
          reroute_instructions: string | null;
          qr_token: string;
        }>(
          `SELECT id, container_number, terminal, carrier, status, lfd_at,
                  customs_hold, hold_notes, assigned_driver_phone,
                  reroute_terminal, reroute_instructions, qr_token
           FROM containers c
           WHERE c.fleet_id = $1 AND ${filterSql}
           ORDER BY c.updated_at DESC
           LIMIT 1`,
          params
        );

        if (containerRes.rowCount === 0) {
          return { found: false };
        }

        const container = containerRes.rows[0];
        const eventsRes = await deps.pool.query<{
          id: string;
          event_type: string;
          source: string;
          gps_lat: number | null;
          gps_lng: number | null;
          photo_url: string | null;
          notes: string | null;
          recorded_at: string;
        }>(
          `SELECT id, event_type, source, gps_lat, gps_lng, photo_url, notes, recorded_at
           FROM gate_events
           WHERE container_id = $1
           ORDER BY recorded_at ASC`,
          [container.id]
        );

        return {
          found: true,
          container: {
            id: container.id,
            containerNumber: container.container_number,
            terminal: container.terminal,
            carrier: container.carrier,
            status: container.status,
            lfdAt: container.lfd_at,
            customsHold: container.customs_hold,
            holdNotes: container.hold_notes,
            assignedDriverPhone: container.assigned_driver_phone,
            rerouteTerminal: container.reroute_terminal,
            rerouteInstructions: container.reroute_instructions,
          },
          gateTimeline: eventsRes.rows,
        };
      },
    },

    log_idempotent_gate_checkpoint: {
      name: 'log_idempotent_gate_checkpoint',
      description:
        'Logs a verified USSD (*384*77#) or QR Pass gate event (GATE_ARRIVAL, CONTAINER_PULLED, EMPTY_RETURNED, GATE_CLOSED_OR_REJECTED) idempotently.',
      parametersSchema: {
        type: 'object',
        properties: {
          containerNumber: { type: 'string' },
          eventType: {
            type: 'string',
            enum: [
              'GATE_ARRIVAL',
              'CONTAINER_PULLED',
              'EMPTY_RETURNED',
              'GATE_CLOSED_OR_REJECTED',
            ],
          },
          source: {
            type: 'string',
            enum: ['USSD_*384*77#', 'QR_PASS'],
          },
          idempotencyKey: { type: 'string' },
          driverPhone: { type: 'string' },
          gpsLat: { type: 'number' },
          gpsLng: { type: 'number' },
          photoUrl: { type: 'string' },
          notes: { type: 'string' },
          recordedAt: { type: 'string' },
        },
        required: ['containerNumber', 'eventType', 'source', 'idempotencyKey'],
      },
      async execute(
        ctx,
        input: {
          containerNumber: string;
          eventType: GateEventType;
          source: 'USSD_*384*77#' | 'QR_PASS';
          idempotencyKey: string;
          driverPhone?: string;
          gpsLat?: number;
          gpsLng?: number;
          photoUrl?: string;
          notes?: string;
          recordedAt?: string;
        }
      ) {
        const normalized = input.containerNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        const containerRes = await deps.pool.query<{ id: string }>(
          `SELECT id FROM containers WHERE fleet_id = $1 AND container_number = $2 LIMIT 1`,
          [ctx.fleetId, normalized]
        );

        if (containerRes.rowCount === 0) {
          throw new Error(`Container ${normalized} not found in fleet.`);
        }

        const safeKey = input.idempotencyKey.replace(/:/g, '-');
        return gateService.recordEvent({
          fleetId: ctx.fleetId,
          idempotencyKey: `agent-${ctx.fleetId}-${safeKey}`,
          containerId: containerRes.rows[0].id,
          eventType: input.eventType,
          source: input.source,
          driverPhone: input.driverPhone,
          gpsLat: input.gpsLat,
          gpsLng: input.gpsLng,
          photoUrl: input.photoUrl,
          notes: input.notes,
          recordedAt: input.recordedAt ?? new Date().toISOString(),
        });
      },
    },
  };

  return {
    'demurrage-dispute-concierge': {
      id: 'demurrage-dispute-concierge',
      name: 'Demurrage Dispute Concierge',
      systemPrompt:
        'You are the Austonix DockGuard Demurrage Dispute Concierge. Audit carrier invoices against FMC OSRA-2022 (46 CFR § 545.5 and 46 CFR Part 541), verify USSD (*384*77#) and QR gate-rejection proof, flag missing documents, and queue dispute PDF packets.',
      tools: disputeConciergeTools,
    },
    'terminal-appointment-assistant': {
      id: 'terminal-appointment-assistant',
      name: 'Terminal Appointment Assistant',
      systemPrompt:
        'You are the Austonix DockGuard Terminal Appointment Assistant. Prioritize container pickups and empty returns before Last Free Day (LFD), manage terminal/reroute assignments at Port Houston (Barbours Cut and Bayport), and broadcast empty-return closure reroutes.',
      tools: terminalAppointmentTools,
    },
    'load-status-navigator': {
      id: 'load-status-navigator',
      name: 'Load Status Navigator',
      systemPrompt:
        'You are the Austonix DockGuard Load Status Navigator. Report live container lifecycle states, LFD countdowns, customs holds, and USSD/QR gate checkpoints, and record idempotent gate events.',
      tools: loadStatusNavigatorTools,
    },
  };
}
