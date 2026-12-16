import express, { Request, Response } from 'express';
import { Pool } from 'pg';
import IORedis from 'ioredis';
import { createGateRouter } from './routes/gate.routes';
import { createIngestionRouter } from './routes/ingestion.routes';
import { createDashboardRouter } from './routes/dashboard.routes';
import { createAgentsRouter } from './routes/agents.routes';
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

async function bootstrap() {
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
  const port = Number(process.env.PORT ?? 3000);
  const portTimezone = process.env.PORT_TIMEZONE ?? 'America/Chicago';

  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required.');
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 20,
  });

  const redisQueueClient = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const redisWorkerClient = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const { storage, extractor, sender } = createProductionAdapters();

  const ingestionQueue = createIngestionQueue(redisQueueClient);
  const alertsQueue = createAlertsQueue(redisQueueClient);
  const disputeQueue = createDisputeQueue(redisQueueClient);

  await scheduleMorningLfdDigest(alertsQueue, portTimezone);

  const ingestionWorker = startDocumentIngestionWorker(
    pool,
    redisWorkerClient,
    extractor,
    disputeQueue
  );
  const alertsWorker = startAlertsWorker(pool, redisWorkerClient, sender);
  const disputeWorker = startDisputePacketWorker(pool, redisWorkerClient, storage);

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  app.get('/health', async (_req: Request, res: Response) => {
    try {
      await pool.query('SELECT 1');
      await redisQueueClient.ping();
      res.status(200).json({ status: 'ok', service: 'austonix-dockguard' });
    } catch (err) {
      res.status(503).json({
        status: 'degraded',
        error: err instanceof Error ? err.message : 'Healthcheck failed',
      });
    }
  });

  app.use('/', createGateRouter(pool));
  app.use('/', createIngestionRouter(pool, storage, ingestionQueue));
  app.use('/', createDashboardRouter(pool));
  app.use('/', createAgentsRouter(pool, alertsQueue, disputeQueue));

  const server = app.listen(port, () => {
    console.log(`[Austonix DockGuard] API & workers running on port ${port}`);
  });

  const shutdown = async (signal: string) => {
    console.info(`[Austonix DockGuard] Received ${signal}, shutting down...`);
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
    await Promise.all([
      redisQueueClient.quit(),
      redisWorkerClient.quit(),
      pool.end(),
    ]);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  console.error('[Austonix DockGuard Fatal Startup Error]', err);
  process.exit(1);
});
