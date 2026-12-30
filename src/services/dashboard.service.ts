import { Pool } from 'pg';
import { withFleetTransaction } from '../db/tenantTransaction';

export type RiskLevel = 'CRITICAL' | 'HIGH' | 'WATCH' | 'NORMAL';

export interface DashboardSummary {
  activeContainers: number;
  atRiskContainers: number;
  gateRejectedContainers: number;
  dailyExposureUsd: number;
  disputedPacketsCount: number;
  totalDisputedUsd: number;
  pilotGuaranteeTargetUsd: number;
  pilotGuaranteeGapUsd: number;
}

export interface RiskRadarContainer {
  id: string;
  containerNumber: string;
  terminal: string;
  carrier: string;
  status: string;
  customsHold: boolean;
  holdNotes: string | null;
  lfdAt: string | null;
  hoursRemaining: number | null;
  dailyRateUsd: number;
  dailyExposureUsd: number;
  riskLevel: RiskLevel;
  assignedDriverPhone: string;
  rerouteTerminal: string | null;
  lastEventType: string | null;
  lastEventAt: string | null;
  rejectionCount: number;
}

export interface DisputeDashboardRow {
  packetId: string;
  invoiceId: string;
  invoiceNumber: string;
  containerId: string;
  containerNumber: string;
  terminal: string;
  carrier: string;
  chargeType: string;
  status: string;
  billedAmountUsd: number;
  disputedAmountUsd: number;
  packetPdfUrl: string | null;
  generatedAt: string | null;
}

export interface DockGuardDashboardResponse {
  summary: DashboardSummary;
  riskRadar: RiskRadarContainer[];
  disputes: DisputeDashboardRow[];
}

export class DockGuardDashboardService {
  constructor(private readonly pool: Pool) {}

  async getFleetDashboard(
    fleetId: string,
    filters?: {
      terminal?: string;
      carrier?: string;
      status?: string;
      search?: string;
    },
    now = new Date()
  ): Promise<DockGuardDashboardResponse> {
    const params: unknown[] = [fleetId];
    const whereClauses: string[] = [
      `c.fleet_id = $1`,
      `c.status <> 'RETURNED'`,
    ];

    if (filters?.terminal && filters.terminal.trim()) {
      params.push(filters.terminal.trim());
      whereClauses.push(`c.terminal = $${params.length}`);
    }

    if (filters?.carrier && filters.carrier.trim()) {
      params.push(filters.carrier.trim());
      whereClauses.push(`c.carrier = $${params.length}`);
    }

    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim());
      whereClauses.push(`c.status = $${params.length}`);
    }

    if (filters?.search && filters.search.trim()) {
      params.push(`%${filters.search.trim()}%`);
      whereClauses.push(
        `(c.container_number ILIKE $${params.length} OR COALESCE(c.bol_number, '') ILIKE $${params.length} OR COALESCE(c.do_number, '') ILIKE $${params.length})`
      );
    }

    const containersSql = `
      WITH tenant_containers AS (
        SELECT id
        FROM containers
        WHERE fleet_id = $1
      ),
      latest_events AS (
        SELECT DISTINCT ON (ge.container_id)
          ge.container_id,
          ge.event_type AS last_event_type,
          ge.recorded_at AS last_event_at
        FROM gate_events ge
        INNER JOIN tenant_containers tc ON tc.id = ge.container_id
        ORDER BY ge.container_id, ge.recorded_at DESC
      ),
      rejection_counts AS (
        SELECT
          ge.container_id,
          COUNT(*)::int AS rejection_count
        FROM gate_events ge
        INNER JOIN tenant_containers tc ON tc.id = ge.container_id
        WHERE ge.event_type = 'GATE_CLOSED_OR_REJECTED'
        GROUP BY ge.container_id
      )
      SELECT
        c.id,
        c.container_number,
        c.terminal,
        c.carrier,
        c.status,
        c.customs_hold,
        c.hold_notes,
        c.lfd_at,
        c.daily_rate_usd,
        c.assigned_driver_phone,
        c.reroute_terminal,
        le.last_event_type,
        le.last_event_at,
        COALESCE(rc.rejection_count, 0) AS rejection_count
      FROM containers c
      LEFT JOIN latest_events le ON le.container_id = c.id
      LEFT JOIN rejection_counts rc ON rc.container_id = c.id
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE WHEN c.status = 'GATE_REJECTED' THEN 0 ELSE 1 END,
        c.lfd_at ASC NULLS LAST,
        c.daily_rate_usd DESC
    `;

    const disputesSql = `
      SELECT
        dp.id AS packet_id,
        ci.id AS invoice_id,
        ci.invoice_number,
        c.id AS container_id,
        c.container_number,
        c.terminal,
        c.carrier,
        ci.charge_type,
        dp.status,
        ci.billed_amount_usd,
        dp.disputed_amount_usd,
        dp.packet_pdf_url,
        dp.generated_at
      FROM dispute_packets dp
      JOIN carrier_invoices ci
        ON ci.id = dp.invoice_id
       AND ci.fleet_id = dp.fleet_id
      JOIN containers c
        ON c.id = dp.container_id
       AND c.fleet_id = dp.fleet_id
       AND c.id = ci.container_id
      WHERE dp.fleet_id = $1
      ORDER BY dp.created_at DESC
      LIMIT 50
    `;

    const [containersRes, disputesRes] = await withFleetTransaction(
      this.pool,
      fleetId,
      (client) => Promise.all([
      client.query<{
        id: string;
        container_number: string;
        terminal: string;
        carrier: string;
        status: string;
        customs_hold: boolean;
        hold_notes: string | null;
        lfd_at: string | null;
        daily_rate_usd: string;
        assigned_driver_phone: string;
        reroute_terminal: string | null;
        last_event_type: string | null;
        last_event_at: string | null;
        rejection_count: number;
      }>(containersSql, params),
      client.query<{
        packet_id: string;
        invoice_id: string;
        invoice_number: string;
        container_id: string;
        container_number: string;
        terminal: string;
        carrier: string;
        charge_type: string;
        status: string;
        billed_amount_usd: string;
        disputed_amount_usd: string;
        packet_pdf_url: string | null;
        generated_at: string | null;
      }>(disputesSql, [fleetId]),
      ])
    );

    const riskRadar: RiskRadarContainer[] = containersRes.rows.map((row) => {
      const dailyRateUsd = Number(row.daily_rate_usd || 225);
      const hoursRemaining = row.lfd_at
        ? Number(
            ((new Date(row.lfd_at).getTime() - now.getTime()) / (1000 * 60 * 60)).toFixed(1)
          )
        : null;

      const riskLevel = computeRiskLevel({
        hoursRemaining,
        customsHold: row.customs_hold,
        status: row.status,
      });

      const isExposedToday =
        row.status === 'GATE_REJECTED' ||
        row.customs_hold ||
        (hoursRemaining !== null && hoursRemaining <= 24);

      return {
        id: row.id,
        containerNumber: row.container_number,
        terminal: row.terminal,
        carrier: row.carrier,
        status: row.status,
        customsHold: row.customs_hold,
        holdNotes: row.hold_notes,
        lfdAt: row.lfd_at ? new Date(row.lfd_at).toISOString() : null,
        hoursRemaining,
        dailyRateUsd,
        dailyExposureUsd: isExposedToday ? dailyRateUsd : 0,
        riskLevel,
        assignedDriverPhone: row.assigned_driver_phone,
        rerouteTerminal: row.reroute_terminal,
        lastEventType: row.last_event_type,
        lastEventAt: row.last_event_at
          ? new Date(row.last_event_at).toISOString()
          : null,
        rejectionCount: row.rejection_count,
      };
    });

    const riskOrder: Record<RiskLevel, number> = {
      CRITICAL: 0,
      HIGH: 1,
      WATCH: 2,
      NORMAL: 3,
    };

    riskRadar.sort((a, b) => {
      const levelDiff = riskOrder[a.riskLevel] - riskOrder[b.riskLevel];
      if (levelDiff !== 0) return levelDiff;
      const aHours = a.hoursRemaining ?? Number.POSITIVE_INFINITY;
      const bHours = b.hoursRemaining ?? Number.POSITIVE_INFINITY;
      if (aHours !== bHours) return aHours - bHours;
      return b.dailyRateUsd - a.dailyRateUsd;
    });

    const disputes: DisputeDashboardRow[] = disputesRes.rows.map((d) => ({
      packetId: d.packet_id,
      invoiceId: d.invoice_id,
      invoiceNumber: d.invoice_number,
      containerId: d.container_id,
      containerNumber: d.container_number,
      terminal: d.terminal,
      carrier: d.carrier,
      chargeType: d.charge_type,
      status: d.status,
      billedAmountUsd: Number(d.billed_amount_usd || 0),
      disputedAmountUsd: Number(d.disputed_amount_usd || 0),
      packetPdfUrl: d.packet_pdf_url,
      generatedAt: d.generated_at ? new Date(d.generated_at).toISOString() : null,
    }));

    const atRiskContainers = riskRadar.filter(
      (c) => c.riskLevel === 'CRITICAL' || c.riskLevel === 'HIGH'
    ).length;
    const gateRejectedContainers = riskRadar.filter(
      (c) => c.status === 'GATE_REJECTED' || c.rejectionCount > 0
    ).length;
    const dailyExposureUsd = riskRadar.reduce(
      (sum, c) => sum + c.dailyExposureUsd,
      0
    );
    const totalDisputedUsd = disputes.reduce(
      (sum, d) => sum + d.disputedAmountUsd,
      0
    );
    const pilotGuaranteeTargetUsd = 7500;

    return {
      summary: {
        activeContainers: riskRadar.length,
        atRiskContainers,
        gateRejectedContainers,
        dailyExposureUsd,
        disputedPacketsCount: disputes.length,
        totalDisputedUsd,
        pilotGuaranteeTargetUsd,
        pilotGuaranteeGapUsd: Math.max(0, pilotGuaranteeTargetUsd - totalDisputedUsd),
      },
      riskRadar,
      disputes,
    };
  }
}

function computeRiskLevel(params: {
  hoursRemaining: number | null;
  customsHold: boolean;
  status: string;
}): RiskLevel {
  const { hoursRemaining, customsHold, status } = params;

  if (
    status === 'GATE_REJECTED' ||
    (hoursRemaining !== null && hoursRemaining <= 12)
  ) {
    return 'CRITICAL';
  }

  if (
    (hoursRemaining !== null && hoursRemaining <= 24) ||
    (customsHold && hoursRemaining !== null && hoursRemaining <= 48)
  ) {
    return 'HIGH';
  }

  if (customsHold || (hoursRemaining !== null && hoursRemaining <= 48)) {
    return 'WATCH';
  }

  return 'NORMAL';
}
