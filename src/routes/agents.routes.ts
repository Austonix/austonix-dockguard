import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { Queue } from 'bullmq';
import {
  AgentExecutionContext,
  createDockGuardAgentRegistry,
  DockGuardAgentId,
} from '../agents/dockguardAgentRegistry';
import { AlertJobData } from '../workers/alerts.worker';
import { GenerateDisputePacketJob } from '../workers/disputePacket.worker';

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

  // List available DockGuard agents and their JSON tool schemas
  router.get('/api/agents', (_req: Request, res: Response) => {
    const agents = Object.values(registry).map((agent) => ({
      id: agent.id,
      name: agent.name,
      systemPrompt: agent.systemPrompt,
      tools: Object.values(agent.tools).map((t) => ({
        name: t.name,
        description: t.description,
        parametersSchema: t.parametersSchema,
      })),
    }));

    res.status(200).json({ agents });
  });

  // Execute a scoped tool call for a specific DockGuard agent
  router.post(
    '/api/agents/:agentId/tools/:toolName',
    async (req: Request, res: Response) => {
      try {
        const agentId = String(req.params.agentId ?? '') as DockGuardAgentId;
        const toolName = String(req.params.toolName ?? '');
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

        const fleetId = String(req.body.fleetId ?? '').trim();
        const actorId = String(req.body.actorId ?? 'system').trim();
        const actorRole = (req.body.actorRole ??
          'DISPATCHER') as AgentExecutionContext['actorRole'];
        const input = (req.body.input ?? {}) as Record<string, unknown>;

        if (!fleetId) {
          res.status(400).json({ error: 'fleetId is required for tenant scoping.' });
          return;
        }

        const result = await tool.execute({ fleetId, actorId, actorRole }, input);
        res.status(200).json({ ok: true, agentId, toolName, result });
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
