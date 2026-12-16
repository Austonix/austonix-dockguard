import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Pool } from 'pg';
import {
  DocumentExtractorAdapter,
  DocumentIngestionService,
} from '../services/documentIngestion.service';
import { IngestDocumentJob } from '../routes/ingestion.routes';
import { GenerateDisputePacketJob } from './disputePacket.worker';

export const INGESTION_QUEUE_NAME = 'dockguard-doc-ingestion';

export function createIngestionQueue(
  connection: IORedis
): Queue<IngestDocumentJob> {
  return new Queue<IngestDocumentJob>(INGESTION_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
    },
  });
}

export function startDocumentIngestionWorker(
  pool: Pool,
  connection: IORedis,
  extractor: DocumentExtractorAdapter,
  disputeQueue: Queue<GenerateDisputePacketJob>
): Worker<IngestDocumentJob> {
  const service = new DocumentIngestionService(pool, extractor, disputeQueue);

  const worker = new Worker<IngestDocumentJob>(
    INGESTION_QUEUE_NAME,
    async (job) => {
      await service.processDocument(job.data.documentId);
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(
      `[DockGuard Ingestion Worker Failed] documentId=${job?.data.documentId}`,
      err
    );
  });

  return worker;
}
