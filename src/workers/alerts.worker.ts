import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Pool } from 'pg';
import { DockGuardAlertService, NotificationSender } from '../services/alerts.service';

export const ALERTS_QUEUE_NAME = 'dockguard-alerts';

export type AlertJobData =
  | { kind: 'MORNING_LFD_DIGEST'; digestDateIso?: string }
  | {
      kind: 'EMPTY_RETURN_REROUTE';
      fleetId: string;
      terminal: string;
      carrier: string;
      rerouteTerminal: string;
      rerouteInstructions: string;
      closureEpoch: string;
    };

export function createAlertsQueue(connection: IORedis): Queue<AlertJobData> {
  return new Queue<AlertJobData>(ALERTS_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 4,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
    },
  });
}

export async function scheduleMorningLfdDigest(
  queue: Queue<AlertJobData>,
  timezone = 'America/Chicago'
): Promise<void> {
  await queue.upsertJobScheduler(
    'daily-6am-lfd-digest',
    {
      pattern: '0 6 * * *',
      tz: timezone,
    },
    {
      name: 'morning-lfd-digest',
      data: { kind: 'MORNING_LFD_DIGEST' },
    }
  );
}

export function startAlertsWorker(
  pool: Pool,
  connection: IORedis,
  sender: NotificationSender
): Worker<AlertJobData> {
  const alertService = new DockGuardAlertService(pool, sender);

  const worker = new Worker<AlertJobData>(
    ALERTS_QUEUE_NAME,
    async (job) => {
      if (job.data.kind === 'MORNING_LFD_DIGEST') {
        const digestDateIso =
          job.data.digestDateIso ?? new Date().toISOString().slice(0, 10);
        await alertService.runMorningLfdDigest(digestDateIso);
        return;
      }

      if (job.data.kind === 'EMPTY_RETURN_REROUTE') {
        if (!job.data.fleetId?.trim()) {
          throw new Error('Reroute job is missing its required fleet context.');
        }
        await alertService.sendEmptyReturnRerouteAlerts({
          fleetId: job.data.fleetId,
          terminal: job.data.terminal,
          carrier: job.data.carrier,
          rerouteTerminal: job.data.rerouteTerminal,
          rerouteInstructions: job.data.rerouteInstructions,
          closureEpoch: job.data.closureEpoch,
        });
      }
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[DockGuard Alert Worker Failed] job=${job?.id} kind=${job?.data.kind}`, err);
  });

  return worker;
}
