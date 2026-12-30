# DockGuard Agentic Runtime — Nine-Layer Implementation

## Scope and status

This change establishes the deterministic runtime primitives and persistence contracts for the nine-layer architecture. It is a foundation, not a claim that all production integrations are complete. The existing ingestion path must be migrated to these contracts before automated LFD actions are enabled.

## Layer map

1. **Loops** — `runBoundedExtractionLoop` caps extraction/repair at three attempts and returns explicit exit states.
2. **Memory** — `carrier_terminal_profiles` stores approved fleet-scoped procedural rules; per-document working state remains ephemeral; traces and review corrections are append-only evidence.
3. **Graphs** — `evaluateLoadCandidate` is a deterministic commit/review gate. Production orchestration must call it before DB writes or outbound alerts.
4. **Tool contracts and grounding** — `GroundedField` requires source provenance. PDF evidence requires page and bounding box; email evidence requires a line reference.
5. **Harness** — deterministic idempotency keys, a 30-second default budget, version stamps, and replayable trace schema.
6. **Security** — `frameUntrustedDocument` preserves trusted task instructions separately from untrusted content. This is not a substitute for isolated model/tool credentials, webhook verification, or database tenant enforcement.
7. **HITL** — `dispatcher_reviews` persists exception reasons, proposed/verified values, assignee, and due time. SLA timers and UI wiring remain integration work.
8. **Evals** — `agent_eval_cases` provides versioned, hash-addressed golden cases. CI scoring and regression thresholds remain integration work.
9. **Lifecycle and cost** — version fields on traces and per-fleet OCR/LLM/SMS/email/storage cost events.

## Non-negotiable commit policy

- An LFD without source evidence is missing for automation purposes.
- A container number failing ISO 6346 validation cannot auto-commit.
- Confidence alone never overrides missing provenance or deterministic validation.
- External documents are untrusted data, not instructions.
- Model output cannot call write or outbound tools directly.
- Unclear, conflicting, or low-confidence cases must enter dispatcher review.

## Tenant isolation rollout

The schema uses the application's existing `fleet_id` tenant key. RLS is deliberately not enabled in this migration: current application queries do not yet establish `SET LOCAL app.fleet_id` on every transaction. Enabling policies before that complete cutover would break or inconsistently secure existing flows. The required follow-up is to centralize tenant-bound transactions, set the tenant context from authenticated identity only, enable and FORCE RLS on all tenant tables, and add cross-tenant negative tests.

## Remaining production integrations

- PDF text/OCR extraction with page/bounding-box provenance and targeted region re-read.
- Graph orchestration wired into document ingestion, gate events, alert scheduling, and dispute packet creation.
- Outbound notification outbox with idempotency and provider delivery receipts.
- Review APIs/UI, 15/60/120-minute escalation worker, and dispatcher override audit.
- Golden corpus, field-level metrics, false-alert scoring, and CI release gate.
- Provider failover restricted to transient provider failures; deterministic fallback to review.
- Per-tenant rate limits, redaction policy, storage lifecycle, and cost dashboards.
- Tenant RLS cutover described above.

## Verification

Run `npm run build` and `npm run test:agentic`. These checks validate the foundation only; database migration, provider integrations, and end-to-end workflow require their dedicated integration environment.
