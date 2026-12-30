import { Pool } from 'pg';

export interface NotificationSender {
  sendSms(toPhone: string, body: string): Promise<void>;
  sendEmail(toEmail: string, subject: string, body: string): Promise<void>;
}

export interface LfdRiskRow {
  id: string;
  fleet_id: string;
  container_number: string;
  terminal: string;
  carrier: string;
  status: string;
  lfd_at: string;
  daily_rate_usd: string;
  assigned_driver_phone: string;
  hours_remaining: number;
  daily_exposure_usd: number;
}

export interface FleetDigestGroup {
  fleetId: string;
  dispatcherEmail: string;
  dispatcherPhone: string;
  items: LfdRiskRow[];
}

export class DockGuardAlertService {
  constructor(
    private readonly pool: Pool,
    private readonly sender: NotificationSender
  ) {}

  async runMorningLfdDigest(digestDateIso: string, now = new Date()): Promise<void> {
    const { rows } = await this.pool.query<{
      id: string;
      fleet_id: string;
      container_number: string;
      terminal: string;
      carrier: string;
      status: string;
      lfd_at: string;
      daily_rate_usd: string;
      assigned_driver_phone: string;
      dispatcher_email: string;
      dispatcher_phone: string;
    }>(
      `SELECT
         c.id,
         c.fleet_id,
         c.container_number,
         c.terminal,
         c.carrier,
         c.status,
         c.lfd_at,
         c.daily_rate_usd,
         c.assigned_driver_phone,
         f.dispatcher_email,
         f.dispatcher_phone
       FROM containers c
       JOIN fleets f ON f.id = c.fleet_id
       WHERE c.status <> 'RETURNED'
         AND c.lfd_at IS NOT NULL
       ORDER BY c.lfd_at ASC`
    );

    const byFleet = new Map<string, FleetDigestGroup>();

    for (const r of rows) {
      const lfdMs = new Date(r.lfd_at).getTime();
      const hoursRemaining = Number(((lfdMs - now.getTime()) / (1000 * 60 * 60)).toFixed(1));
      const dailyExposureUsd = Number(r.daily_rate_usd || 225);

      if (hoursRemaining > 48) continue;

      const enriched: LfdRiskRow = {
        id: r.id,
        fleet_id: r.fleet_id,
        container_number: r.container_number,
        terminal: r.terminal,
        carrier: r.carrier,
        status: r.status,
        lfd_at: r.lfd_at,
        daily_rate_usd: r.daily_rate_usd,
        assigned_driver_phone: r.assigned_driver_phone,
        hours_remaining: hoursRemaining,
        daily_exposure_usd: dailyExposureUsd,
      };

      const existing = byFleet.get(r.fleet_id);
      if (existing) {
        existing.items.push(enriched);
      } else {
        byFleet.set(r.fleet_id, {
          fleetId: r.fleet_id,
          dispatcherEmail: r.dispatcher_email,
          dispatcherPhone: r.dispatcher_phone,
          items: [enriched],
        });
      }
    }

    for (const group of byFleet.values()) {
      group.items.sort(
        (a, b) => a.hours_remaining - b.hours_remaining || b.daily_exposure_usd - a.daily_exposure_usd
      );

      const topItems = group.items.slice(0, 8);
      const totalDailyRisk = group.items.reduce((sum, item) => sum + item.daily_exposure_usd, 0);

      const lines = topItems.map((item) => {
        const windowLabel =
          item.hours_remaining <= 0
            ? `OVERDUE (${Math.abs(item.hours_remaining)}h past LFD)`
            : `${item.hours_remaining}h to LFD`;
        return `• ${item.container_number} (${item.terminal} / ${item.carrier}): ${windowLabel} — $${item.daily_exposure_usd}/day`;
      });

      const body =
        `DockGuard 6:00 AM LFD Risk Radar (${digestDateIso})\n` +
        `At-risk boxes: ${group.items.length} | Combined daily exposure: $${totalDailyRisk.toFixed(0)}/day\n` +
        lines.join('\n');

      const idempotencyKey = `digest:6am:${group.fleetId}:${digestDateIso}`;
      const inserted = await this.recordDeliveryOnce({
        idempotencyKey,
        fleetId: group.fleetId,
        containerId: null,
        alertType: 'MORNING_LFD_DIGEST',
        recipient: group.dispatcherEmail,
        channel: 'EMAIL',
        messageBody: body,
      });

      if (inserted) {
        await this.sender.sendEmail(
          group.dispatcherEmail,
          `DockGuard 6:00 AM LFD Risk Digest (${group.items.length} At-Risk Containers)`,
          body
        );
        if (group.dispatcherPhone) {
          await this.sender.sendSms(
            group.dispatcherPhone,
            `DockGuard 6AM LFD Alert: ${group.items.length} containers <=48h/past LFD ($${totalDailyRisk.toFixed(0)}/day risk). Top: ${topItems[0]?.container_number} (${topItems[0]?.hours_remaining}h).`
          );
        }
      }
    }
  }

  async sendEmptyReturnRerouteAlerts(params: {
    fleetId: string;
    terminal: string;
    carrier: string;
    rerouteTerminal: string;
    rerouteInstructions: string;
    closureEpoch: string;
  }): Promise<{ alertedCount: number }> {
    if (!params.fleetId?.trim()) {
      throw new Error('A single authenticated fleet is required for reroute processing.');
    }

    const { rows } = await this.pool.query<{
      id: string;
      fleet_id: string;
      container_number: string;
      assigned_driver_phone: string;
      dispatcher_phone: string;
    }>(
      `SELECT
         c.id,
         c.fleet_id,
         c.container_number,
         c.assigned_driver_phone,
         f.dispatcher_phone
       FROM containers c
       JOIN fleets f ON f.id = c.fleet_id
       WHERE c.fleet_id = $1
         AND c.terminal = $2
         AND c.carrier = $3
         AND c.is_empty_return = TRUE
         AND c.status IN ('PULLED', 'AT_GATE', 'GATE_REJECTED')`,
      [params.fleetId, params.terminal, params.carrier]
    );

    let alertedCount = 0;

    for (const c of rows) {
      await this.pool.query(
        `UPDATE containers
         SET reroute_terminal = $1,
             reroute_instructions = $2,
             updated_at = NOW()
         WHERE id = $3 AND fleet_id = $4`,
        [params.rerouteTerminal, params.rerouteInstructions, c.id, params.fleetId]
      );

      const driverMsg =
        `DockGuard REROUTE ALERT: ${params.terminal} stopped accepting ${params.carrier} empties for ${c.container_number}. ` +
        `Reroute to ${params.rerouteTerminal}: ${params.rerouteInstructions}. Reply/log via *384*77# or QR pass.`;

      const idemKey = `reroute:${params.fleetId}:${c.id}:${params.closureEpoch}`;
      const inserted = await this.recordDeliveryOnce({
        idempotencyKey: idemKey,
        fleetId: c.fleet_id,
        containerId: c.id,
        alertType: 'EMPTY_RETURN_REROUTE',
        recipient: c.assigned_driver_phone,
        channel: 'SMS',
        messageBody: driverMsg,
      });

      if (inserted) {
        await this.sender.sendSms(c.assigned_driver_phone, driverMsg);
        if (c.dispatcher_phone) {
          await this.sender.sendSms(
            c.dispatcher_phone,
            `DockGuard Reroute: ${c.container_number} (${params.carrier}) moved from ${params.terminal} -> ${params.rerouteTerminal}.`
          );
        }
        alertedCount += 1;
      }
    }

    return { alertedCount };
  }

  private async recordDeliveryOnce(entry: {
    idempotencyKey: string;
    fleetId: string;
    containerId: string | null;
    alertType: 'MORNING_LFD_DIGEST' | 'EMPTY_RETURN_REROUTE';
    recipient: string;
    channel: 'SMS' | 'EMAIL';
    messageBody: string;
  }): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO alert_deliveries (
         idempotency_key, fleet_id, container_id, alert_type, recipient, channel, message_body
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        entry.idempotencyKey,
        entry.fleetId,
        entry.containerId,
        entry.alertType,
        entry.recipient,
        entry.channel,
        entry.messageBody,
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
