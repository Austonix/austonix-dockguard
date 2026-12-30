import { Pool } from 'pg';
import IORedis from 'ioredis';
import {
  createIngestionQueue,
  startDocumentIngestionWorker,
} from './workers/documentIngestion.worker';
import {
  createAlertsQueue,
  scheduleMorningLfdDigest,
  startAlertsWorker,
} from './workers/alerts.worker';
import {
  createDisputeQueue,
  startDisputePacketWorker,
} from './workers/disputePacket.worker';
import { createProductionAdapters } from './adapters';

async function bootstrapWorkers(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';
  const portTimezone = process.env.PORT_TIMEZONE || 'America/Chicago';

  if (!databaseUrl) throw new Error('DATABASE_URL environment variable is required.');

  const pool = new Pool({ connectionString: databaseUrl, max: 20 });
  const redisQueueClient = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const redisWorkerClient = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const { storage, extractor, sender } = createProductionAdapters();
  const ingestionQueue = createIngestionQueue(redisQueueClient);
  const alertsQueue = createAlertsQueue(redisQueueClient);
  const disputeQueue = createDisputeQueue(redisQueueClient);
  let ingestionWorker: ReturnType<typeof startDocumentIngestionWorker> | undefined;
  let alertsWorker: ReturnType<typeof startAlertsWorker> | undefined;
  let disputeWorker: ReturnType<typeof startDisputePacketWorker> | undefined;

  try {
    // The scheduler has a single owner: the worker service, never the API.
    await scheduleMorningLfdDigest(alertsQueue, portTimezone);

    ingestionWorker = startDocumentIngestionWorker(
      pool,
      redisWorkerClient,
      extractor,
      disputeQueue
    );
    alertsWorker = startAlertsWorker(pool, redisWorkerClient, sender);
    disputeWorker = startDisputePacketWorker(pool, redisWorkerClient, storage);

    console.info(
      '[Austonix DockGuard Worker] Started document ingestion, alerts and OSRA dispute workers.'
    );

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.info(`[Austonix DockGuard Worker] Received ${signal}; draining workers.`);

      // Stop consuming first; close queues and shared connections afterwards.
      await Promise.all([
        ingestionWorker!.close(),
        alertsWorker!.close(),
        disputeWorker!.close(),
      ]);
      await Promise.all([
        ingestionQueue.close(),
        alertsQueue.close(),
        disputeQueue.close(),
      ]);
      await Promise.all([
        redisQueueClient.quit(),
        redisWorkerClient.quit(),
        pool.end(),
      ]);
      console.info('[Austonix DockGuard Worker] Shutdown complete.');
    };

    process.once('SIGTERM', () => {
      void shutdown('SIGTERM').catch((error) => {
        console.error('[Austonix DockGuard Worker] Shutdown failed', error);
        process.exitCode = 1;
      });
    });
    process.once('SIGINT', () => {
      void shutdown('SIGINT').catch((error) => {
        console.error('[Austonix DockGuard Worker] Shutdown failed', error);
        process.exitCode = 1;
      });
    });
  } catch (error) {
    await Promise.all([
      ingestionWorker?.close().catch(() => undefined) ?? Promise.resolve(),
      alertsWorker?.close().catch(() => undefined) ?? Promise.resolve(),
      disputeWorker?.close().catch(() => undefined) ?? Promise.resolve(),
    ]);
    await Promise.all([
      ingestionQueue.close().catch(() => undefined),
      alertsQueue.close().catch(() => undefined),
      disputeQueue.close().catch(() => undefined),
      redisQueueClient.quit().catch(() => undefined),
      redisWorkerClient.quit().catch(() => undefined),
      pool.end().catch(() => undefined),
    ]);
    throw error;
  }
}

bootstrapWorkers().catch((error: unknown) => {
  console.error('[Austonix DockGuard Worker Fatal Startup Error]', error);
  process.exitCode = 1;
});
