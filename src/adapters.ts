import crypto from 'node:crypto';
import { DocumentStorageAdapter } from './routes/ingestion.routes';
import {
  DocumentExtractorAdapter,
  ExtractedDocFields,
  DockGuardDocType,
} from './services/documentIngestion.service';
import { NotificationSender } from './services/alerts.service';
import { ObjectStorageAdapter } from './services/disputePacket.service';

function getStorageConfig() {
  return {
    endpoint: process.env.S3_ENDPOINT?.trim() ?? '',
    region: process.env.S3_REGION?.trim() ?? 'auto',
    bucket: process.env.S3_BUCKET?.trim() ?? '',
    accessKeyId: process.env.S3_ACCESS_KEY_ID?.trim() ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY?.trim() ?? '',
    publicBaseUrl: process.env.S3_PUBLIC_BASE_URL?.trim() ?? '',
  };
}

async function s3PutObject(
  key: string,
  bytes: Buffer,
  contentType: string
): Promise<string> {
  const cfg = getStorageConfig();
  if (!cfg.endpoint || !cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey) {
    return `https://storage.dockguard.internal/${key}?size=${bytes.length}`;
  }

  const url = new URL(
    `${cfg.endpoint.replace(/\/$/, '')}/${cfg.bucket}/${key
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`
  );
  const host = url.host;
  const amzDate = new Date()
    .toISOString()
    .replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = crypto.createHash('sha256').update(bytes).digest('hex');
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const kDate = crypto
    .createHmac('sha256', `AWS4${cfg.secretAccessKey}`)
    .update(dateStamp)
    .digest();
  const kRegion = crypto.createHmac('sha256', kDate).update(cfg.region).digest();
  const kService = crypto.createHmac('sha256', kRegion).update('s3').digest();
  const kSigning = crypto
    .createHmac('sha256', kService)
    .update('aws4_request')
    .digest();
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(url.toString(), {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      Host: host,
      'X-Amz-Content-Sha256': payloadHash,
      'X-Amz-Date': amzDate,
      Authorization: authorization,
    },
    body: new Uint8Array(bytes),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `S3 PUT failed (${response.status}) for key=${key}: ${body.slice(0, 300)}`
    );
  }

  if (cfg.publicBaseUrl) {
    return `${cfg.publicBaseUrl.replace(/\/$/, '')}/${key}`;
  }
  return url.toString();
}

function detectDocTypeFromContext(
  subject: string | null | undefined,
  url: string
): DockGuardDocType {
  const hay = `${subject ?? ''} ${url}`.toLowerCase();
  if (/invoice|demurrage|per[\s-]?diem|detention/.test(hay)) return 'CARRIER_INVOICE';
  if (/delivery[\s-]?order|\bdo\b/.test(hay)) return 'DELIVERY_ORDER';
  if (/bill[\s-]?of[\s-]?lading|\bbol\b/.test(hay)) return 'BILL_OF_LADING';
  if (/arrival[\s-]?notice/.test(hay)) return 'ARRIVAL_NOTICE';
  return 'UNKNOWN';
}

function extractContainerFromText(text: string): string | null {
  const match = text.toUpperCase().match(/\b([A-Z]{4}\d{7})\b/);
  return match ? match[1] : null;
}

function extractIsoDate(text: string): string | null {
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})(?:T[\d:.+Z-]*)?/);
  if (iso) return new Date(iso[1]).toISOString();
  const us = text.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})\b/);
  if (us) {
    const d = new Date(Number(us[3]), Number(us[1]) - 1, Number(us[2]));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

async function ruleBasedExtract(
  attachmentUrl: string,
  context: { subject?: string | null; mimeType: string }
): Promise<ExtractedDocFields> {
  const subject = context.subject ?? '';
  const docType = detectDocTypeFromContext(subject, attachmentUrl);
  const containerNumber = extractContainerFromText(subject);
  const lfdAt = extractIsoDate(subject);

  const carrierMatch = subject.match(
    /\b(MSC|MAERSK|CMA\s*CGM|HAPAG[\s-]?LLOYD|COSCO|ONE|EVERGREEN|ZIM|OOCL|YANG\s*MING)\b/i
  );
  const terminalMatch = subject.match(
    /\b(BARBOURS\s*CUT|BAYPORT|APM|TRAPAC|WBCT|YTI|PCT)\b/i
  );

  const invoiceMatch = subject.match(/\bINV[-\s]?([A-Z0-9-]+)\b/i);
  const amountMatch = subject.match(/\$\s?([\d,]+(?:\.\d{2})?)/);

  let confidenceScore = 0.35;
  if (containerNumber) confidenceScore += 0.25;
  if (docType !== 'UNKNOWN') confidenceScore += 0.2;
  if (lfdAt) confidenceScore += 0.1;
  if (carrierMatch) confidenceScore += 0.05;

  const fields: ExtractedDocFields = {
    docType,
    confidenceScore: Math.min(confidenceScore, 0.95),
    containerNumber,
    carrier: carrierMatch ? carrierMatch[1].toUpperCase().replace(/\s+/g, ' ') : null,
    terminal: terminalMatch
      ? terminalMatch[1].toUpperCase().replace(/\s+/g, ' ')
      : null,
    lfdAt,
    customsHold: /customs?\s*hold/i.test(subject),
    holdNotes: /customs?\s*hold/i.test(subject) ? 'Detected from subject line' : null,
    bolNumber: subject.match(/\bBOL[-\s]?([A-Z0-9-]+)\b/i)?.[1] ?? null,
    doNumber: subject.match(/\bDO[-\s]?([A-Z0-9-]+)\b/i)?.[1] ?? null,
  };

  if (docType === 'CARRIER_INVOICE') {
    fields.invoiceNumber = invoiceMatch?.[1] ?? null;
    fields.chargeType = /per[\s-]?diem|detention/i.test(subject)
      ? 'DETENTION_PER_DIEM'
      : 'DEMURRAGE';
    fields.billedAmountUsd = amountMatch
      ? Number(amountMatch[1].replace(/,/g, ''))
      : null;
    fields.invoiceIssuedAt = new Date().toISOString();
    fields.lastChargeIncurredAt = lfdAt ?? fields.invoiceIssuedAt;
    fields.billingParty = fields.carrier;
  }

  return fields;
}

async function llmExtract(
  attachmentUrl: string,
  context: { subject?: string | null; mimeType: string }
): Promise<ExtractedDocFields | null> {
  const apiKey = process.env.OPENAI_API_KEY?.trim() ?? '';
  const baseUrl = (
    process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1'
  ).replace(/\/$/, '');
  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';

  if (!apiKey) return null;

  const system = `You extract structured fields from drayage / ocean-carrier documents.
Return ONLY a JSON object with keys:
docType (DELIVERY_ORDER|BILL_OF_LADING|ARRIVAL_NOTICE|CARRIER_INVOICE|UNKNOWN),
confidenceScore (0-1), containerNumber, carrier, terminal, lfdAt (ISO-8601 or null),
customsHold (boolean), holdNotes, bolNumber, doNumber, invoiceNumber, billingParty,
chargeType (DEMURRAGE|DETENTION_PER_DIEM|null), billedAmountUsd (number|null),
invoiceIssuedAt, lastChargeIncurredAt, billedDates (string[]), invoiceMetadata (object).
Null out unknown fields.`;

  const user = `Attachment URL: ${attachmentUrl}
MIME: ${context.mimeType}
Email subject: ${context.subject ?? '(none)'}
Extract fields for DockGuard.`;

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });

    if (!response.ok) {
      console.warn('[Extractor LLM] HTTP', response.status);
      return null;
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return null;

    const parsed = JSON.parse(content) as ExtractedDocFields;
    if (!parsed.docType) parsed.docType = 'UNKNOWN';
    if (typeof parsed.confidenceScore !== 'number') parsed.confidenceScore = 0.5;
    return parsed;
  } catch (err) {
    console.warn('[Extractor LLM] failed, falling back to rules', err);
    return null;
  }
}

async function sendTwilioSms(toPhone: string, body: string): Promise<void> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() ?? '';
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '';
  const fromNumber = process.env.TWILIO_FROM_NUMBER?.trim() ?? '';

  if (!accountSid || !authToken || !fromNumber) {
    console.info(`[SMS stub -> ${toPhone}] ${body}`);
    return;
  }

  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const form = new URLSearchParams({
    To: toPhone,
    From: fromNumber,
    Body: body.slice(0, 1600),
  });

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    }
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Twilio SMS failed (${response.status}): ${text.slice(0, 300)}`);
  }
}

async function sendPostmarkEmail(
  toEmail: string,
  subject: string,
  body: string
): Promise<void> {
  const token = process.env.POSTMARK_SERVER_TOKEN?.trim() ?? '';
  const fromEmail =
    process.env.POSTMARK_FROM_EMAIL?.trim() || 'alerts@dockguard.ai';

  if (!token) {
    console.info(`[Email stub -> ${toEmail}] ${subject}`);
    return;
  }

  const response = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': token,
    },
    body: JSON.stringify({
      From: fromEmail,
      To: toEmail,
      Subject: subject,
      TextBody: body,
      MessageStream: 'outbound',
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Postmark email failed (${response.status}): ${text.slice(0, 300)}`
    );
  }
}

export function createProductionAdapters() {
  const storage: DocumentStorageAdapter & ObjectStorageAdapter = {
    async uploadFile(key, bytes, mimeType) {
      return s3PutObject(key, bytes, mimeType || 'application/octet-stream');
    },
    async uploadPdf(key, bytes) {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      return s3PutObject(key, buf, 'application/pdf');
    },
  };

  const extractor: DocumentExtractorAdapter = {
    async extractFromUrl(attachmentUrl, context) {
      console.info('[Extractor] Processing document:', attachmentUrl, context.subject);
      const llm = await llmExtract(attachmentUrl, context);
      if (llm) return llm;
      return ruleBasedExtract(attachmentUrl, context);
    },
  };

  const sender: NotificationSender = {
    async sendSms(toPhone, body) {
      await sendTwilioSms(toPhone, body);
    },
    async sendEmail(toEmail, subject, body) {
      await sendPostmarkEmail(toEmail, subject, body);
    },
  };

  return { storage, extractor, sender };
}
