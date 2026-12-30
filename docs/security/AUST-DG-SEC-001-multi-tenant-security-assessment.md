# AUST-DG-SEC-001 — Multi-Tenant Security Assessment & Remediation Specification

- Product: Austonix DockGuard
- Repository: Austonix/austonix-dockguard
- Baseline branch: main
- Baseline commit: `0a4423721f3f53c04fd5b48836ce385a3e928fc6`
- Specification revision: 1.0
- Assessment date: 2026-12-30
- Status: Proposed remediation contract; implementation and runtime verification pending
- Scope: Application-level tenant identity, authorization, database isolation, asynchronous execution, and negative security tests.

## 1. Purpose and release rule

This document defines the security contract for the existing `fleet_id` tenancy model. It is not evidence that any control is implemented. No production deployment, production migration, or customer-data onboarding is authorized by this document.

**P0 release rule:** production is NO-GO until all P0 acceptance tests pass in CI and the release review confirms that every data access path is tenant-scoped. RLS must not be enabled until transaction-local tenant context is consistently set on every relevant database transaction and verified against pooled-connection reuse.

## 2. Threat model and invariants

Threat actors include unauthenticated internet callers, authenticated users or API keys belonging to another fleet, compromised/over-permissioned integrations, malicious or replayed webhook payloads, forged queue payloads, and untrusted document contents.

Mandatory invariants:

1. A fleet identity is derived from verified authentication or a verified integration-to-fleet mapping. A client-supplied `fleetId`, URL parameter, model argument, document field, or queue payload cannot independently establish authority.
2. Every read, insert, update, delete, export, signed URL, notification recipient selection, and generated artifact is scoped to the authorized fleet or an explicitly approved global operational domain.
3. Related rows must have consistent ownership. A child record's fleet must match the fleet of its parent records.
4. Background jobs carry a minimal, validated tenant context and re-resolve authoritative ownership from the database before processing. Job data is not an authorization credential.
5. Database connection pooling must not leak tenant context between requests or jobs.
6. Webhook authentication identifies the provider/integration; a separate trusted mapping identifies the fleet and permitted operation.
7. Missing, invalid, ambiguous, or stale identity fails closed.
8. Secrets, raw API keys, document contents, signed URLs, and sensitive customer data must not be written to logs.
9. Tenant isolation applies to errors and metadata as well as successful response bodies; cross-tenant and nonexistent identifiers should not disclose existence.
10. Global terminal/carrier facts must be explicitly classified as global reference data. Fleet-specific instructions, alerts, and audit history remain tenant-scoped.

## 3. Baseline scope — affected routes

The following routes were inspected in the baseline commit. Middleware listed as absent means absent from the inspected route declaration; this is not a claim about external network controls.

| Route | Current boundary / issue | Required authorization |
|---|---|---|
| `POST /api/documents/upload` (`src/routes/ingestion.routes.ts`) | No agent/user auth middleware; trusts `req.body.fleetId`; performs dedupe, object upload, document insert and enqueue | Require authenticated principal with document-upload permission; derive fleet from auth context; reject or ignore client fleet ID; validate file before storage; tenant-scoped dedupe |
| `POST /webhooks/inbound-email` (`src/routes/ingestion.routes.ts`) | Shared webhook middleware; derives fleet from recipient slug; webhook secret is global and may be optional outside production | Verify provider signature over raw bytes; map verified recipient/tenant to fleet; restrict integration to document-ingest permission; validate recipient and content; tenant-scoped dedupe |
| `POST /webhooks/ussd` (`src/routes/gate.routes.ts`) | Shared webhook middleware; selects active container by phone number without fleet predicate | Verify provider signature; resolve phone to an active driver assignment and fleet; require exactly one authorized active assignment or return safe ambiguity; enforce event permissions |
| `POST /api/gate-events/qr` (`src/routes/gate.routes.ts`) | Shared webhook middleware; QR token lookup is global; token is bearer-like | Treat token as a scoped capability: high entropy, expiry/revocation, fleet/container binding, event restrictions, replay protection and rate limits; verify provider/device signature where applicable |
| `GET /api/fleets/:fleetId/dashboard` (`src/routes/dashboard.routes.ts`) | No auth middleware; fleet selected from URL | Authenticate and authorize dashboard read; derive fleet from principal; reject cross-fleet URL IDs; service accepts only authorized context |
| `GET /api/agents` (`src/routes/agents.routes.ts`) | Public registry listing includes prompts and tool schemas | Decide whether public discovery is intended; otherwise require authenticated tenant access; do not expose secrets or internal-only tools |
| `POST /api/agents/:agentId/tools/:toolName` (`src/routes/agents.routes.ts`) | Agent auth exists and uses authenticated fleetId in execution context; bootstrap and dev fallback require tightening; actorId/role may be body-derived | Validate API key state, fleet, actor and role; derive actor claims from trusted credential metadata; enforce per-tool RBAC/ABAC and tenant context; reject body-supplied identity overrides |

Health route `GET /health` is operational and should reveal only minimal health state. It must not expose database errors, connection strings, credentials, tenant data, or detailed infrastructure metadata.

## 4. Authentication and authorization boundary

### 4.1 Principal contract

Introduce/standardize an immutable request context populated only by trusted middleware:

- `fleetId`: authoritative fleet UUID resolved from credential/integration mapping.
- `actorId`: stable actor identifier from credential record or verified provider identity.
- `actorRole`: validated role from trusted storage, not request body.
- `permissions`: explicit action grants (e.g. `documents:write`, `dashboard:read`, `gate-events:write`, `disputes:generate`, `fleet:admin`).
- `credentialId`, `authMethod`, and correlation ID for audit, with secrets excluded.

No route/service should accept a free-form fleet ID as proof of authorization. Internal service methods may accept a branded/validated tenant context rather than a raw string.

### 4.2 API keys and bootstrap

- Database API-key lookup must verify active, unexpired, non-revoked credentials and any required scopes.
- Actor identity and role must come from the API-key row or linked principal, never `req.body.actorId` or `req.body.actorRole`.
- Bootstrap credentials must be disabled by default, narrowly scoped, separately audited, rotated, and unavailable to ordinary customer endpoints. If retained for break-glass, require an explicit deployment flag and least-privilege permission set.
- The development `body.fleetId` fallback must not be reachable in staging or production. Prefer removal; tests must prove production fails closed even if secrets are absent.
- Unknown roles must be rejected, not silently normalized to DISPATCHER.
- API-key creation/revocation must be fleet-admin authorized and audited.

### 4.3 Webhooks and field channels

A shared webhook secret alone does not identify a fleet. Verify provider signatures using the exact raw request bytes, timestamp/replay window and constant-time comparison. Map the verified provider account, endpoint, recipient or device to an allowed fleet. Do not trust arbitrary body fields, phone number, QR token, or recipient slug as tenant authentication. Apply per-integration scopes and rate limits.

## 5. Database query and service inventory

The inventory below names observed query families and the mandatory change. All listed queries must be covered by code review and automated tenant-isolation tests. Parameterization alone is not tenant isolation.

### 5.1 `src/routes/ingestion.routes.ts`

- Fleet slug lookup: `SELECT id FROM fleets WHERE slug = $1`. Only permitted for a verified inbound-email integration mapping; slug must not be an untrusted tenant selector.
- Dedupe: `inbound_documents WHERE idempotency_key = $1`. Scope with `fleet_id = $tenant`; use a composite unique key or ensure the idempotency key includes trusted fleet identity and enforce it in schema.
- Document insert: `INSERT inbound_documents (... fleet_id ...)`. Set fleet from authenticated/integration context.
- Object storage key: `inbound/<fleetId>/...`. Fleet segment must be server-derived; storage object ACL/policy and retrieval must also enforce tenant ownership.
- Upload route must not permit caller-controlled storage key, MIME type, file name path traversal, arbitrary URL fetch, oversized or malformed content.

### 5.2 `src/routes/gate.routes.ts` and `src/services/gateEvent.service.ts`

- USSD active container query currently filters `assigned_driver_phone = $1 AND status <> 'RETURNED'` globally. Resolve a verified driver-to-fleet assignment and include `fleet_id = $tenant`; reject multiple active matches.
- QR token query currently filters `qr_token = $1`. Verify token record with expiry/revocation and tenant/container scope; use a dedicated token table or equivalent auditable capability model.
- Gate service container lock and lookup currently use container ID alone. Resolve container by both `id` and `fleet_id` under transaction and row lock.
- Gate event insert currently uses `container_id` and global `idempotency_key`. Enforce ownership via verified container row and use tenant-aware unique idempotency semantics.
- Existing-event lookup by idempotency key must be tenant-scoped and must not return another fleet's event.
- Container status update must include fleet predicate or be constrained by a previously locked, verified tenant-owned row.
- Post-event side effects must receive validated tenant context; any future queue enqueue must use a tenant-scoped outbox/event record.

### 5.3 `src/services/dashboard.service.ts`

- Container query filters `c.fleet_id = $1`, but latest-event and rejection-count CTEs aggregate `gate_events` globally before joining. Ensure every joined child is ownership-consistent; preferably join through tenant-filtered container IDs or include fleet scope where schema supports it.
- Dispute query filters `dp.fleet_id = $1`, but joins invoice and container by ID only. Enforce `ci.fleet_id = dp.fleet_id` and `c.fleet_id = dp.fleet_id`, plus matching container/invoice relationships.
- Service must receive authorized tenant context, not a raw untrusted route parameter.
- Response must not contain other tenant IDs, phone numbers, object URLs, or details.

### 5.4 `src/services/documentIngestion.service.ts`

- Document lookup currently selects by `id = $1`; worker must first resolve job tenant and query `id = $documentId AND fleet_id = $tenant`.
- Container lookup already filters `fleet_id` and container number; preserve that predicate and enforce unique constraints.
- Container update currently uses `WHERE id = $8`; add fleet predicate or use a tenant-verified row lock.
- Invoice lookup already uses `fleet_id` and invoice number; preserve it and enforce unique constraint `(fleet_id, invoice_number)`.
- Invoice insert uses fleet from document row; verify container belongs to same fleet in the same transaction.
- Document extraction status update and failure update currently use document ID only; include fleet predicate and do not write failure details containing secrets or raw untrusted content.
- Job enqueue after commit currently contains only `invoiceId`; include tenant ID as routing metadata but re-resolve invoice ownership before execution.

### 5.5 `src/services/disputePacket.service.ts`

- Invoice/container join currently filters invoice ID only. Require `i.id = $invoiceId AND i.fleet_id = $tenant`, and enforce `c.fleet_id = i.fleet_id` and `c.id = i.container_id`.
- Gate events query by container ID must be tenant-constrained through a verified tenant-owned container.
- Terminal closure query is global by terminal/carrier. Apply the explicit ownership decision in Section 5.9: verified closure status may be shared as global reference fact, but reroute instructions, recipients, acknowledgements, overrides and resulting actions are fleet-scoped.
- Object key `disputes/<fleetId>/...` must use verified fleet identity; generated packet and retrieval must be tenant-authorized.
- Packet upsert must enforce invoice/container/fleet consistency and idempotent ownership. Do not allow an invoice ID from another fleet to overwrite or reveal a packet.
- The invoice/container lookup must require all of: invoice ID, authenticated fleet ID, container ID referenced by that invoice, and matching fleet IDs on both rows. A mismatch must abort before evidence collection, PDF generation, object storage or packet upsert.

### 5.6 `src/services/alerts.service.ts`

- Morning digest query joins containers to fleets and groups by fleet. Ensure every selected recipient and row comes from the same fleet; test no cross-fleet recipients.
- Reroute query currently selects all containers matching terminal/carrier, without tenant scope. This is an explicit global-broadcast behavior. It must be disabled until global-closure semantics are approved and tenant recipient targeting is proven. Otherwise require a tenant ID and filter by it.
- Container update currently uses `WHERE id = $3`; use verified tenant ownership and include fleet predicate.
- Alert-delivery idempotency is global by key. Define key namespace and ownership constraint; dedupe lookup/insertion must not allow one fleet to suppress another fleet's notification.
- Notification bodies and recipients must be derived from tenant-owned rows; no cross-fleet aggregation.

### 5.7 `src/middleware/auth.ts`

- API key lookup by `key_hash`: validate expiry/revocation/scopes and trusted role; avoid returning credential metadata across tenants.
- `last_used_at` update by key ID: ensure the key remains active and update is tied to verified key record.
- Bootstrap key: no caller-selected actor or role; narrowly scoped, feature-gated, audited.
- API-key creation insert: require fleet-admin authorization at caller boundary and validate fleet existence.
- Webhook auth: use raw-body signature verification, timestamp and replay protections, provider-to-fleet mapping.

### 5.8 `src/agents/dockguardAgentRegistry.ts`

- Dispute readiness: container, invoices, documents and packets already have fleet filters in several queries; event query by container ID must be constrained through the tenant-owned container.
- Queue dispute: invoice lookup uses `id AND fleet_id`; preserve and include tenant context in job payload.
- Appointment update: update uses fleet ID and container number; preserve and enforce row ownership.
- Global reroute broadcast: currently ignores `ctx` and inserts a global terminal closure, then enqueues global reroute job. Require explicit global-operator permission and audited global scope, or convert to fleet-scoped closure and job. Do not let ordinary tenant dispatcher broadcast across all fleets.
- Load status: container query is fleet-scoped; gate event query by container ID must also be tenant-scoped through verified container ownership.
- Agent tool schemas and model inputs are untrusted. Tenant identity must be supplied by execution context, not tool arguments.

## 5.9 Explicit terminal-closure and reroute ownership decision

The baseline `terminal_return_closures` table is a shared operational reference only for externally verified terminal/carrier closure facts. Its global fields are limited to the fact that a terminal/carrier return location is open or closed, the authoritative source/provenance, observation time, and effective/expiry time. It must not be used as a shared store for a fleet's reroute preference, dispatcher instruction, recipient, acknowledgement, override, or action history.

- **Global fact:** a terminal/carrier closure verified from an authoritative terminal/provider source may be read by all tenants as read-only reference data. Writes are restricted to a separately authenticated platform integration/operator with source provenance and audit history.
- **Tenant instruction:** reroute terminal, alternate return location, dispatcher notes, driver instructions, recipients, alert-delivery state and acknowledgements belong to the fleet. Store them in fleet-owned records (or the corresponding fleet-owned container fields) protected by fleet ownership constraints and RLS.
- **Alert fan-out:** a global closure event may trigger evaluation across fleets, but processing must partition by fleet. Each fleet's candidate containers, reroute instructions, recipient resolution, idempotency namespace and outbound messages are handled in an isolated tenant context. A Fleet A dispatcher or agent cannot create or modify a global closure or cause a cross-fleet broadcast.
- **Authorization:** only a dedicated platform-operator permission may publish or correct a global closure fact. Tenant dispatchers may create reroute instructions only for their own fleet. Global operator actions must be audited separately from tenant actions.
- **Fail-safe:** until the global fact source, write authority and tenant-partitioned fan-out are implemented and tested, disable the current all-fleet reroute path. Do not interpret an unverified closure as a global fact.

## 5.10 Dispute invoice/container ownership invariant

A dispute packet is valid only when the invoice, its referenced container, the packet and all selected evidence resolve to the same authenticated fleet. Enforce this at both service and database layers:

1. Resolve invoice using `id = $invoiceId AND fleet_id = $authenticatedFleetId`.
2. Resolve its container using `container.id = invoice.container_id AND container.fleet_id = invoice.fleet_id`; never independently trust a container ID from a job, model or request.
3. Create/update a packet only when `packet.fleet_id = invoice.fleet_id` and `packet.container_id = invoice.container_id`.
4. Add composite uniqueness/references (for example, unique `(fleet_id, id)` keys and composite foreign keys) so cross-fleet invoice/container/packet relationships are rejected even if an application predicate is omitted.
5. Collect gate events and documents only through the already verified tenant-owned container/invoice relationship.
6. Assert no side effects on mismatch: no PDF generation, object write, packet mutation, queue retry that drops tenant context, or disclosure of whether the foreign invoice exists.

## 6. Background job and worker inventory

| Queue / worker | Current payload | Required tenant boundary |
|---|---|---|
| `dockguard-doc-ingestion` — `src/workers/documentIngestion.worker.ts` | `{ documentId }` | Include validated fleet routing ID; load document by both IDs; verify all child writes; never trust payload fleet as sole authority |
| `dockguard-osra-disputes` — `src/workers/disputePacket.worker.ts` | `{ invoiceId }` | Include fleet routing ID; re-read invoice by ID + fleet; verify container and evidence ownership before generating or storing packet |
| `dockguard-alerts` — `src/workers/alerts.worker.ts`, morning digest | `{ kind, digestDateIso? }` | Enumerate fleets intentionally; process one fleet per isolated context; recipients and data restricted to that fleet |
| `dockguard-alerts` — empty-return reroute | terminal, carrier, reroute, closure epoch | Must be explicitly global-operator-authorized or tenant-scoped. No implicit all-fleet broadcast from tenant tool |
| Agent-triggered jobs | Created by agent registry | Queue producer must authorize tool and tenant; worker revalidates ownership; audit actor, permission and correlation ID |

Worker requirements:
- Validate payload schema, tenant identifier and job kind at entry.
- Re-resolve authoritative document/invoice/container ownership from PostgreSQL.
- Use a transaction wrapper that sets tenant context with `SET LOCAL` / `set_config(..., true)` after BEGIN, on the same client used for all queries.
- Never set session-level tenant state on pooled connections.
- Ensure transaction rollback and client release on every error path.
- Retries must be idempotent and tenant-keyed. Poison jobs must not bypass authorization on retry.
- Separate service credentials and permissions for ingestion, disputes and alerts where feasible.
- Logs and metrics include tenant-safe opaque identifiers, not document contents, API keys, phone numbers or signed URLs.

## 7. PostgreSQL isolation and integrity

1. Add/verify foreign keys and composite ownership constraints for fleet-owned relationships. Prefer composite keys/constraints such as `(fleet_id, id)` and composite references where appropriate so invoice, container, packet, document and alert rows cannot be cross-linked across fleets.
2. Inventory every fleet-owned table before enabling RLS. Expected candidates include `containers`, `inbound_documents`, `carrier_invoices`, `gate_events` (through container or explicit fleet ID), `dispute_packets`, `alert_deliveries`, `api_keys`, and any PR #2 agent runtime tables.
3. Enable RLS with both `USING` and `WITH CHECK` policies. Apply `FORCE ROW LEVEL SECURITY` where operationally compatible; ensure application role is not table owner, superuser or BYPASSRLS.
4. Set transaction-local tenant context only after authentication and on the exact transaction client. Missing context must deny access.
5. Background jobs must establish context independently for each job; test pool reuse across different fleets.
6. Global reference tables (e.g. terminal/carrier facts) must be explicitly classified, read-only to tenant roles where possible, and separated from tenant-specific operational instructions.
7. Migration must be additive, reviewed, backed up, and have a tested rollback/forward-recovery plan. No production migration is part of this specification.

## 8. Negative and positive security test matrix

Tests must use at least two fleets (A and B), two users/API keys with different roles, separate containers, invoices, documents, events, alerts and packets. Include a third unauthenticated actor.

| ID | Scenario | Expected result |
|---|---|---|
| AUTH-001 | Upload without credential | 401/403; no storage object, row or job |
| AUTH-002 | Fleet A credential submits body `fleetId=B` | Reject or ignore supplied field; all created data belongs to A |
| AUTH-003 | Fleet A requests Fleet B dashboard URL | 403/404 with no B data or existence leak |
| AUTH-004 | No API key and no bootstrap secret in production | Fail closed |
| AUTH-005 | Invalid, revoked, expired or wrong-scope key | 401/403 |
| AUTH-006 | Body attempts to set actorId/actorRole to SYSTEM | Trusted credential claims prevail; privilege escalation denied |
| AUTH-007 | Bootstrap key used on ordinary customer endpoint | Denied unless explicit scoped break-glass policy allows |
| WEB-001 | Missing/invalid webhook signature | 401/503; no database, storage or queue side effect |
| WEB-002 | Valid global webhook secret but unregistered fleet recipient | 403/404; no fleet selected |
| WEB-003 | Replay stale signed webhook | Rejected or deduplicated within configured replay window |
| WEB-004 | USSD phone assigned to multiple fleets/active containers | Fail closed; no arbitrary container selected |
| WEB-005 | USSD phone assigned to Fleet A attempts Fleet B event | Denied; no event or status update |
| WEB-006 | QR token from Fleet B submitted through Fleet A integration | Denied unless token capability explicitly authorizes that exact event and fleet |
| WEB-007 | Expired, revoked, reused or guessed QR token | Denied; audit event recorded without leaking token |
| DB-001 | Tenant A selects B document by ID | Zero rows / not found |
| DB-002 | Tenant A updates B container by ID | Zero rows; B unchanged |
| DB-003 | Invoice fleet A references container fleet B | Constraint or service transaction rejects |
| DB-004 | Dispute packet fleet A references B invoice/container | Constraint or service rejects |
| DB-005 | Dedupe key collision across fleets | No cross-tenant suppression or record disclosure |
| DB-006 | RLS query with missing tenant context | Zero rows / policy denial |
| DB-007 | Reuse pooled connection A then B | B cannot observe A context/data and vice versa |
| JOB-001 | Forge document job with B document ID and A tenant | Worker rejects; no extraction or writes |
| JOB-002 | Forge dispute job with B invoice ID and A tenant | Worker rejects; no PDF/object/packet |
| JOB-003 | Retry job after ownership changed or record revoked | Re-resolve and reject safely |
| JOB-004 | Fleet A triggers reroute | No Fleet B notification unless separately authorized global operation |
| JOB-005 | Morning digest processes multiple fleets | Each message contains only that fleet's containers and recipients |
| JOB-006 | Duplicate job delivery | Idempotent result within tenant; no duplicate external action |
| AGENT-001 | Agent tool input includes another fleetId | Ignored/rejected; authenticated context wins |
| AGENT-002 | Driver role invokes dispatcher-only update/broadcast | 403; no mutation or job |
| AGENT-003 | Agent requests B invoice packet under A key | Not found/denied; no queue item |
| AGENT-004 | Public agent registry exposes internal-only tool definitions | Denied or only explicitly approved public metadata returned |
| LOG-001 | Auth failure, storage failure, worker exception | No raw key, token, document content, phone or signed URL in logs |
| REG-001 | Valid Fleet A workflow upload → extraction → event → dispute | Works for A and remains invisible to B |
| REG-002 | Valid Fleet B workflow concurrently with A | Both complete without cross-tenant reads/writes or pooled-context bleed |

For each test capture request identity, expected status, observed status, database side-effect assertions, queue assertions, storage assertions and redacted logs. Tests must prove both denial and absence of side effects.

## 9. Implementation plan and acceptance gates

### Slice A — Identity and route protection
- Add typed authenticated tenant context and strict permission checks.
- Protect document upload and dashboard.
- Harden agent identity, bootstrap and role handling.
- Establish webhook provider-to-fleet mapping.
- Acceptance: AUTH and WEB tests pass; no request body or URL value can select a tenant.

### Slice B — Service and query isolation
- Scope every query and mutation listed in Section 5.
- Add ownership consistency checks and database constraints.
- Resolve global closure semantics and disable unsafe global broadcasts until authorized.
- Acceptance: DB and AGENT tests pass across two tenants.

### Slice C — Worker isolation
- Add tenant routing metadata and worker revalidation.
- Apply transaction-local tenant context and tenant-safe retry/idempotency.
- Acceptance: JOB tests pass, including pooled connection reuse and concurrent tenants.

### Slice D — RLS
- Add reviewed, versioned migration and RLS policies after all application paths set tenant context.
- Test with the actual least-privileged application DB role.
- Acceptance: DB-006/007 and full regression suite pass; migration recovery documented.

## 10. Evidence and definition of done

A security slice is complete only when it has:
- Reviewable commits on a dedicated feature branch and a PR against `main`.
- Automated test source and CI run URL with passing results.
- Before/after behavior evidence for every fixed finding.
- Database migration and rollback/forward-recovery documentation where relevant.
- Updated route, permission and data-flow inventory.
- Independent code review of tenant boundaries.
- No production deployment, paid resource creation, or production data access.

A created middleware, SQL policy, or test file is not proof of effective isolation.

## 11. Explicit non-goals and dependencies

- This document does not merge PR #1 or PR #2, alter their branches, or assume their proposed runtime contracts are complete.
- PR #2 introduces agent runtime persistence and explicitly defers RLS. Its schema and review threads must be reconciled before RLS inventory is finalized.
- PR #1 tenant-context contracts should be reused where compatible; do not introduce a second tenant identity model.
- No production environment, secret, deployment, database or customer data is changed.
- This document does not certify regulatory compliance or legal sufficiency of dispute packet content.

## 12. Baseline files inspected

- `src/index.ts`
- `src/middleware/auth.ts`
- `src/routes/ingestion.routes.ts`
- `src/routes/gate.routes.ts`
- `src/routes/dashboard.routes.ts`
- `src/routes/agents.routes.ts`
- `src/services/dashboard.service.ts`
- `src/services/gateEvent.service.ts`
- `src/services/documentIngestion.service.ts`
- `src/services/disputePacket.service.ts`
- `src/services/alerts.service.ts`
- `src/agents/dockguardAgentRegistry.ts`
- `src/workers/documentIngestion.worker.ts`
- `src/workers/disputePacket.worker.ts`
- `src/workers/alerts.worker.ts`
- Existing main-branch schema and package scripts (migration/test baseline)
- Open PR #1 and PR #2 descriptions and PR #2 review context

The file inventory is based on the baseline commit above. Any additional routes, tables, migrations or job producers introduced by open PRs or later commits must be added before implementation sign-off.
