import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';
import express from 'express';
import { Pool } from 'pg';
import IORedis from 'ioredis';
import { createGateRouter } from '../routes/gate.routes';
import { createIngestionRouter } from '../routes/ingestion.routes';
import { createDashboardRouter } from '../routes/dashboard.routes';
import { createAgentsRouter } from '../routes/agents.routes';
import {
  createIngestionQueue,
  startDocumentIngestionWorker,
} from '../workers/documentIngestion.worker';
import {
  createAlertsQueue,
  startAlertsWorker,
} from '../workers/alerts.worker';
import {
  createDisputeQueue,
  startDisputePacketWorker,
} from '../workers/disputePacket.worker';
import {
  DocumentExtractorAdapter,
  ExtractedDocFields,
} from '../services/documentIngestion.service';
import { NotificationSender } from '../services/alerts.service';
import { ObjectStorageAdapter, OsraDisputePacketService } from '../services/disputePacket.service';
import { AuthenticatedAgentRequest, createAgentAuthMiddleware, createFleetApiKey, createFleetWebhookCredential } from '../middleware/auth';
import { withFleetTransaction } from '../db/tenantTransaction';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

const TINY_PDF_BASE64 = Buffer.from(
  `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj
xref
0 4
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
trailer << /Size 4 /Root 1 0 R >>
startxref
190
%%EOF`,
  'utf8'
).toString('base64');

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8000,
  intervalMs = 150
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for async worker result.`);
}

function webhookHeaders(token: string, nonce = crypto.randomBytes(18).toString('base64url'), timestampSeconds = Math.floor(Date.now() / 1000)): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'X-DockGuard-Timestamp': String(timestampSeconds),
    'X-DockGuard-Nonce': nonce,
  };
}

test('Full DockGuard integration: Inbound Doc -> Gate Telemetry -> Alerts -> OSRA-2022 Packet -> Dashboard', async (t) => {
  assert.ok(DATABASE_URL, 'DATABASE_URL must be set for full integration tests.');

  const pool = new Pool({ connectionString: DATABASE_URL, max: 15 });
  const tenantContextPool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  const redisQueue = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
  const redisWorker = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });

  const sentSms: Array<{ to: string; body: string }> = [];
  const sentEmails: Array<{ to: string; subject: string; body: string }> = [];
  const uploadedObjects = new Map<string, { bytesLength: number; mimeType?: string }>();

  const storage: ObjectStorageAdapter & {
    uploadFile: (key: string, bytes: Buffer, mimeType: string) => Promise<string>;
  } = {
    async uploadFile(key, bytes, mimeType) {
      uploadedObjects.set(key, { bytesLength: bytes.length, mimeType });
      return `https://mock-storage.dockguard.local/${key}`;
    },
    async uploadPdf(key, bytes) {
      uploadedObjects.set(key, { bytesLength: bytes.byteLength, mimeType: 'application/pdf' });
      return `https://mock-storage.dockguard.local/${key}`;
    },
  };

  const sender: NotificationSender = {
    async sendSms(toPhone, body) {
      sentSms.push({ to: toPhone, body });
    },
    async sendEmail(toEmail, subject, body) {
      sentEmails.push({ to: toEmail, subject, body });
    },
  };

  const runId = crypto.randomBytes(4).toString('hex');
  const fleetSlug = `integ-fleet-${runId}`;
  const driverPhone = `+1713555${Math.floor(1000 + Math.random() * 8999)}`;
  const containerNumber = `CMAU${Math.floor(1000000 + Math.random() * 8999999)}`;
  const lfdSoon = new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString();

  const extractor: DocumentExtractorAdapter = {
    async extractFromUrl(_url, context) {
      const subj = context.subject ?? '';
      if (subj.includes('DO_CAPTURE')) {
        const fields: ExtractedDocFields = {
          docType: 'DELIVERY_ORDER',
          confidenceScore: 0.96,
          containerNumber,
          carrier: 'CMA CGM',
          terminal: 'Barbours Cut',
          lfdAt: lfdSoon,
          customsHold: false,
          holdNotes: null,
          bolNumber: `BOL-${runId}`,
          doNumber: `DO-${runId}`,
        };
        return fields;
      }

      if (subj.includes('CARRIER_INVOICE_OSRA')) {
        const lastChargeAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
        const issuedAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
        return {
          docType: 'CARRIER_INVOICE',
          confidenceScore: 0.98,
          containerNumber,
          carrier: 'CMA CGM',
          terminal: 'Barbours Cut',
          lfdAt: lfdSoon,
          customsHold: false,
          holdNotes: null,
          bolNumber: `BOL-${runId}`,
          doNumber: `DO-${runId}`,
          invoiceNumber: `INV-${runId}`,
          billingParty: 'CMA CGM America LLC',
          chargeType: 'DETENTION_PER_DIEM',
          billedAmountUsd: 1850,
          invoiceIssuedAt: issuedAt,
          lastChargeIncurredAt: lastChargeAt,
          billedDates: ['2026-11-04', '2026-11-05'],
          invoiceMetadata: {
            container_number: containerNumber,
            daily_rate: 250,
          },
        };
      }

      return {
        docType: 'UNKNOWN',
        confidenceScore: 0.2,
        containerNumber: null,
        carrier: null,
        terminal: null,
        lfdAt: null,
        customsHold: false,
        holdNotes: null,
        bolNumber: null,
        doNumber: null,
      };
    },
  };

  const ingestionQueue = createIngestionQueue(redisQueue);
  const alertsQueue = createAlertsQueue(redisQueue);
  const disputeQueue = createDisputeQueue(redisQueue);

  const ingestionWorker = startDocumentIngestionWorker(pool, redisWorker, extractor, disputeQueue);
  const alertsWorker = startAlertsWorker(pool, redisWorker, sender);
  const disputeWorker = startDisputePacketWorker(pool, redisWorker, storage);

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));
  app.use('/', createGateRouter(pool));
  app.use('/', createIngestionRouter(pool, storage, ingestionQueue));
  app.use('/', createDashboardRouter(pool));
  app.use('/', createAgentsRouter(pool, alertsQueue, disputeQueue));

  // Test-only identity echo to prove request body identity cannot override
  // the immutable server-resolved API-key context.
  app.post(
    '/__test/auth-context',
    createAgentAuthMiddleware(pool),
    (req: AuthenticatedAgentRequest, res) => {
      res.status(200).json({
        fleetId: req.agentAuth?.fleetId,
        actorId: req.agentAuth?.actorId,
        actorRole: req.agentAuth?.actorRole,
        permissions: req.agentAuth?.permissions,
      });
    }
  );

  const server = app.listen(0);
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let fleetId = '';
  let fleetBId = '';

  t.after(async () => {
    server.close();
    await Promise.all([
      ingestionWorker.close(),
      alertsWorker.close(),
      disputeWorker.close(),
    ]);
    await Promise.all([
      ingestionQueue.close(),
      alertsQueue.close(),
      disputeQueue.close(),
    ]);
    if (fleetId || fleetBId) {
      const fleetIds = [fleetId, fleetBId].filter(Boolean);
      await pool.query(`DELETE FROM alert_deliveries WHERE fleet_id = ANY($1::uuid[])`, [fleetIds]);
      await pool.query(`DELETE FROM fleets WHERE id = ANY($1::uuid[])`, [fleetIds]);
    }
    await pool.end();
    await tenantContextPool.end();
    await redisQueue.quit();
    await redisWorker.quit();
  });

  const fleetRes = await pool.query<{ id: string }>(
    `INSERT INTO fleets (slug, name, dispatcher_email, dispatcher_phone)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [fleetSlug, `Integration Drayage ${runId}`, `ops-${runId}@drayage.test`, '+17135550100']
  );
  fleetId = fleetRes.rows[0].id;

  await assert.rejects(
    withFleetTransaction(tenantContextPool, '', async () => undefined),
    /Authenticated fleet ID is required/
  );

  const committedTenant = await withFleetTransaction(
    tenantContextPool,
    fleetId,
    async (client) => {
      const result = await client.query<{ fleet_id: string }>(
        `SELECT current_setting('app.fleet_id', TRUE) AS fleet_id`
      );
      return result.rows[0]?.fleet_id;
    }
  );
  assert.equal(committedTenant, fleetId);

  // max: 1 forces this to be the same physical pooled PostgreSQL connection.
  // SET LOCAL must have been cleared by COMMIT before another tenant can use it.
  const afterCommitClient = await tenantContextPool.connect();
  try {
    const afterCommit = await afterCommitClient.query<{ fleet_id: string | null }>(
      `SELECT NULLIF(current_setting('app.fleet_id', TRUE), '') AS fleet_id`
    );
    assert.equal(afterCommit.rows[0]?.fleet_id, null);
  } finally {
    afterCommitClient.release();
  }

  await assert.rejects(
    withFleetTransaction(tenantContextPool, fleetId, async (client) => {
      const inRollback = await client.query<{ fleet_id: string }>(
        `SELECT current_setting('app.fleet_id', TRUE) AS fleet_id`
      );
      assert.equal(inRollback.rows[0]?.fleet_id, fleetId);
      throw new Error('intentional tenant transaction rollback');
    }),
    /intentional tenant transaction rollback/
  );

  const afterRollbackClient = await tenantContextPool.connect();
  try {
    const afterRollback = await afterRollbackClient.query<{ fleet_id: string | null }>(
      `SELECT NULLIF(current_setting('app.fleet_id', TRUE), '') AS fleet_id`
    );
    assert.equal(afterRollback.rows[0]?.fleet_id, null);
  } finally {
    afterRollbackClient.release();
  }

  const fleetBRes = await pool.query<{ id: string }>(
    `INSERT INTO fleets (slug, name, dispatcher_email, dispatcher_phone)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [`integ-fleet-b-${runId}`, `Integration Fleet B ${runId}`, `fleet-b-${runId}@drayage.test`, '+17135550101']
  );
  fleetBId = fleetBRes.rows[0].id;

  const inboundWebhook = await createFleetWebhookCredential(pool, {
    fleetId, purpose: 'INBOUND_EMAIL', label: `email-${runId}`,
  });
  const ussdWebhook = await createFleetWebhookCredential(pool, {
    fleetId, purpose: 'USSD', label: `ussd-${runId}`,
  });
  const qrWebhook = await createFleetWebhookCredential(pool, {
    fleetId, purpose: 'QR', label: `qr-${runId}`,
  });
  const expiredWebhook = await createFleetWebhookCredential(pool, {
    fleetId, purpose: 'INBOUND_EMAIL', label: `expired-${runId}`,
  });
  await pool.query(
    `UPDATE fleet_webhook_credentials SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
    [expiredWebhook.credentialId]
  );

  const revokedWebhook = await createFleetWebhookCredential(pool, {
    fleetId, purpose: 'INBOUND_EMAIL', label: `revoked-${runId}`,
  });
  await pool.query(
    `UPDATE fleet_webhook_credentials
     SET is_active = FALSE, revoked_at = NOW()
     WHERE id = $1`,
    [revokedWebhook.credentialId]
  );

  const dispatcherCredential = await createFleetApiKey(pool, {
    fleetId,
    actorId: `dispatcher:${runId}`,
    actorRole: 'DISPATCHER',
  });

  const identityProbe = await fetch(`${baseUrl}/__test/auth-context`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${dispatcherCredential.rawKey}`,
    },
    body: JSON.stringify({
      fleetId: fleetBId,
      actorId: 'forged-actor',
      actorRole: 'SYSTEM',
    }),
  });
  assert.equal(identityProbe.status, 200);
  const trustedIdentity = await identityProbe.json() as {
    fleetId: string;
    actorId: string;
    actorRole: string;
    permissions: string[];
  };
  assert.equal(trustedIdentity.fleetId, fleetId);
  assert.equal(trustedIdentity.actorId, `dispatcher:${runId}`);
  assert.equal(trustedIdentity.actorRole, 'DISPATCHER');
  assert.deepEqual(trustedIdentity.permissions.sort(), [
    'agents:execute',
    'dashboard:read',
    'documents:write',
    'gate-passes:manage',
  ]);

  const credentialUse = await pool.query<{ last_used_at: Date | null }>(
    `SELECT last_used_at FROM api_keys WHERE id = $1`,
    [dispatcherCredential.apiKeyId]
  );
  assert.ok(credentialUse.rows[0]?.last_used_at, 'successful authentication must record credential use');
  const driverCredential = await createFleetApiKey(pool, {
    fleetId,
    actorId: `driver:${runId}`,
    actorRole: 'DRIVER',
  });

  const unauthenticatedAgents = await fetch(`${baseUrl}/api/agents`);
  assert.equal(unauthenticatedAgents.status, 401);

  const driverAgents = await fetch(`${baseUrl}/api/agents`, {
    headers: { Authorization: `Bearer ${driverCredential.rawKey}` },
  });
  assert.equal(driverAgents.status, 403);

  const dispatcherAgents = await fetch(`${baseUrl}/api/agents`, {
    headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
  });
  assert.equal(dispatcherAgents.status, 200);
  const agentCatalog = await dispatcherAgents.json() as {
    agents: Array<{ id: string; name: string; systemPrompt?: string; tools: Array<{ name: string }> }>;
  };
  assert.ok(agentCatalog.agents.length > 0);
  assert.ok(agentCatalog.agents.every((agent) => agent.systemPrompt === undefined));
  assert.ok(agentCatalog.agents.every((agent) =>
    agent.tools.every((tool) => tool.name !== 'broadcast_empty_return_reroute')
  ));

  const closureProbe = `authz-disabled-${runId}`;
  const closureCountBefore = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM terminal_return_closures
     WHERE terminal = $1 AND carrier = 'TEST-CARRIER'`,
    [closureProbe]
  );
  const disabledBroadcast = await fetch(
    `${baseUrl}/api/agents/terminal-appointment-assistant/tools/broadcast_empty_return_reroute`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${dispatcherCredential.rawKey}`,
      },
      body: JSON.stringify({
        input: {
          terminal: closureProbe,
          carrier: 'TEST-CARRIER',
          rerouteTerminal: 'TEST-DESTINATION',
          rerouteInstructions: 'This action must not execute',
        },
      }),
    }
  );
  assert.equal(disabledBroadcast.status, 409);
  const closureCountAfter = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM terminal_return_closures
     WHERE terminal = $1 AND carrier = 'TEST-CARRIER'`,
    [closureProbe]
  );
  assert.equal(closureCountAfter.rows[0].count, closureCountBefore.rows[0].count);
  const expiredCredential = await createFleetApiKey(pool, {
    fleetId,
    actorId: `expired:${runId}`,
    actorRole: 'DISPATCHER',
  });
  const revokedCredential = await createFleetApiKey(pool, {
    fleetId,
    actorId: `revoked:${runId}`,
    actorRole: 'DISPATCHER',
  });
  await pool.query(
    `UPDATE api_keys SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
    [expiredCredential.apiKeyId]
  );
  await pool.query(
    `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1`,
    [revokedCredential.apiKeyId]
  );

  // No unauthenticated or cross-tenant request may create a database row,
  // object-storage object, or ingestion job.
  const unauthenticatedUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fleetId, pdfBase64: TINY_PDF_BASE64 }),
  });
  assert.equal(unauthenticatedUpload.status, 401);

  const unauthenticatedDashboard = await fetch(`${baseUrl}/api/fleets/${fleetId}/dashboard`);
  assert.equal(unauthenticatedDashboard.status, 401);

  const driverUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${driverCredential.rawKey}`,
    },
    body: JSON.stringify({ pdfBase64: TINY_PDF_BASE64 }),
  });
  assert.equal(driverUpload.status, 403);

  const expiredUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${expiredCredential.rawKey}`,
    },
    body: JSON.stringify({ pdfBase64: TINY_PDF_BASE64 }),
  });
  assert.equal(expiredUpload.status, 401);

  const revokedUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${revokedCredential.rawKey}`,
    },
    body: JSON.stringify({ pdfBase64: TINY_PDF_BASE64 }),
  });
  assert.equal(revokedUpload.status, 401);

  const spoofedFleetUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${dispatcherCredential.rawKey}`,
    },
    body: JSON.stringify({ fleetId: fleetBId, pdfBase64: TINY_PDF_BASE64 }),
  });
  assert.equal(spoofedFleetUpload.status, 403);

  const invalidPdfUpload = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${dispatcherCredential.rawKey}`,
    },
    body: JSON.stringify({ filename: 'not-a-pdf.txt', pdfBase64: Buffer.from('not a PDF').toString('base64') }),
  });
  assert.equal(invalidPdfUpload.status, 400);

  const noSideEffectCount = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM inbound_documents
     WHERE fleet_id = $1 AND channel = 'PDF_UPLOAD'`,
    [fleetId]
  );
  assert.equal(Number(noSideEffectCount.rows[0].count), 0);
  assert.equal(uploadedObjects.size, 0);
  assert.equal(await ingestionQueue.getWaitingCount(), 0);

  const emailPayload = {
    messageId: `msg-do-${runId}`,
    toAddress: `dispatch@${fleetSlug}.dockguard.ai`,
    fromEmail: 'broker@shipper.test',
    subject: `DO_CAPTURE ${containerNumber}`,
    pdfBase64: TINY_PDF_BASE64,
    filename: 'do.pdf',
  };

  const unauthenticatedEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(unauthenticatedEmail.status, 401);

  const expiredEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(expiredWebhook.rawToken) },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(expiredEmail.status, 401);

  const revokedEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(revokedWebhook.rawToken) },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(revokedEmail.status, 401);

  const staleEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...webhookHeaders(inboundWebhook.rawToken, crypto.randomBytes(18).toString('base64url'), Math.floor(Date.now() / 1000) - 600),
    },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(staleEmail.status, 401);

  const wrongPurposeEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(ussdWebhook.rawToken) },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(wrongPurposeEmail.status, 401);

  const crossFleetRecipientEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(inboundWebhook.rawToken) },
    body: JSON.stringify({
      ...emailPayload,
      toAddress: `dispatch@integ-fleet-b-${runId}.dockguard.ai`,
    }),
  });
  assert.equal(crossFleetRecipientEmail.status, 403);
  assert.equal(uploadedObjects.size, 0);

  const inboundHeaders = webhookHeaders(inboundWebhook.rawToken);
  const emailRes = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...inboundHeaders },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(emailRes.status, 202);
  const webhookUse = await pool.query<{ last_used_at: Date | null }>(
    `SELECT last_used_at FROM fleet_webhook_credentials WHERE id = $1`,
    [inboundWebhook.credentialId]
  );
  assert.ok(webhookUse.rows[0]?.last_used_at);

  const replayedEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...inboundHeaders },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(replayedEmail.status, 409);

  const redeliveredEmail = await fetch(`${baseUrl}/webhooks/inbound-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(inboundWebhook.rawToken) },
    body: JSON.stringify(emailPayload),
  });
  assert.equal(redeliveredEmail.status, 200);
  assert.equal((await redeliveredEmail.json() as { deduplicated: boolean }).deduplicated, true);

  const createdContainer = await waitFor(async () => {
    const r = await pool.query<{ id: string; qr_token: string; terminal: string }>(
      `SELECT id, qr_token, terminal FROM containers WHERE fleet_id = $1 AND container_number = $2`,
      [fleetId, containerNumber]
    );
    return r.rows[0] ?? null;
  });

  await pool.query(
    `UPDATE containers
     SET assigned_driver_phone = $1,
         is_empty_return = TRUE,
         daily_rate_usd = 250.00
     WHERE id = $2`,
    [driverPhone, createdContainer.id]
  );

  // Fleet B intentionally reuses Fleet A's driver phone. USSD must fail closed
  // rather than selecting an arbitrary tenant's container.
  const fleetBDriverPhone = `+1713555${Math.floor(1000 + Math.random() * 8999)}`;
  const fleetBContainerNumber = `FLEB${Math.floor(1000000 + Math.random() * 8999999)}`;
  const fleetBContainerRes = await pool.query<{ id: string }>(
    `INSERT INTO containers (
       fleet_id, container_number, terminal, carrier, qr_token,
       assigned_driver_phone, status, lfd_at, is_empty_return, daily_rate_usd
     ) VALUES ($1, $2, 'Barbours Cut', 'CMA CGM', $3, $4, 'PULLED', $5, TRUE, 250)
     RETURNING id`,
    [fleetBId, fleetBContainerNumber, `qr-fleet-b-${runId}`, driverPhone, lfdSoon]
  );
  const fleetBContainerId = fleetBContainerRes.rows[0].id;

  // The Fleet A webhook credential scopes driver lookup to Fleet A even
  // when the same phone is assigned in Fleet B.
  const fleetScopedUssd = await fetch(`${baseUrl}/webhooks/ussd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(ussdWebhook.rawToken) },
    body: JSON.stringify({
      sessionId: `ussd-scoped-${runId}`,
      phoneNumber: driverPhone,
      text: '1',
    }),
  });
  assert.equal(fleetScopedUssd.status, 200);
  assert.match(await fleetScopedUssd.text(), /^END Logged: Gate Arrival/);
  const fleetScopedEventCounts = await pool.query<{ fleet_a_count: string; fleet_b_count: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE fleet_id = $1)::text AS fleet_a_count,
       COUNT(*) FILTER (WHERE fleet_id = $2)::text AS fleet_b_count
     FROM gate_events
     WHERE driver_phone = $3 AND idempotency_key LIKE 'ussd:%'`,
    [fleetId, fleetBId, driverPhone]
  );
  assert.equal(Number(fleetScopedEventCounts.rows[0].fleet_a_count), 1);
  assert.equal(Number(fleetScopedEventCounts.rows[0].fleet_b_count), 0);

  await pool.query(
    `UPDATE containers SET assigned_driver_phone = $1 WHERE id = $2 AND fleet_id = $3`,
    [fleetBDriverPhone, fleetBContainerId, fleetBId]
  );

  const ussdRes = await fetch(`${baseUrl}/webhooks/ussd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(ussdWebhook.rawToken) },
    body: JSON.stringify({
      sessionId: `ussd-sess-${runId}`,
      phoneNumber: driverPhone,
      text: '1',
    }),
  });
  assert.equal(ussdRes.status, 200);
  assert.match(await ussdRes.text(), /^END Logged: Gate Arrival/);

  const crossFleetQr = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(qrWebhook.rawToken) },
    body: JSON.stringify({
      token: `qr-fleet-b-${runId}`,
      eventType: 'GATE_CLOSED_OR_REJECTED',
      idempotencyKey: `qr-cross-fleet-${runId}`,
    }),
  });
  assert.equal(crossFleetQr.status, 404);

  const qrHeaders = webhookHeaders(qrWebhook.rawToken);
  const qrPayload = {
    token: createdContainer.qr_token,
    fleetId: fleetBId,
    eventType: 'GATE_CLOSED_OR_REJECTED',
    gpsLat: 29.7592,
    gpsLng: -95.0124,
    photoUrl: 'https://mock-storage.dockguard.local/gate-closed.jpg',
    notes: 'Barbours Cut empty return lane closed',
    idempotencyKey: `qr-reject-${runId}`,
  };
  const qrRes = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...qrHeaders },
    body: JSON.stringify(qrPayload),
  });
  assert.equal(qrRes.status, 200);
  const qrJson = (await qrRes.json()) as { newStatus: string; eventId: string };
  assert.equal(qrJson.newStatus, 'GATE_REJECTED');
  const qrEventOwnership = await pool.query<{ fleet_id: string; container_id: string }>(
    `SELECT fleet_id, container_id FROM gate_events WHERE id = $1`,
    [qrJson.eventId]
  );
  assert.equal(qrEventOwnership.rows[0]?.fleet_id, fleetId);
  assert.equal(qrEventOwnership.rows[0]?.container_id, createdContainer.id);

  const replayedQr = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...qrHeaders },
    body: JSON.stringify(qrPayload),
  });
  assert.equal(replayedQr.status, 409);

  await pool.query(
    `UPDATE containers
     SET qr_token_expires_at = NOW() - INTERVAL '1 minute'
     WHERE id = $1 AND fleet_id = $2`,
    [createdContainer.id, fleetId]
  );
  const expiredPassUse = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(qrWebhook.rawToken) },
    body: JSON.stringify({ ...qrPayload, idempotencyKey: `qr-expired-${runId}` }),
  });
  assert.equal(expiredPassUse.status, 404);

  const crossFleetRotate = await fetch(
    `${baseUrl}/api/fleets/${fleetBId}/containers/${createdContainer.id}/qr-pass/rotate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
    }
  );
  assert.equal(crossFleetRotate.status, 404);

  const driverRotate = await fetch(
    `${baseUrl}/api/fleets/${fleetId}/containers/${createdContainer.id}/qr-pass/rotate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverCredential.rawKey}` },
    }
  );
  assert.equal(driverRotate.status, 403);

  const rotatePass = await fetch(
    `${baseUrl}/api/fleets/${fleetId}/containers/${createdContainer.id}/qr-pass/rotate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
    }
  );
  assert.equal(rotatePass.status, 200);
  const rotatedPass = await rotatePass.json() as { qrToken: string; expiresAt: string };
  assert.notEqual(rotatedPass.qrToken, createdContainer.qr_token);
  assert.ok(new Date(rotatedPass.expiresAt).getTime() > Date.now());

  const oldPassAfterRotate = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(qrWebhook.rawToken) },
    body: JSON.stringify({ ...qrPayload, idempotencyKey: `qr-old-after-rotate-${runId}` }),
  });
  assert.equal(oldPassAfterRotate.status, 404);

  const newPassEvent = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(qrWebhook.rawToken) },
    body: JSON.stringify({
      ...qrPayload,
      token: rotatedPass.qrToken,
      idempotencyKey: `qr-new-after-rotate-${runId}`,
    }),
  });
  assert.equal(newPassEvent.status, 200);

  const revokePass = await fetch(
    `${baseUrl}/api/fleets/${fleetId}/containers/${createdContainer.id}/qr-pass/revoke`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
    }
  );
  assert.equal(revokePass.status, 200);

  const revokedPassUse = await fetch(`${baseUrl}/api/gate-events/qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webhookHeaders(qrWebhook.rawToken) },
    body: JSON.stringify({
      ...qrPayload,
      token: rotatedPass.qrToken,
      idempotencyKey: `qr-revoked-${runId}`,
    }),
  });
  assert.equal(revokedPassUse.status, 404);

  await alertsQueue.add('morning-lfd-digest', {
    kind: 'MORNING_LFD_DIGEST',
    digestDateIso: `2026-12-15-${runId}`,
  });

  await alertsQueue.add('empty-return-reroute', {
    kind: 'EMPTY_RETURN_REROUTE',
    fleetId,
    terminal: 'Barbours Cut',
    carrier: 'CMA CGM',
    rerouteTerminal: 'Bayport Empty Yard',
    rerouteInstructions: 'Use Gate 4 with DockGuard pass',
    closureEpoch: `closure-${runId}`,
  });

  await waitFor(async () => {
    const r = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM alert_deliveries WHERE fleet_id = $1`,
      [fleetId]
    );
    return Number(r.rows[0].count) >= 2 ? true : null;
  });

  assert.ok(sentEmails.some((e) => e.to === `ops-${runId}@drayage.test`));
  assert.ok(sentSms.some((s) => s.to === driverPhone && s.body.includes('REROUTE ALERT')));

  const fleetBAfterReroute = await pool.query<{
    reroute_terminal: string | null;
    reroute_instructions: string | null;
  }>(
    `SELECT reroute_terminal, reroute_instructions
     FROM containers
     WHERE id = $1 AND fleet_id = $2`,
    [fleetBContainerId, fleetBId]
  );
  assert.equal(fleetBAfterReroute.rows[0]?.reroute_terminal, null);
  assert.equal(fleetBAfterReroute.rows[0]?.reroute_instructions, null);

  const fleetBRerouteDeliveries = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM alert_deliveries
     WHERE fleet_id = $1 AND alert_type = 'EMPTY_RETURN_REROUTE'`,
    [fleetBId]
  );
  assert.equal(Number(fleetBRerouteDeliveries.rows[0].count), 0);

  const fleetARerouteDeliveries = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM alert_deliveries
     WHERE fleet_id = $1 AND alert_type = 'EMPTY_RETURN_REROUTE'`,
    [fleetId]
  );
  assert.ok(Number(fleetARerouteDeliveries.rows[0].count) >= 1);

  const fleetBInvoiceRes = await pool.query<{ id: string }>(
    `INSERT INTO carrier_invoices (
       fleet_id, container_id, invoice_number, billing_party, charge_type,
       billed_amount_usd, invoice_issued_at, last_charge_incurred_at
     ) VALUES ($1, $2, $3, 'CMA CGM America LLC', 'DETENTION_PER_DIEM', 250, NOW(), NOW())
     RETURNING id`,
    [fleetBId, fleetBContainerId, `INV-FLEET-B-${runId}`]
  );
  const objectsBeforeCrossFleetDispute = uploadedObjects.size;
  const packetService = new OsraDisputePacketService(pool, storage);
  await assert.rejects(
    packetService.generatePacketForInvoice(fleetBInvoiceRes.rows[0].id, fleetId),
    /not found/i
  );
  assert.equal(
    uploadedObjects.size,
    objectsBeforeCrossFleetDispute,
    'cross-fleet dispute attempts must not write packet files'
  );
  const fleetBPacketCount = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM dispute_packets
     WHERE fleet_id = $1 AND invoice_id = $2`,
    [fleetBId, fleetBInvoiceRes.rows[0].id]
  );
  assert.equal(Number(fleetBPacketCount.rows[0].count), 0);

  const invUploadRes = await fetch(`${baseUrl}/api/documents/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${dispatcherCredential.rawKey}`,
    },
    body: JSON.stringify({
      filename: `CARRIER_INVOICE_OSRA_${runId}.pdf`,
      pdfBase64: TINY_PDF_BASE64,
    }),
  });
  assert.equal(invUploadRes.status, 202);

  const packetRow = await waitFor(async () => {
    const r = await pool.query<{
      id: string;
      status: string;
      disputed_amount_usd: string;
      packet_pdf_url: string | null;
      grounds: unknown[];
    }>(
      `SELECT id, status, disputed_amount_usd, packet_pdf_url, grounds
       FROM dispute_packets
       WHERE fleet_id = $1 AND container_id = $2`,
      [fleetId, createdContainer.id]
    );
    return r.rows[0]?.status === 'READY' ? r.rows[0] : null;
  });

  assert.equal(Number(packetRow.disputed_amount_usd), 1850);
  assert.ok(packetRow.packet_pdf_url);
  assert.ok(Array.isArray(packetRow.grounds) && packetRow.grounds.length >= 2);
  assert.ok(uploadedObjects.size >= 2);

  const dashRes = await fetch(`${baseUrl}/api/fleets/${fleetId}/dashboard`, {
    headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
  });
  assert.equal(dashRes.status, 200);

  const crossFleetDashboard = await fetch(`${baseUrl}/api/fleets/${fleetBId}/dashboard`, {
    headers: { Authorization: `Bearer ${dispatcherCredential.rawKey}` },
  });
  assert.equal(crossFleetDashboard.status, 404);
  const dashJson = (await dashRes.json()) as {
    summary: {
      activeContainers: number;
      gateRejectedContainers: number;
      totalDisputedUsd: number;
      pilotGuaranteeTargetUsd: number;
      pilotGuaranteeGapUsd: number;
    };
    disputes: Array<{ invoiceNumber: string; disputedAmountUsd: number }>;
  };

  assert.equal(dashJson.summary.activeContainers, 1);
  assert.equal(dashJson.summary.gateRejectedContainers, 1);
  assert.equal(dashJson.summary.totalDisputedUsd, 1850);
  assert.equal(dashJson.summary.pilotGuaranteeTargetUsd, 7500);
  assert.equal(dashJson.summary.pilotGuaranteeGapUsd, 5650);
  assert.equal(dashJson.disputes[0]?.invoiceNumber, `INV-${runId}`);
});
