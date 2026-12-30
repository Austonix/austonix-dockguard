import crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { Queue } from 'bullmq';
import { GenerateDisputePacketJob } from '../workers/disputePacket.worker';

export type DockGuardDocType =
  | 'DELIVERY_ORDER'
  | 'BILL_OF_LADING'
  | 'ARRIVAL_NOTICE'
  | 'CARRIER_INVOICE'
  | 'UNKNOWN';

export interface ExtractedDocFields {
  docType: DockGuardDocType;
  confidenceScore: number; // 0..1
  containerNumber: string | null;
  carrier: string | null;
  terminal: string | null;
  lfdAt: string | null; // ISO-8601
  customsHold: boolean;
  holdNotes: string | null;
  bolNumber: string | null;
  doNumber: string | null;
  invoiceNumber?: string | null;
  billingParty?: string | null;
  chargeType?: 'DEMURRAGE' | 'DETENTION_PER_DIEM' | null;
  billedAmountUsd?: number | null;
  invoiceIssuedAt?: string | null;
  lastChargeIncurredAt?: string | null;
  billedDates?: string[];
  invoiceMetadata?: Record<string, unknown>;
}

export interface DocumentExtractorAdapter {
  extractFromUrl(
    attachmentUrl: string,
    context: { subject?: string | null; mimeType: string }
  ): Promise<ExtractedDocFields>;
}

export class DocumentIngestionService {
  constructor(
    private readonly pool: Pool,
    private readonly extractor: DocumentExtractorAdapter,
    private readonly disputeQueue: Queue<GenerateDisputePacketJob>
  ) {}

  async processDocument(documentId: string): Promise<void> {
    const client = await this.pool.connect();
    let createdInvoiceId: string | null = null;

    try {
      const docRes = await client.query<{
        id: string;
        fleet_id: string;
        subject: string | null;
        attachment_url: string;
        mime_type: string;
      }>(
        `SELECT id, fleet_id, subject, attachment_url, mime_type
         FROM inbound_documents
         WHERE id = $1`,
        [documentId]
      );

      if (docRes.rowCount === 0) {
        throw new Error(`Inbound document not found: ${documentId}`);
      }

      const doc = docRes.rows[0];
      const extracted = await this.extractor.extractFromUrl(doc.attachment_url, {
        subject: doc.subject,
        mimeType: doc.mime_type,
      });

      const normalizedContainer = extracted.containerNumber
        ? extracted.containerNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase()
        : null;

      const needsReview =
        !normalizedContainer ||
        extracted.docType === 'UNKNOWN' ||
        extracted.confidenceScore < 0.75;

      await client.query('BEGIN');

      let containerId: string | null = null;

      if (normalizedContainer) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${doc.fleet_id}:${normalizedContainer}`,
        ]);

        const existingC = await client.query<{
          id: string;
          terminal: string;
          carrier: string;
          lfd_at: string | null;
          bol_number: string | null;
          do_number: string | null;
          customs_hold: boolean;
          hold_notes: string | null;
        }>(
          `SELECT id, terminal, carrier, lfd_at, bol_number, do_number, customs_hold, hold_notes
           FROM containers
           WHERE fleet_id = $1 AND container_number = $2
           LIMIT 1`,
          [doc.fleet_id, normalizedContainer]
        );

        if ((existingC.rowCount ?? 0) > 0) {
          const cur = existingC.rows[0];
          containerId = cur.id;

          await client.query(
            `UPDATE containers
             SET terminal = COALESCE($1, terminal),
                 carrier = COALESCE($2, carrier),
                 lfd_at = COALESCE($3::timestamptz, lfd_at),
                 bol_number = COALESCE($4, bol_number),
                 do_number = COALESCE($5, do_number),
                 customs_hold = $6 OR customs_hold,
                 hold_notes = COALESCE($7, hold_notes),
                 updated_at = NOW()
             WHERE id = $8`,
            [
              extracted.terminal,
              extracted.carrier,
              extracted.lfdAt,
              extracted.bolNumber,
              extracted.doNumber,
              extracted.customsHold,
              extracted.holdNotes,
              containerId,
            ]
          );
        } else {
          const qrToken = `qr_${crypto.randomBytes(12).toString('hex')}`;
          const insertedC = await client.query<{ id: string }>(
            `INSERT INTO containers (
               fleet_id,
               container_number,
               terminal,
               carrier,
               qr_token,
               assigned_driver_phone,
               status,
               lfd_at,
               bol_number,
               do_number,
               customs_hold,
               hold_notes
             )
             VALUES ($1, $2, $3, $4, $5, 'UNASSIGNED', 'READY_TO_PULL', $6::timestamptz, $7, $8, $9, $10)
             RETURNING id`,
            [
              doc.fleet_id,
              normalizedContainer,
              extracted.terminal ?? 'TBD',
              extracted.carrier ?? 'TBD',
              qrToken,
              extracted.lfdAt,
              extracted.bolNumber,
              extracted.doNumber,
              extracted.customsHold,
              extracted.holdNotes,
            ]
          );
          containerId = insertedC.rows[0].id;
        }
      }

      if (
        extracted.docType === 'CARRIER_INVOICE' &&
        containerId &&
        extracted.invoiceNumber &&
        extracted.billedAmountUsd != null
      ) {
        createdInvoiceId = await this.upsertCarrierInvoice(client, {
          fleetId: doc.fleet_id,
          containerId,
          attachmentUrl: doc.attachment_url,
          extracted,
        });
      }

      await client.query(
        `UPDATE inbound_documents
         SET doc_type = $1,
             confidence_score = $2,
             extracted_payload = $3::jsonb,
             extraction_status = $4,
             processed_at = NOW()
         WHERE id = $5`,
        [
          extracted.docType,
          extracted.confidenceScore,
          JSON.stringify(extracted),
          needsReview ? 'NEEDS_REVIEW' : 'EXTRACTED',
          documentId,
        ]
      );

      await client.query('COMMIT');

      if (createdInvoiceId) {
        await this.disputeQueue.add(
          'generate-osra-packet',
          { fleetId: doc.fleet_id, invoiceId: createdInvoiceId },
          { jobId: `dispute-${doc.fleet_id}-${createdInvoiceId}` }
        );
      }
    } catch (err) {
      await client.query('ROLLBACK');
      await client.query(
        `UPDATE inbound_documents
         SET extraction_status = 'FAILED',
             error_message = $2,
             processed_at = NOW()
         WHERE id = $1`,
        [documentId, err instanceof Error ? err.message : String(err)]
      );
      throw err;
    } finally {
      client.release();
    }
  }

  private async upsertCarrierInvoice(
    client: PoolClient,
    params: {
      fleetId: string;
      containerId: string;
      attachmentUrl: string;
      extracted: ExtractedDocFields;
    }
  ): Promise<string> {
    const { fleetId, containerId, attachmentUrl, extracted } = params;
    const invoiceNumber = extracted.invoiceNumber!;
    const billedAmountUsd = extracted.billedAmountUsd!;
    const chargeType = extracted.chargeType ?? 'DEMURRAGE';
    const billingParty = extracted.billingParty ?? extracted.carrier ?? 'UNKNOWN_CARRIER';
    const issuedAt = extracted.invoiceIssuedAt ?? new Date().toISOString();
    const lastChargeAt = extracted.lastChargeIncurredAt ?? issuedAt;

    const existingInv = await client.query<{ id: string }>(
      `SELECT id FROM carrier_invoices WHERE fleet_id = $1 AND invoice_number = $2 LIMIT 1`,
      [fleetId, invoiceNumber]
    );

    if ((existingInv.rowCount ?? 0) > 0) {
      return existingInv.rows[0].id;
    }

    const ins = await client.query<{ id: string }>(
      `INSERT INTO carrier_invoices (
         fleet_id,
         container_id,
         invoice_number,
         billing_party,
         charge_type,
         billed_amount_usd,
         invoice_issued_at,
         last_charge_incurred_at,
         billed_dates,
         invoice_metadata,
         source_pdf_url
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9::jsonb, $10::jsonb, $11)
       RETURNING id`,
      [
        fleetId,
        containerId,
        invoiceNumber,
        billingParty,
        chargeType,
        billedAmountUsd,
        issuedAt,
        lastChargeAt,
        JSON.stringify(extracted.billedDates ?? []),
        JSON.stringify(extracted.invoiceMetadata ?? {}),
        attachmentUrl,
      ]
    );

    return ins.rows[0].id;
  }
}
