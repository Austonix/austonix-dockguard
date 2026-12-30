# Nine-Layer Verification Matrix

## Purpose

This matrix distinguishes tests that execute today from controls that are only represented by schema or design notes. A passing test suite is not proof that an unimplemented production integration is secure.

## Automated checks

| Layer | Current executable surface | Verification | Status |
|---|---|---|---|
| 1. Loops | Bounded extraction/repair primitive | Success, retry cap, invalid limits, extraction exceptions, repair exceptions | Unit-tested |
| 2. Memory | Fleet-keyed profile and trace/evidence persistence schema | Migration application/repeatability, required objects, composite fleet-aware foreign keys, cross-fleet reference rejection and checksum-ledger verification | Schema and migration runner tested; runtime memory read/write and retention not implemented |
| 3. Graphs | Deterministic candidate gate | Supported document-type allowlist, source-text matching for container/BOL/LFD, required LFD for arrival notices, valid calendar dates, container check digit, confidence range, conflicting BOL values and review routing | Unit-tested at primitive level; not wired into ingestion/alerts |
| 4. Tool contracts and grounding | Evidence pointer validation | Email line, PDF page/bounds, verifier identity for API/override evidence | Unit-tested at primitive level; source authenticity/terminal adapter not implemented |
| 5. Harness | Idempotency and job budget helpers | Collision-safe key construction, budget boundary, abort signal | Unit-tested; provider cancellation and outbox integration not implemented |
| 6. Security | Untrusted-document framing | NUL removal, content cap, separation of task from document text | Unit-tested as framing only; not a prompt-injection defence, redaction system, or tenant isolation |
| 7. HITL | Dispatcher review persistence schema | Migration/table/constraint smoke checks | Schema smoke-tested; review API/UI, identity binding and SLA workers not implemented |
| 8. Evals | Versioned golden-case persistence schema | Migration/table smoke checks | Schema smoke-tested; evaluator, golden corpus, scoring thresholds and CI regression gate not implemented |
| 9. Lifecycle and cost | Version types and cost validation | Cost scope and numeric validation; schema smoke checks | Partially unit/schema-tested; provider failover, lifecycle automation and tenant cost reporting not implemented |

## CI gates

The pull-request CI workflow runs:
1. npm run test:agentic
2. npx tsc --noEmit -p tsconfig.json
3. npm run build

The Postgres/Redis integration workflow:
1. Creates a clean PostgreSQL 16 database and Redis 7 service.
2. Applies db/schema.sql.
3. Applies db/migrations/001_agentic_runtime.sql twice to verify repeatability.
4. Checks runtime persistence tables, tenant-scoped idempotency and fleet-aware composite constraints.
5. Attempts cross-fleet trace, evidence, review and cost-event references and requires foreign-key rejection.
6. Runs the checksum-tracked migration runner twice and verifies the schema_migrations ledger.
7. Runs the agentic unit tests and existing application integration suite.

## Release-blocking gaps

Do not enable automated LFD alerts or treat this foundation as production-ready until all of the following have dedicated integration and negative tests:

- Tenant context is derived from authenticated identity on every API and worker transaction; RLS and FORCE RLS are enabled for every tenant-owned table; cross-tenant reads/writes are denied.
- Audit/evidence records are append-only under the application's runtime DB role, with verified actor identity.
- The graph is wired into document ingestion, container/load reconciliation, gate events, alert scheduling and dispute packet generation.
- The outbound notification outbox is idempotent and tested against duplicate/replayed events and provider timeouts.
- Human review APIs/UI, authenticated overrides, 15/60/120-minute SLA escalation and audit history are exercised end to end.
- Golden evaluation cases measure field accuracy, provenance correctness, false-alert precision and escalation recall; regressions fail CI.
- Provider timeout/cancellation, bounded spend, failover and deterministic degradation are tested with controllable provider doubles.
- LFD parsing is validated against terminal-specific timezone and cutoff semantics, including daylight-saving transitions and conflicting source documents.

## Interpretation

A green CI run means the current executable foundation and migration smoke tests passed. It does not mean all nine layers are implemented end to end or that production release gates have been satisfied.
