import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { DockGuardDashboardService } from '../services/dashboard.service';

export function createDashboardRouter(pool: Pool): Router {
  const router = Router();
  const dashboardService = new DockGuardDashboardService(pool);

  router.get('/api/fleets/:fleetId/dashboard', async (req: Request, res: Response) => {
    try {
      const fleetId = String(req.params.fleetId ?? '').trim();
      if (!fleetId) {
        res.status(400).json({ error: 'fleetId is required.' });
        return;
      }

      const data = await dashboardService.getFleetDashboard(fleetId, {
        terminal: typeof req.query.terminal === 'string' ? req.query.terminal : undefined,
        carrier: typeof req.query.carrier === 'string' ? req.query.carrier : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      });

      res.status(200).json(data);
    } catch (err) {
      console.error('[Dashboard API Error]', err);
      res.status(500).json({ error: 'Failed to load DockGuard dashboard.' });
    }
  });

  return router;
}
