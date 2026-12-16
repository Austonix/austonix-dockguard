import { DocumentStorageAdapter } from './routes/ingestion.routes';
import { DocumentExtractorAdapter } from './services/documentIngestion.service';
import { NotificationSender } from './services/alerts.service';
import { ObjectStorageAdapter } from './services/disputePacket.service';

export function createProductionAdapters() {
  const storage: DocumentStorageAdapter & ObjectStorageAdapter = {
    async uploadFile(key, bytes, _mimeType) {
      // Connect S3 / R2 / GCS client here
      return `https://storage.dockguard.internal/${key}?size=${bytes.length}`;
    },
    async uploadPdf(key, bytes) {
      // Connect S3 / R2 / GCS PDF upload here
      return `https://storage.dockguard.internal/${key}?size=${bytes.byteLength}`;
    },
  };

  const extractor: DocumentExtractorAdapter = {
    async extractFromUrl(attachmentUrl, context) {
      // Connect OCR + structured LLM extraction pipeline here
      console.info('[Extractor] Processing document:', attachmentUrl, context.subject);
      return {
        docType: 'UNKNOWN',
        confidenceScore: 0,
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

  const sender: NotificationSender = {
    async sendSms(toPhone, body) {
      // Connect Twilio / Telnyx / SMPP SMS gateway here
      console.info(`[SMS -> ${toPhone}] ${body}`);
    },
    async sendEmail(toEmail, subject, body) {
      // Connect Postmark / SendGrid / SES client here
      console.info(`[Email -> ${toEmail}] ${subject}`);
    },
  };

  return { storage, extractor, sender };
}
