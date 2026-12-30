/**
 * Stable domain contracts for DockGuard Core.
 *
 * These types define the seams between the Loop, Harness, Memory and Graph
 * modules. They intentionally contain no provider SDK or framework types.
 * Runtime adapters must enforce these contracts; TypeScript types alone are
 * not an authorization boundary.
 */

export type DockGuardActorRole = 'DISPATCHER' | 'DRIVER' | 'SYSTEM';

export interface TenantActorContext {
  /** Derived from authenticated server-side credentials, never request input. */
  fleetId: string;
  actorId: string;
  actorRole: DockGuardActorRole;
  requestId?: string;
}

export type ToolRiskClass =
  | 'READ'
  | 'WRITE_INTERNAL'
  | 'EXTERNAL_EFFECT'
  | 'FINANCIAL';

export interface ToolPermissionManifest {
  toolId: string;
  agentId: string;
  riskClass: ToolRiskClass;
  allowedRoles: readonly DockGuardActorRole[];
  requiredScopes: readonly string[];
  requiresHumanApproval: boolean;
  timeoutMs: number;
  idempotent: boolean;
  version: string;
}

export interface LoopExecutionBudget {
  maxIterations: number;
  maxRetriesPerStep: number;
  deadlineAt: string;
}

export type LoopDecision =
  | {
      kind: 'INVOKE_TOOL';
      toolId: string;
      graphNodeId: string;
      input: Record<string, unknown>;
      rationaleCode: string;
    }
  | {
      kind: 'COMPLETE';
      rationaleCode: string;
    }
  | {
      kind: 'ESCALATE';
      reasonCode: string;
      summary: string;
    };

export type ToolExecutionStatus =
  | 'SUCCEEDED'
  | 'BLOCKED'
  | 'APPROVAL_REQUIRED'
  | 'RETRYABLE_FAILURE'
  | 'PERMANENT_FAILURE';

export interface ToolExecutionOutcome {
  status: ToolExecutionStatus;
  output?: unknown;
  auditEventId: string;
  errorCode?: string;
  retryAfterMs?: number;
}

export interface HumanApprovalBinding {
  approvalId: string;
  actionType: string;
  resourceRef: string;
  resourceVersion: number;
  payloadHash: string;
  recipient?: string;
  approvedBy: string;
  expiresAt: string;
}

export interface WorkflowCheckpoint {
  runId: string;
  fleetId: string;
  workflowId: string;
  workflowVersion: string;
  status:
    | 'PENDING'
    | 'RUNNING'
    | 'RETRY_WAIT'
    | 'REVIEW_REQUIRED'
    | 'ESCALATED'
    | 'COMPLETE'
    | 'FAILED';
  currentNodeId: string;
  iterationCount: number;
  budget: LoopExecutionBudget;
  context: Record<string, unknown>;
  lastOutcome?: ToolExecutionOutcome;
  updatedAt: string;
}

export type MemoryClass = 'WORKING' | 'EPISODIC' | 'SEMANTIC' | 'PROCEDURAL';

export type MemoryTrustStatus = 'PROPOSED' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

export interface MemorySourceReference {
  resourceType: string;
  resourceId: string;
  contentHash?: string;
  page?: number;
}

export interface DockGuardMemoryRecord {
  id: string;
  fleetId: string;
  memoryClass: MemoryClass;
  subjectType: string;
  subjectId: string;
  content: Record<string, unknown>;
  source?: MemorySourceReference;
  trustStatus: MemoryTrustStatus;
  authorId: string;
  reviewerId?: string;
  effectiveAt?: string;
  expiresAt?: string;
  createdAt: string;
}

export interface MemoryQuery {
  /** Must be copied from TenantActorContext by the trusted service. */
  fleetId: string;
  memoryClasses: readonly MemoryClass[];
  subjectType?: string;
  subjectId?: string;
  asOf?: string;
  limit: number;
}

export interface WorkflowGraphNode {
  id: string;
  kind: 'ACTION' | 'DECISION' | 'HUMAN_REVIEW' | 'TERMINAL';
  toolId?: string;
  requiredEvidence?: readonly string[];
}

export interface WorkflowGraphEdge {
  from: string;
  to: string;
  conditionCode?: string;
}

export interface WorkflowGraphDefinition {
  workflowId: string;
  version: string;
  entryNodeId: string;
  nodes: readonly WorkflowGraphNode[];
  edges: readonly WorkflowGraphEdge[];
}

export interface KnowledgeGraphNode {
  id: string;
  fleetId: string;
  nodeType: string;
  resourceType: string;
  resourceId: string;
  properties: Record<string, unknown>;
  source?: MemorySourceReference;
  observedAt: string;
}

export interface KnowledgeGraphEdge {
  id: string;
  fleetId: string;
  fromNodeId: string;
  relationType: string;
  toNodeId: string;
  source?: MemorySourceReference;
  observedAt: string;
}

/** Persistence and execution ports implemented by database/provider adapters. */
export interface WorkflowCheckpointStore {
  load(fleetId: string, runId: string): Promise<WorkflowCheckpoint | null>;
  save(checkpoint: WorkflowCheckpoint, expectedUpdatedAt?: string): Promise<void>;
}

export interface MemoryStore {
  retrieve(query: MemoryQuery): Promise<readonly DockGuardMemoryRecord[]>;
  append(
    context: TenantActorContext,
    record: Omit<DockGuardMemoryRecord, 'id' | 'fleetId' | 'authorId' | 'createdAt'>
  ): Promise<DockGuardMemoryRecord>;
}

export interface WorkflowGraphPort {
  getDefinition(workflowId: string, version: string): WorkflowGraphDefinition;
  nextNodes(
    definition: WorkflowGraphDefinition,
    currentNodeId: string,
    conditionCodes?: readonly string[]
  ): readonly WorkflowGraphNode[];
}

export interface DockGuardHarnessPort {
  execute(input: {
    context: TenantActorContext;
    toolId: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    approval?: HumanApprovalBinding;
  }): Promise<ToolExecutionOutcome>;
}

export interface LoopPlannerPort {
  decide(input: {
    checkpoint: WorkflowCheckpoint;
    memories: readonly DockGuardMemoryRecord[];
    allowedNextNodes: readonly WorkflowGraphNode[];
  }): Promise<LoopDecision>;
}
