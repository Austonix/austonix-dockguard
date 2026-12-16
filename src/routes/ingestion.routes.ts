import crypto from 'node:crypto';
import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { Queue } from 'bullmq';
import { createWebhookAuthMiddleware } from '../middleware/auth';

export interface DocumentStorageAdapter {
  uploadFile(key: string, bytes: Buffer, mimeType: string): Promise<string>;
}

export interface IngestDocumentJob {
  documentId: string;
}

export function createIngestionRouter(
  pool: Pool,
  storage: DocumentStorageAdapter,
  ingestQueue: Queue<IngestDocumentJob>
): Router {
  const router = Router();
  const webhookAuth = createWebhookAuthMiddleware();

  router.post('/webhooks/inbound-email', webhookAuth, async (req: Request, res: Response) => {
    try {
      const messageId = String(req.body.messageId ?? '').trim();
      const toAddress = String(req.body.toAddress ?? '').trim().toLowerCase();
      const fromEmail = String(req.body.fromEmail ?? '').trim();
      const subject = String(req.body.subject ?? '').trim();
      const pdfBase64 = String(req.body.pdfBase64 ?? '').trim();
      const mimeType = String(req.body.mimeType ?? 'application/pdf').trim();

      const slugMatch = toAddress.match(/^dispatch@([a-z0-9-]+)\.dockguard\.ai$/i);
      if (!slugMatch || !pdfBase64) {
        res.status(400).json({
          error: 'Expected dispatch@<fleet>.dockguard.ai recipient and pdfBase64 payload.',
        });
        return;
      }

      const fleetSlug = slugMatch[1].toLowerCase();
      const fleetRes = await pool.query<{ id: string }>(
        `SELECT id FROM fleets WHERE slug = $1`,
        [fleetSlug]
      );

      if (fleetRes.rowCount === 0) {
        res.status(404).json({ error: `Unknown fleet slug: ${fleetSlug}` });
        return;
      }

      const fleetId = fleetRes.rows[0].id;
      const fileBytes = Buffer.from(pdfBase64, 'base64');
      const digest = crypto.createHash('sha256').update(fileBytes).digest('hex');
      const idempotencyKey = messageId
        ? `email:${fleetId}:${messageId}`
        : `sha256:${fleetId}:${digest}`;

      const existing = await pool.query<{ id: string; extraction_status: string }>(
        `SELECT id, extraction_status FROM inbound_documents WHERE idempotency_key = $1`,
        [idempotencyKey]
      );

      if ((existing.rowCount ?? 0) > 0) {
        res.status(200).json({
          ok: true,
          deduplicated: true,
          documentId: existing.rows[0].id,
          status: existing.rows[0].extraction_status,
        });
        return;
      }

      const storageKey = `inbound/${fleetId}/${digest}.pdf`;
      const attachmentUrl = await storage.uploadFile(storageKey, fileBytes, mimeType);

      const docRes = await pool.query<{ id: string }>(
        `INSERT INTO inbound_documents (
           idempotency_key,
           fleet_id,
           channel,
           sender_email,
           subject,
           attachment_url,
           mime_type,
           doc_type,
           extraction_status
         )
         VALUES ($1, $2, 'EMAIL_FORWARD', $3, $4, $5, $6, 'UNKNOWN', 'QUEUED')
         RETURNING id`,
        [idempotencyKey, fleetId, fromEmail || null, subject || null, attachmentUrl, mimeType]
      );

      const documentId = docRes.rows[0].id;

      await ingestQueue.add(
        'extract-document',
        { documentId },
        { jobId: `ingest-${documentId}` }
      );

      res.status(202).json({
        ok: true,
        deduplicated: false,
        documentId,
        status: 'QUEUED',
      });
    } catch (err) {
      console.error('[Inbound Email Webhook Error]', err);
      res.status(500).json({ error: 'Failed to accept inbound document.' });
    }
  });

  router.post('/api/documents/upload', async (req: Request, res: Response) => {
    try {
      const fleetId = String(req.body.fleetId ?? '').trim();
      const filename = String(req.body.filename ?? 'document.pdf').trim();
      const pdfBase64 = String(req.body.pdfBase64 ?? '').trim();
      const mimeType = String(req.body.mimeType ?? 'application/pdf').trim();

      if (!fleetId || !pdfBase64) {
        res.status(400).json({ error: 'fleetId and pdfBase64 are required.' });
        return;
      }

      const fileBytes = Buffer.from(pdfBase64, 'base64');
      const digest = crypto.createHash('sha256').update(fileBytes).digest('hex');
      const idempotencyKey = `upload:${fleetId}:${digest}`;

      const existing = await pool.query<{ id: string; extraction_status: string }>(
        `SELECT id, extraction_status FROM inbound_documents WHERE idempotency_key = $1`,
        [idempotencyKey]
      );

      if ((existing.rowCount ?? 0) > 0) {
        res.status(200).json({
          ok: true,
          deduplicated: true,
          documentId: existing.rows[0].id,
          status: existing.rows[0].extraction_status,
        });
        return;
      }

      const storageKey = `inbound/${fleetId}/${digest}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const attachmentUrl = await storage.uploadFile(storageKey, fileBytes, mimeType);

      const docRes = await pool.query<{ id: string }>(
        `INSERT INTO inbound_documents (
           idempotency_key,
           fleet_id,
           channel,
           subject,
           attachment_url,
           mime_type,
           doc_type,
           extraction_status
         )
         VALUES ($1, $2, 'PDF_UPLOAD', $3, $4, $5, 'UNKNOWN', 'QUEUED')
         RETURNING id`,
        [idempotencyKey, fleetId, filename, attachmentUrl, mimeType]
      );

      const documentId = docRes.rows[0].id;
      await ingestQueue.add('extract-document', { documentId }, { jobId: `ingest-${documentId}` });

      res.status(202).json({
        ok: true,
        deduplicated: false,
        documentId,
        status: 'QUEUED',
      });
    } catch (err) {
      console.error('[PDF Upload Error]', err);
      res.status(500).json({ error: 'Failed to accept PDF upload.' });
    }
  });

  return router;
}
