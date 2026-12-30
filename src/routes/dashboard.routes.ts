import { Router, Response } from 'express';
import { Pool } from 'pg';
import {
  AuthenticatedAgentRequest,
  createAgentAuthMiddleware,
  requirePermission,
} from '../middleware/auth';
import { DockGuardDashboardService } from '../services/dashboard.service';

export function createDashboardRouter(pool: Pool): Router {
  const router = Router();
  const dashboardService = new DockGuardDashboardService(pool);
  const agentAuth = createAgentAuthMiddleware(pool);

  router.get(
    '/api/fleets/:fleetId/dashboard',
    agentAuth,
    requirePermission('dashboard:read'),
    async (req: AuthenticatedAgentRequest, res: Response) => {
      try {
        const authenticatedFleetId = req.agentAuth?.fleetId;
        if (!authenticatedFleetId) {
          res.status(401).json({ error: 'Authentication required.' });
          return;
        }

        const requestedFleetId = String(req.params.fleetId ?? '').trim();
        if (!requestedFleetId || requestedFleetId.toLowerCase() !== authenticatedFleetId.toLowerCase()) {
          // Use the same response for unknown and foreign fleet IDs.
          res.status(404).json({ error: 'Dashboard not found.' });
          return;
        }

        const data = await dashboardService.getFleetDashboard(authenticatedFleetId, {
          terminal: typeof req.query.terminal === 'string' ? req.query.terminal : undefined,
          carrier: typeof req.query.carrier === 'string' ? req.query.carrier : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
        });

        res.status(200).json(data);
      } catch (err) {
        console.error(
          '[Dashboard API Error]',
          err instanceof Error ? err.message : 'Dashboard request failed'
        );
        res.status(500).json({ error: 'Failed to load DockGuard dashboard.' });
      }
    }
  );

  return router;
}
