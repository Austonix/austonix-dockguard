import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Pool } from 'pg';
import {
  ObjectStorageAdapter,
  OsraDisputePacketService,
} from '../services/disputePacket.service';

export const DISPUTE_QUEUE_NAME = 'dockguard-osra-disputes';

export interface GenerateDisputePacketJob {
  fleetId: string;
  invoiceId: string;
}

export function createDisputeQueue(
  connection: IORedis
): Queue<GenerateDisputePacketJob> {
  return new Queue<GenerateDisputePacketJob>(DISPUTE_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
    },
  });
}

export function startDisputePacketWorker(
  pool: Pool,
  connection: IORedis,
  storage: ObjectStorageAdapter
): Worker<GenerateDisputePacketJob> {
  const packetService = new OsraDisputePacketService(pool, storage);

  const worker = new Worker<GenerateDisputePacketJob>(
    DISPUTE_QUEUE_NAME,
    async (job) => {
      if (!job.data.fleetId?.trim() || !job.data.invoiceId?.trim()) {
        throw new Error('Dispute job requires explicit fleet and invoice identifiers.');
      }
      const result = await packetService.generatePacketForInvoice(
        job.data.invoiceId,
        job.data.fleetId
      );
      console.info(
        `[DockGuard OSRA-2022] Packet ready: packetId=${result.packetId} disputed=$${result.disputedAmountUsd} url=${result.packetPdfUrl}`
      );
      return result;
    },
    {
      connection,
      concurrency: 3,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(
      `[DockGuard OSRA-2022 Worker Failed] invoiceId=${job?.data.invoiceId}`,
      err
    );
  });

  return worker;
}
