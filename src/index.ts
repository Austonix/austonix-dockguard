import express, { Request, Response } from 'express';
import { Pool } from 'pg';
import IORedis from 'ioredis';
import { createGateRouter } from './routes/gate.routes';
import { createIngestionRouter } from './routes/ingestion.routes';
import { createDashboardRouter } from './routes/dashboard.routes';
import { createAgentsRouter } from './routes/agents.routes';
import { createIngestionQueue } from './workers/documentIngestion.worker';
import { createAlertsQueue } from './workers/alerts.worker';
import { createDisputeQueue } from './workers/disputePacket.worker';
import { createProductionAdapters } from './adapters';

async function bootstrapApi(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';
  const port = Number(process.env.PORT ?? 3000);

  if (!databaseUrl) throw new Error('DATABASE_URL environment variable is required.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port.');
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 20 });
  const redisQueueClient = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const { storage } = createProductionAdapters();
  const ingestionQueue = createIngestionQueue(redisQueueClient);
  const alertsQueue = createAlertsQueue(redisQueueClient);
  const disputeQueue = createDisputeQueue(redisQueueClient);

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  app.get('/health', async (_req: Request, res: Response) => {
    try {
      await pool.query('SELECT 1');
      await redisQueueClient.ping();
      res.status(200).json({ status: 'ok', service: 'austonix-dockguard-api' });
    } catch {
      res.status(503).json({ status: 'degraded', service: 'austonix-dockguard-api' });
    }
  });

  app.use('/', createGateRouter(pool));
  app.use('/', createIngestionRouter(pool, storage, ingestionQueue));
  app.use('/', createDashboardRouter(pool));
  app.use('/', createAgentsRouter(pool, alertsQueue, disputeQueue));

  const server = app.listen(port, () => {
    console.log(`[Austonix DockGuard API] Listening on port ${port}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[Austonix DockGuard API] Received ${signal}; draining HTTP and queue producers.`);

    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });

    await Promise.all([
      ingestionQueue.close(),
      alertsQueue.close(),
      disputeQueue.close(),
    ]);
    await Promise.all([redisQueueClient.quit(), pool.end()]);
    console.info('[Austonix DockGuard API] Shutdown complete.');
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').catch((error) => {
      console.error('[Austonix DockGuard API] Shutdown failed', error);
      process.exitCode = 1;
    });
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT').catch((error) => {
      console.error('[Austonix DockGuard API] Shutdown failed', error);
      process.exitCode = 1;
    });
  });
}

bootstrapApi().catch((error: unknown) => {
  console.error('[Austonix DockGuard API Fatal Startup Error]', error);
  process.exitCode = 1;
});
