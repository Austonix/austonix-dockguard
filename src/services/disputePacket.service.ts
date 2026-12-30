import { Pool } from 'pg';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export interface ObjectStorageAdapter {
  uploadPdf(key: string, bytes: Uint8Array): Promise<string>;
}

export interface DisputeGround {
  citation: string;
  code: string;
  summary: string;
  disputedAmountUsd: number;
}

export interface EvidenceItem {
  timestamp: string;
  source: string;
  eventType: string;
  details: string;
  proofUrl?: string | null;
}

const REQUIRED_541_6_FIELDS = [
  'bill_of_lading_number',
  'container_number',
  'liability_basis',
  'allowed_free_time_days',
  'free_time_start_date',
  'free_time_end_date',
  'applicable_tariff_or_contract_rule',
  'daily_rate',
  'dispute_contact',
  'dispute_instructions_url',
  'fmc_compliance_certification',
  'non_causation_certification',
] as const;

export class OsraDisputePacketService {
  constructor(
    private readonly pool: Pool,
    private readonly storage: ObjectStorageAdapter
  ) {}

  async generatePacketForInvoice(invoiceId: string, fleetId: string): Promise<{
    packetId: string;
    packetPdfUrl: string;
    disputedAmountUsd: number;
    groundsCount: number;
  }> {
    if (!fleetId?.trim()) throw new Error('Fleet context is required to generate a dispute packet.');

    const invRes = await this.pool.query<{
      id: string;
      fleet_id: string;
      container_id: string;
      invoice_number: string;
      billing_party: string;
      charge_type: 'DEMURRAGE' | 'DETENTION_PER_DIEM';
      billed_amount_usd: string;
      invoice_issued_at: string;
      last_charge_incurred_at: string;
      billed_dates: string[];
      invoice_metadata: Record<string, unknown>;
      container_number: string;
      terminal: string;
      carrier: string;
      lfd_at: string | null;
    }>(
      `SELECT
         i.*,
         c.container_number,
         c.terminal,
         c.carrier,
         c.lfd_at
       FROM carrier_invoices i
       JOIN containers c
         ON c.id = i.container_id
        AND c.fleet_id = i.fleet_id
       WHERE i.id = $1
         AND i.fleet_id = $2`,
      [invoiceId, fleetId]
    );

    if (invRes.rowCount === 0) {
      throw new Error(`Carrier invoice not found: ${invoiceId}`);
    }

    const inv = invRes.rows[0];
    const billedAmount = Number(inv.billed_amount_usd);

    const eventsRes = await this.pool.query<{
      event_type: string;
      source: string;
      driver_phone: string | null;
      gps_lat: number | null;
      gps_lng: number | null;
      photo_url: string | null;
      notes: string | null;
      recorded_at: string;
    }>(
      `SELECT event_type, source, driver_phone, gps_lat, gps_lng, photo_url, notes, recorded_at
       FROM gate_events
       WHERE fleet_id = $1 AND container_id = $2
       ORDER BY recorded_at ASC`,
      [inv.fleet_id, inv.container_id]
    );

    const closuresRes = await this.pool.query<{
      terminal: string;
      carrier: string;
      is_closed: boolean;
      updated_at: string;
    }>(
      `SELECT terminal, carrier, is_closed, updated_at
       FROM terminal_return_closures
       WHERE terminal = $1 AND carrier = $2`,
      [inv.terminal, inv.carrier]
    );

    const grounds: DisputeGround[] = [];
    const evidence: EvidenceItem[] = [];

    for (const ev of eventsRes.rows) {
      const gpsText =
        ev.gps_lat != null && ev.gps_lng != null
          ? ` | GPS: ${ev.gps_lat.toFixed(5)}, ${ev.gps_lng.toFixed(5)}`
          : '';
      evidence.push({
        timestamp: new Date(ev.recorded_at).toISOString(),
        source: ev.source,
        eventType: ev.event_type,
        details: `Driver ${ev.driver_phone ?? 'on-file'}${gpsText}${ev.notes ? ` — ${ev.notes}` : ''}`,
        proofUrl: ev.photo_url,
      });
    }

    for (const cl of closuresRes.rows) {
      if (cl.is_closed) {
        evidence.push({
          timestamp: new Date(cl.updated_at).toISOString(),
          source: 'TERMINAL_CLOSURE_LOG',
          eventType: 'EMPTY_RETURN_CLOSED',
          details: `${cl.terminal} closed empty returns for ${cl.carrier}`,
        });
      }
    }

    // Rule Check A: 46 CFR § 541.7 — 30-day invoice issuance rule
    const issuedMs = new Date(inv.invoice_issued_at).getTime();
    const lastChargeMs = new Date(inv.last_charge_incurred_at).getTime();
    const daysToIssue = (issuedMs - lastChargeMs) / (1000 * 60 * 60 * 24);

    if (daysToIssue > 30) {
      grounds.push({
        citation: '46 CFR § 541.7(a) & § 541.5',
        code: 'LATE_INVOICE_OVER_30_DAYS',
        summary: `Invoice issued ${daysToIssue.toFixed(1)} days after last incurred charge (exceeds 30-day limit; no payment obligation).`,
        disputedAmountUsd: billedAmount,
      });
    }

    // Rule Check B: 46 CFR § 541.6 & § 541.5 — Mandatory minimum invoice elements
    const missingFields = REQUIRED_541_6_FIELDS.filter(
      (field) =>
        inv.invoice_metadata[field] === undefined ||
        inv.invoice_metadata[field] === null ||
        inv.invoice_metadata[field] === ''
    );

    if (missingFields.length > 0) {
      grounds.push({
        citation: '46 CFR § 541.6 & § 541.5',
        code: 'MISSING_MANDATORY_INVOICE_FIELDS',
        summary: `Invoice omits required OSRA-2022 disclosures (${missingFields.join(', ')}); billed party has no obligation to pay.`,
        disputedAmountUsd: billedAmount,
      });
    }

    // Rule Check C: 46 CFR § 545.5 — Gate rejections / closed terminals blocking pickup or return
    const rejectionEvents = eventsRes.rows.filter(
      (e) => e.event_type === 'GATE_CLOSED_OR_REJECTED'
    );
    const hasTerminalClosure = closuresRes.rows.some((c) => c.is_closed);

    if (rejectionEvents.length > 0 || hasTerminalClosure) {
      grounds.push({
        citation: '46 CFR § 545.5 (Incentive Principle)',
        code: 'GATE_REJECTION_OR_UNAVAILABLE_RETURN',
        summary: `Driver documented ${rejectionEvents.length} gate rejection/closure event(s) via USSD/QR telemetry${
          hasTerminalClosure ? ' corroborated by terminal empty-return closure logs' : ''
        }. Charges during blocked access fail the reasonableness/incentive standard.`,
        disputedAmountUsd: billedAmount,
      });
    }

    const disputedAmountUsd =
      grounds.length > 0
        ? Math.min(
            billedAmount,
            Math.max(...grounds.map((g) => g.disputedAmountUsd))
          )
        : 0;

    const pdfBytes = await this.renderDisputePdf({
      invoiceNumber: inv.invoice_number,
      billingParty: inv.billing_party,
      chargeType: inv.charge_type,
      containerNumber: inv.container_number,
      terminal: inv.terminal,
      carrier: inv.carrier,
      billedAmountUsd: billedAmount,
      disputedAmountUsd,
      grounds,
      evidence,
    });

    const storageKey = `disputes/${inv.fleet_id}/${inv.container_number}-${inv.invoice_number}.pdf`;
    const packetPdfUrl = await this.storage.uploadPdf(storageKey, pdfBytes);

    const packetRes = await this.pool.query<{ id: string }>(
      `INSERT INTO dispute_packets (
         fleet_id,
         container_id,
         invoice_id,
         status,
         disputed_amount_usd,
         grounds,
         evidence_manifest,
         packet_pdf_url,
         generated_at
       )
       VALUES ($1, $2, $3, 'READY', $4, $5::jsonb, $6::jsonb, $7, NOW())
       ON CONFLICT (invoice_id) DO UPDATE SET
         status = 'READY',
         disputed_amount_usd = EXCLUDED.disputed_amount_usd,
         grounds = EXCLUDED.grounds,
         evidence_manifest = EXCLUDED.evidence_manifest,
         packet_pdf_url = EXCLUDED.packet_pdf_url,
         generated_at = NOW()
       WHERE dispute_packets.fleet_id = EXCLUDED.fleet_id
         AND dispute_packets.container_id = EXCLUDED.container_id
       RETURNING id`,
      [
        inv.fleet_id,
        inv.container_id,
        inv.id,
        disputedAmountUsd,
        JSON.stringify(grounds),
        JSON.stringify(evidence),
        packetPdfUrl,
      ]
    );

    if ((packetRes.rowCount ?? 0) !== 1) {
      throw new Error('Dispute packet ownership conflict; no packet was updated.');
    }

    return {
      packetId: packetRes.rows[0].id,
      packetPdfUrl,
      disputedAmountUsd,
      groundsCount: grounds.length,
    };
  }

  private async renderDisputePdf(data: {
    invoiceNumber: string;
    billingParty: string;
    chargeType: string;
    containerNumber: string;
    terminal: string;
    carrier: string;
    billedAmountUsd: number;
    disputedAmountUsd: number;
    grounds: DisputeGround[];
    evidence: EvidenceItem[];
  }): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    const fontRegular = await doc.embedFont(StandardFonts.Helvetica);

    let page = doc.addPage([612, 792]);
    let y = 740;

    const writeLine = (text: string, bold = false, size = 10, gap = 15) => {
      if (y < 60) {
        page = doc.addPage([612, 792]);
        y = 740;
      }
      page.drawText(text, {
        x: 48,
        y,
        size,
        font: bold ? fontBold : fontRegular,
        color: rgb(0.1, 0.12, 0.16),
      });
      y -= gap;
    };

    writeLine('AUSTONIX DOCKGUARD — FMC OSRA-2022 DISPUTE PACKET', true, 14, 22);
    writeLine(`Container: ${data.containerNumber} | Terminal: ${data.terminal} | Carrier: ${data.carrier}`, true, 10, 16);
    writeLine(`Invoice #: ${data.invoiceNumber} | Billing Party: ${data.billingParty} | Type: ${data.chargeType}`, false, 10, 16);
    writeLine(
      `Billed Amount: $${data.billedAmountUsd.toFixed(2)} | Disputed / Mitigation Requested: $${data.disputedAmountUsd.toFixed(2)}`,
      true,
      10,
      24
    );

    writeLine('1. REGULATORY & STATUTORY GROUNDS FOR WAIVER / MITIGATION', true, 11, 18);
    if (data.grounds.length === 0) {
      writeLine('• No automated rule violation flagged; manual review recommended.', false, 10, 16);
    } else {
      for (const g of data.grounds) {
        writeLine(`• [${g.citation}] ${g.code} ($${g.disputedAmountUsd.toFixed(2)})`, true, 10, 14);
        for (const chunk of wrapText(g.summary, 86)) {
          writeLine(`   ${chunk}`, false, 9.5, 13);
        }
        y -= 4;
      }
    }

    y -= 10;
    writeLine('2. VERIFIED TELECOM (USSD), QR GATE PASS & TERMINAL EVIDENCE LOG', true, 11, 18);
    if (data.evidence.length === 0) {
      writeLine('• No field gate events recorded for this container.', false, 10, 16);
    } else {
      for (const item of data.evidence) {
        writeLine(`• ${item.timestamp} | ${item.source} | ${item.eventType}`, true, 9.5, 13);
        for (const chunk of wrapText(item.details, 86)) {
          writeLine(`   ${chunk}`, false, 9, 12);
        }
        if (item.proofUrl) {
          writeLine(`   Photo Proof: ${item.proofUrl}`, false, 9, 12);
        }
        y -= 4;
      }
    }

    return doc.save();
  }
}

function wrapText(text: string, maxLen: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxLen) {
      current += ` ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}
