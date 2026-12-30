# Austonix DockGuard Core — Loop, Harness, Memory & Graph Architecture

**Document ID:** AUST-DG-CORE-ARCH-002  
**Status:** Proposed implementation baseline  
**Version:** 0.1.0  
**Date:** 2026-12-30  
**Product:** Austonix DockGuard  
**Application:** Detention Recovery

## 1. Scope and product boundary

Austonix DockGuard is one multi-tenant platform. DockGuard Core supplies controlled orchestration capabilities; Detention Recovery is its first commercial application. The Loop, Harness, Memory and Graph capabilities are internal platform modules, not separate products or customer-facing applications.

This document defines the first implementation boundary for those capabilities against the current repository. It does not claim that a capability is implemented merely because its contract is described here.

The current repository uses TypeScript, Express, PostgreSQL and BullMQ. Its existing tenant identifier is `fleet_id`. The first implementation must preserve this working boundary and existing ingestion, gate-event, alert and dispute-packet flows. Do not introduce a second identity provider, a second tenant model or a graph database in this phase.

## 2. Architecture at a glance

```text
Detention Recovery UI / API
          |
Authentication + fleet-scoped actor context
          |
DockGuard Harness  <---- tool registry + policy + idempotency + audit
          |
Bounded Loop Engine <---- checkpoint store
     |        |       |
  Memory   Workflow  Decision/Planner port
  Service   Graph
     |        |
PostgreSQL: workflow state, memory, graph facts, audit, approvals
Private object storage: original evidence and generated claim packets
     |
Existing DockGuard tools / BullMQ workers / approved integrations
```

**Control ownership:** the workflow engine and Harness own state transitions, tool permissions, retries, idempotency, approval checks and audit. An LLM may propose a next action through a constrained planner interface; it does not own execution state or permissions and cannot invoke integrations outside the Harness.

## 3. Loop — bounded execution

### 3.1 Execution cycle

1. Load a tenant-scoped workflow checkpoint and validate its definition/version.
2. Retrieve only relevant memories and graph facts for the same fleet and subject.
3. Ask the deterministic workflow transition logic or constrained planner for one decision.
4. Validate the decision against the current graph node, tool manifest, permissions and execution budget.
5. Persist the step as `pending` with a deterministic idempotency key before performing an external side effect.
6. Execute through the Harness; record the result and audit event.
7. Persist the observation/checkpoint and move to the next graph node, complete, or escalate.
8. Stop at the maximum iteration count, deadline, retry/failure threshold, or any unresolved approval gate.

### 3.2 Hard limits

- Maximum iterations are explicitly set per workflow definition; initial default ceiling: **8**.
- Each run has an absolute deadline and a bounded per-step retry count; initial default: **2 retries** after the first attempt.
- Retry only classified transient failures. Never automatically retry an ambiguous external-delivery timeout until provider state has been reconciled.
- Every side-effecting step has a tenant-scoped idempotency key and payload fingerprint.
- A loop cannot raise its own budget, change its permissions, approve its own action or skip a required graph node.
- Exhaustion produces a visible `ESCALATED` or `FAILED` run with a durable reason; it does not silently restart.
- Resume requires the stored workflow version and current data versions to be compatible. Stale steps are re-evaluated, not blindly replayed.

### 3.3 Loop decisions

Only three decision forms are valid:
- `INVOKE_TOOL`: exactly one registered tool, validated input and target graph node.
- `COMPLETE`: the graph's terminal conditions have been satisfied and required evidence is present.
- `ESCALATE`: human review is required, the plan is invalid, or a budget/retry/data-integrity limit has been reached.

An LLM-generated narrative is not a valid tool instruction. Tool selection must resolve to a registered tool ID and validated argument schema.

## 4. Harness — execution control plane

The Harness is the only route from an agent or workflow to an application tool or external integration.

### 4.1 Required responsibilities

- **Agent registry:** stable agent ID, version, purpose, supported workflow nodes and registered tools.
- **Tool registry:** stable tool ID, input validator, output contract, risk class, allowed roles/scopes, idempotency behavior and timeout.
- **Tenant context:** authenticated `fleet_id`, actor ID and actor role are derived server-side. Client/model-supplied tenant identifiers are ignored.
- **Authorization:** deny by default; authorize the exact tool, actor, tenant, risk class and required approval. Role-only checks are insufficient for externally consequential operations.
- **Idempotency:** same tenant + key + same canonical payload returns the stored outcome; same key + different payload returns conflict.
- **Audit:** record actor, tool, resource, policy decision, workflow/run/step IDs, idempotency key hash, timestamps and outcome. Do not put API keys, raw document contents or full PHI in audit rows.
- **Timeout/retry:** tool-specific timeout and retry class; retries cannot bypass idempotency or approval.
- **Output validation:** validate tool output before it is added to loop context or memory.
- **Approval binding:** approval binds to one exact action, claim revision, packet hash and recipient. Material changes invalidate the approval.

### 4.2 Risk classes and approval policy

| Risk class | Examples | Initial policy |
|---|---|---|
| `READ` | Load status, gate history, recovery totals | Authenticated, fleet-scoped role/scope |
| `WRITE_INTERNAL` | Draft claim, attach evidence, update internal review state | Dispatcher permission; version check and audit |
| `EXTERNAL_EFFECT` | Send broker email, dispatch claim, SMS reroute | Explicit human approval bound to payload and recipient |
| `FINANCIAL` | Mark or reconcile received payment, alter claim amount | Deterministic validation plus authorised human review; immutable history |

The first phase must not grant a general-purpose LLM permission to send broker communications, change contractual terms or record a payment as received. Existing routes that bypass the Harness must be inventoried and placed behind equivalent controls before the pilot release gate.

### 4.3 Error contract

- `UNAUTHENTICATED`: no valid authenticated actor.
- `FORBIDDEN`: actor belongs to the tenant but lacks the exact permission.
- `TENANT_SCOPE_VIOLATION`: requested resource is outside the authenticated fleet; external responses should avoid leaking its existence.
- `APPROVAL_REQUIRED`: action is valid but lacks a matching unexpired approval.
- `IDEMPOTENCY_CONFLICT`: an idempotency key was reused with a different payload.
- `STALE_VERSION`: a claim, contract or workflow revision changed after planning.
- `INVALID_TOOL_INPUT`: tool input failed its registered schema.
- `BUDGET_EXHAUSTED`: loop/deadline/retry ceiling reached.

## 5. Memory — tenant-scoped operational knowledge

Memory supplements the authoritative business records; it does not replace them.

| Memory class | Purpose | Examples | Mutability |
|---|---|---|---|
| Working | Current run context and checkpoint | Active stop, current step, pending review | Versioned; scoped to a workflow run |
| Episodic | What happened and how it ended | Gate rejection, broker response, delivery outcome | Append-only events |
| Semantic | Approved facts | Verified carrier policy, approved terminal mapping, contract revision reference | Review-controlled; source required |
| Procedural | Validated operating method | Approved intake checklist, evidence review rules | Versioned; reviewer required |

### 5.1 Source and trust rules

- PostgreSQL business tables remain authoritative for loads, gate events, invoices, claim revisions, approvals, deliveries and payments.
- Original documents and generated claim packets remain in private object storage. Memory stores references, hashes and extracted/approved facts—not a substitute copy of evidence.
- Every semantic or procedural memory must record its source reference, source hash/version, author, reviewer/status and effective time.
- Contractual rates, free time, rounding, exclusions, notice deadlines and caps must come from an approved immutable contract revision. A model must never create or silently update these terms.
- Low-confidence extraction remains a proposal and cannot become trusted memory or calculation input without review.
- Memory retrieval must always include authenticated `fleet_id`; there is no cross-fleet global search endpoint.
- Working memory is not a hidden channel for bypassing a denied action. Retrieved content is untrusted data and cannot override tool policy.
- Retention, deletion and export behavior must follow the product's approved data-retention policy; no automatic indefinite retention is assumed.

### 5.2 Retrieval contract

A retrieval request includes the authenticated fleet, memory classes, subject/resource references, optional time range and bounded result count. Results return their source references and trust status. Unapproved memory may be displayed as a proposal but must not be treated as a verified fact by the calculator or dispatch workflow.

## 6. Graphs — process and operational relationships

Two distinct graph models are required.

### 6.1 Workflow graph

A versioned directed graph defines valid state transitions. The first Detention Recovery workflow is:

```text
INTAKE
  -> DOCUMENT_CAPTURE
  -> DOCUMENT_EXTRACTION
  -> CONTRACT_REVIEW
  -> LOAD_AND_STOP_CONFIRMATION
  -> DWELL_MONITORING
  -> EVIDENCE_REVIEW
  -> CLAIM_CALCULATION
  -> CLAIM_PACKET_GENERATION
  -> HUMAN_APPROVAL
  -> BROKER_DISPATCH
  -> BROKER_OUTCOME
  -> PAYMENT_RECONCILIATION
  -> COMPLETE
```

The graph must support explicit `REVIEW_REQUIRED`, `BLOCKED`, `RETRY_WAIT`, `ESCALATED` and `FAILED` states. Conditional edges must be deterministic and versioned. Missing or conflicting contract/evidence facts route to review; they must not be guessed.

### 6.2 Operational knowledge graph

The knowledge graph describes relationships across fleet-owned records, for example:

```text
Fleet -> Load -> Container -> Stop -> Terminal
                         |       |
                         |       +-> Gate Event -> Evidence Document
                         |
                         +-> Contract Revision
                         +-> Invoice -> Claim Revision -> Claim Packet
                                                   |          |
                                                   |          +-> Approval -> Delivery
                                                   +-> Payment(s)
```

Nodes and edges must include tenant ownership, stable resource references, provenance and timestamps. Do not store PHI or raw documents in graph properties where a protected record reference is sufficient.

### 6.3 Storage choice

Use PostgreSQL tables and indexed relationship queries in this release. A dedicated graph database is explicitly deferred until measured query complexity or workload justifies its operational cost. Workflow definitions remain code-defined and version-controlled; execution state is durable in PostgreSQL.

## 7. Additive persistence model

The first migration should be additive and reversible. Names below are logical contracts; final SQL must follow the repository's migration convention and be reviewed against the live schema before application.

| Table | Required fields / constraints |
|---|---|
| `workflow_runs` | id, fleet_id, workflow_id, workflow_version, status, current_node_id, context_json, iteration_count, max_iterations, deadline_at, idempotency_key, created_at, updated_at; unique (fleet_id, idempotency_key) |
| `workflow_steps` | id, fleet_id, run_id, node_id, step_version, status, input_hash, output_json, attempts, started_at, finished_at; unique (fleet_id, run_id, node_id, step_version) |
| `agent_memories` | id, fleet_id, memory_type, subject_type, subject_id, content_json, source_ref, source_hash, trust_status, author_id, reviewer_id, effective_at, expires_at, created_at |
| `knowledge_graph_nodes` | id, fleet_id, node_type, resource_type, resource_id, properties_json, source_ref, created_at, updated_at; unique (fleet_id, node_type, resource_type, resource_id) |
| `knowledge_graph_edges` | id, fleet_id, from_node_id, relation_type, to_node_id, source_ref, observed_at, created_at; unique (fleet_id, from_node_id, relation_type, to_node_id) |
| `agent_tool_audit` | id, fleet_id, run_id, step_id, actor_id, actor_role, agent_id, tool_id, risk_class, decision, resource_ref, idempotency_key_hash, outcome_code, created_at |
| `agent_approvals` | id, fleet_id, action_type, resource_ref, resource_version, payload_hash, recipient, approved_by, approved_at, expires_at, consumed_at, status |

Required indexes begin with `fleet_id` for all tenant-scoped tables. Foreign keys between new tables must include tenant ownership where feasible (composite `fleet_id` + ID constraints). All writes that change workflow state and append the corresponding audit/step record must occur in one database transaction. Audit and episodic records are append-only by application policy and database permissions.

This migration must not rewrite or drop existing fleet, container, gate-event, invoice, dispute-packet or inbound-document records. A backfill of graph nodes is a separate, idempotent job and must be verified before use.

## 8. Deterministic Detention Recovery rules

- Physical dwell and contractual eligible time are separate values.
- Calculate from timestamped source events and the approved contract revision only.
- Apply contractual free time, then approved rounding/increment rules, rates and caps in the documented order.
- Persist input references, intermediate values, policy/contract revision and rounding result.
- Conflicting or missing terms, ambiguous time zones/DST offsets, unsupported exclusions or incomplete evidence block approval.
- Financial calculations use integer cents (or exact decimal arithmetic at the boundary); never use an LLM's free-form arithmetic as the source of truth.
- Human approval binds to the exact claim revision, packet hash and confirmed recipient. A later mutation requires a new revision and new approval.

## 9. Implementation sequence

1. **Contracts and boundary:** add typed contracts and this architecture baseline; keep the current API behavior unchanged.
2. **Harness:** implement tool manifests, deny-by-default policies, tenant context, idempotency, audit and approval binding. Inventory every existing route/tool that can cause a write or external effect.
3. **Memory:** add additive PostgreSQL persistence and fleet-scoped retrieval. Start with episodic workflow facts and approved contract references; defer embeddings/vector search until retrieval quality requires it.
4. **Graphs:** add code-defined workflow graph and PostgreSQL relationship store. Validate graph shape/version at startup and reject unknown nodes/edges.
5. **Loop:** add durable checkpoints and bounded execution over the graph through the Harness only.
6. **Vertical proof:** run one synthetic detention case from intake through claim packet and human approval. Exercise retry, replay, restart, tenant isolation and stale approval.
7. **Staging gate:** deploy to a separate staging environment and run the acceptance suite before any production release or live carrier data.

## 10. Release gates

A release is blocked unless all of the following are demonstrated in a deployed test environment:

- Two fleets cannot read, mutate, export or retrieve each other's workflow, memory, graph, evidence or audit records, even when IDs are known.
- Every tool is registered, validated and authorised; denied tool calls create an auditable denial without executing the tool.
- Loops respect iteration, deadline and retry limits; interrupted work resumes from durable checkpoints without duplicate side effects.
- Replays return the original outcome for the same idempotency key and payload; altered payloads conflict.
- External dispatch cannot occur without approval for the exact claim revision, packet hash and recipient.
- Any change to claim inputs, packet or recipient invalidates the previous approval.
- Unapproved extraction or memory cannot influence a claim calculation.
- Contract calculations are deterministic and traceable to source documents and approved terms.
- Graph transitions reject impossible or out-of-order states.
- A complete synthetic detention claim is traceable from source evidence to broker outcome and payment reconciliation (when a payment fixture exists).
- CI typecheck/build/unit tests and deployed staging acceptance tests pass.

## 11. Explicitly deferred

Do not add a separate graph database, unrestricted autonomous agent framework, open-ended self-modifying workflows, autonomous broker negotiation, broad telematics ingestion, a replacement EHR/ERP, or additional accessorial products in this phase. The first objective is one secure, deterministic and auditable detention-recovery workflow that reduces an operator's real recurring revenue leakage.
