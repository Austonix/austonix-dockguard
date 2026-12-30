import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { Queue } from 'bullmq';
import {
  createDockGuardAgentRegistry,
  DockGuardAgentId,
} from '../agents/dockguardAgentRegistry';
import {
  AuthenticatedAgentRequest,
  createAgentAuthMiddleware,
  requirePermission,
} from '../middleware/auth';
import { AlertJobData } from '../workers/alerts.worker';
import { GenerateDisputePacketJob } from '../workers/disputePacket.worker';

const DISABLED_TOOL_NAMES = new Set(['broadcast_empty_return_reroute']);

export function createAgentsRouter(
  pool: Pool,
  alertsQueue: Queue<AlertJobData>,
  disputeQueue: Queue<GenerateDisputePacketJob>
): Router {
  const router = Router();
  const registry = createDockGuardAgentRegistry({
    pool,
    alertsQueue,
    disputeQueue,
  });
  const agentAuth = createAgentAuthMiddleware(pool);

  // Agent metadata and tool manifests are private platform configuration.
  router.get('/api/agents', agentAuth, requirePermission('agents:execute'), (_req: Request, res: Response) => {
    const agents = Object.values(registry).map((agent) => ({
      id: agent.id,
      name: agent.name,
      tools: Object.values(agent.tools).filter((tool) => !DISABLED_TOOL_NAMES.has(tool.name)).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersSchema: tool.parametersSchema,
      })),
    }));

    res.status(200).json({ agents });
  });

  // Execute a scoped tool call for a specific DockGuard agent
  router.post(
    '/api/agents/:agentId/tools/:toolName',
    agentAuth,
    requirePermission('agents:execute'),
    async (req: AuthenticatedAgentRequest, res: Response) => {
      try {
        const agentId = String(req.params.agentId ?? '') as DockGuardAgentId;
        const toolName = String(req.params.toolName ?? '');
        if (DISABLED_TOOL_NAMES.has(toolName)) {
          res.status(409).json({
            error: 'This global reroute action is disabled until fleet-scoped fan-out and authorization are implemented.',
          });
          return;
        }
        const agent = registry[agentId];

        if (!agent) {
          res.status(404).json({ error: `Unknown agent: ${agentId}` });
          return;
        }

        const tool = agent.tools[toolName];
        if (!tool) {
          res.status(404).json({ error: `Unknown tool ${toolName} on agent ${agentId}` });
          return;
        }

        const auth = req.agentAuth;
        if (!auth?.fleetId) {
          res.status(401).json({ error: 'Unauthenticated agent request.' });
          return;
        }

        // Prefer authenticated fleetId; never trust model-supplied fleetId for tenant isolation
        const input = (req.body.input ?? {}) as Record<string, unknown>;

        const result = await tool.execute(
          {
            fleetId: auth.fleetId,
            actorId: auth.actorId,
            actorRole: auth.actorRole,
          },
          input
        );

        res.status(200).json({
          ok: true,
          agentId,
          toolName,
          fleetId: auth.fleetId,
          result,
        });
      } catch (err) {
        console.error('[DockGuard Agent Tool Error]', err);
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Agent tool execution failed.',
        });
      }
    }
  );

  return router;
}
