import crypto from 'node:crypto';
import { Router, Response } from 'express';
import { Pool } from 'pg';
import { Queue } from 'bullmq';
import { AuthenticatedAgentRequest, WebhookAuthenticatedRequest, createAgentAuthMiddleware, createWebhookAuthMiddleware, requirePermission } from '../middleware/auth';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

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
  const webhookAuth = createWebhookAuthMiddleware(pool, 'INBOUND_EMAIL');
  const agentAuth = createAgentAuthMiddleware(pool);

  router.post('/webhooks/inbound-email', webhookAuth, async (req: WebhookAuthenticatedRequest, res: Response) => {
    try {
      const messageId = String(req.body.messageId ?? '').trim();
      const toAddress = String(req.body.toAddress ?? '').trim().toLowerCase();
      const fromEmail = String(req.body.fromEmail ?? '').trim();
      const subject = String(req.body.subject ?? '').trim();
      const pdfBase64 = String(req.body.pdfBase64 ?? '').trim();
      const mimeType = String(req.body.mimeType ?? 'application/pdf').trim().toLowerCase();
      if (mimeType !== 'application/pdf') {
        res.status(400).json({ error: 'Only application/pdf documents are accepted.' });
        return;
      }

      const slugMatch = toAddress.match(/^dispatch@([a-z0-9-]+)\.dockguard\.ai$/i);
      if (!slugMatch || !pdfBase64) {
        res.status(400).json({
          error: 'Expected dispatch@<fleet>.dockguard.ai recipient and pdfBase64 payload.',
        });
        return;
      }

      const auth = req.webhookAuth;
      if (!auth?.fleetId || auth.purpose !== 'INBOUND_EMAIL') {
        res.status(401).json({ error: 'Authenticated fleet webhook context required.' });
        return;
      }

      // Recipient slug is a consistency check only. The webhook credential
      // determines the tenant and cannot be redirected by changing the body.
      const fleetRes = await pool.query<{ id: string; slug: string }>(
        `SELECT id, slug FROM fleets WHERE id = $1`,
        [auth.fleetId]
      );
      if (
        fleetRes.rowCount !== 1 ||
        fleetRes.rows[0].slug.toLowerCase() !== slugMatch[1].toLowerCase()
      ) {
        res.status(403).json({ error: 'Webhook recipient does not match its fleet credential.' });
        return;
      }

      const fleetId = auth.fleetId;
      const maxBase64Length = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;
      if (!BASE64_PATTERN.test(pdfBase64) || pdfBase64.length > maxBase64Length) {
        res.status(400).json({ error: 'A valid PDF within the 10 MB limit is required.' });
        return;
      }
      const fileBytes = Buffer.from(pdfBase64, 'base64');
      if (
        fileBytes.length === 0 ||
        fileBytes.length > MAX_UPLOAD_BYTES ||
        fileBytes.toString('base64') !== pdfBase64 ||
        fileBytes.subarray(0, 5).toString('ascii') !== '%PDF-'
      ) {
        res.status(400).json({ error: 'A valid PDF within the 10 MB limit is required.' });
        return;
      }
      const digest = crypto.createHash('sha256').update(fileBytes).digest('hex');
      const idempotencyKey = messageId
        ? `email:${fleetId}:${messageId}`
        : `sha256:${fleetId}:${digest}`;

      const existing = await pool.query<{ id: string; extraction_status: string }>(
        `SELECT id, extraction_status FROM inbound_documents WHERE idempotency_key = $1 AND fleet_id = $2`,
        [idempotencyKey, fleetId]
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
      const attachmentUrl = await storage.uploadFile(storageKey, fileBytes, 'application/pdf');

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
        [idempotencyKey, fleetId, fromEmail || null, subject || null, attachmentUrl, 'application/pdf']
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

  router.post(
    '/api/documents/upload',
    agentAuth,
    requirePermission('documents:write'),
    async (req: AuthenticatedAgentRequest, res: Response) => {
      try {
        const auth = req.agentAuth;
        if (!auth?.fleetId) {
          res.status(401).json({ error: 'Authentication required.' });
          return;
        }

        // A supplied fleet ID is never an authority source. Reject an explicit
        // cross-fleet mismatch rather than silently processing an ambiguous request.
        const requestedFleetId = typeof req.body?.fleetId === 'string'
          ? req.body.fleetId.trim()
          : '';
        if (requestedFleetId && requestedFleetId !== auth.fleetId) {
          res.status(403).json({ error: 'Requested fleet is not authorized.' });
          return;
        }

        const pdfBase64 = String(req.body?.pdfBase64 ?? '').trim();
        const maxBase64Length = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;
        if (
          !pdfBase64 ||
          pdfBase64.length > maxBase64Length ||
          !BASE64_PATTERN.test(pdfBase64)
        ) {
          res.status(400).json({ error: 'A valid PDF file within the 10 MB limit is required.' });
          return;
        }

        const fileBytes = Buffer.from(pdfBase64, 'base64');
        if (
          fileBytes.length === 0 ||
          fileBytes.length > MAX_UPLOAD_BYTES ||
          fileBytes.toString('base64') !== pdfBase64 ||
          fileBytes.subarray(0, 5).toString('ascii') !== '%PDF-'
        ) {
          res.status(400).json({ error: 'A valid PDF file within the 10 MB limit is required.' });
          return;
        }

        const suppliedFilename = String(req.body?.filename ?? 'document.pdf').trim();
        const filenamePart = suppliedFilename.split(/[\\/]/).pop() || 'document.pdf';
        let filename = filenamePart.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
        if (!filename || filename === '.' || filename === '..') filename = 'document.pdf';
        if (!filename.toLowerCase().endsWith('.pdf')) filename = `${filename}.pdf`;

        const fleetId = auth.fleetId;
        const digest = crypto.createHash('sha256').update(fileBytes).digest('hex');
        const idempotencyKey = `upload:${fleetId}:${digest}`;

        const existing = await pool.query<{ id: string; extraction_status: string }>(
          `SELECT id, extraction_status
           FROM inbound_documents
           WHERE idempotency_key = $1 AND fleet_id = $2`,
          [idempotencyKey, fleetId]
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

        const storageKey = `inbound/${fleetId}/${digest}-${filename}`;
        const attachmentUrl = await storage.uploadFile(storageKey, fileBytes, 'application/pdf');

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
           VALUES ($1, $2, 'PDF_UPLOAD', $3, $4, 'application/pdf', 'UNKNOWN', 'QUEUED')
           RETURNING id`,
          [idempotencyKey, fleetId, filename, attachmentUrl]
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
        console.error('[PDF Upload Error]', err instanceof Error ? err.message : 'Upload failed');
        res.status(500).json({ error: 'Failed to accept PDF upload.' });
      }
    }
  );

  return router;
}
