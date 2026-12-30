# Austonix DockGuard

AI-powered Revenue Protection and FMC OSRA-2022 Dispute Recovery Platform for small-to-midsize intermodal and drayage trucking fleets (10–75 trucks) operating at major U.S. ports, starting with the Port of Houston (Barbours Cut and Bayport terminals).

## Features

- **Zero-app gate telemetry** via USSD (`*384*77#`) and dynamic QR passes
- **Automated document ingestion** from email (`dispatch@<fleet>.dockguard.ai`) and PDF upload
- **6:00 AM LFD Risk Radar** digests ranking containers within 48h of Last Free Day
- **Empty-return reroute alerts** when terminals close for specific carriers
- **OSRA-2022 dispute packet generation** (46 CFR §§ 541.5, 541.6, 541.7, 545.5)
- **LFD Risk Radar dashboard API** with pilot guarantee tracking ($7,500 ROI target)
- **Agent tool registry** for Demurrage Dispute Concierge, Terminal Appointment Assistant, and Load Status Navigator
- **Production adapters** for S3/R2 storage, LLM/rule extraction, Twilio SMS, Postmark email
- **Webhook + agent API key auth** with fleet tenant isolation

## Quick Start

```bash
# Prerequisites: PostgreSQL 14+, Redis 6+, Node.js 20+

cp .env.example .env
# Edit .env with DATABASE_URL, REDIS_URL, and optional production credentials

npm install
npm run db:migrate
npm run test:integration   # requires live Postgres + Redis
npm run dev
```

## Production adapters & auth

| Concern | Env / mechanism |
|---------|-----------------|
| Object storage | `S3_*` (S3 / R2 / MinIO SigV4 PUT). Falls back to internal pseudo-URLs when unset. |
| Document extraction | Rule-based subject/URL parser + optional `OPENAI_*` LLM JSON extraction |
| SMS | Twilio (`TWILIO_*`). Logs to console when unset. |
| Email | Postmark (`POSTMARK_*`). Logs to console when unset. |
| Webhook auth | `DOCKGUARD_WEBHOOK_SECRET` → Bearer or `X-DockGuard-Signature: sha256=<hmac>` on USSD / email / QR |
| Agent/API auth | `Authorization: Bearer dg_...` or `X-Api-Key` → active `api_keys` record (SHA-256 lookup). Fleet, actor and role are resolved from the credential record; callers cannot set them in request bodies. Credentials have role-bounded scopes, expiry and revocation. No bootstrap or body-fleet fallback is enabled. |

In production (`NODE_ENV=production`) webhook authentication is required even if the shared secret is missing (503). Agent routes always require a valid, unexpired, non-revoked API key with the required scope (401/403). Legacy API keys are backfilled with a maximum 90-day lifetime from their original creation date; rotate keys that are expired or lack the required scope. The current shared-secret webhook middleware is not yet a provider-specific signature/replay defense and does not itself bind provider identity to a fleet. Do not treat the current USSD, QR or inbound-email webhook paths as production-hardened until provider verification, fleet mapping and replay controls are implemented. USSD phone assignment fails closed when a number matches more than one active container. QR events inherit the fleet from the container that owns the token; a client-supplied fleet ID is never authoritative. Gate events persist fleet ownership and PostgreSQL composite foreign keys reject cross-fleet event/container relationships. Dispute jobs carry fleet identity and the invoice, container and packet must belong to the same fleet before evidence is collected or a PDF is written. Reroute jobs require one fleet ID and only update/notify containers in that fleet. The global terminal/carrier reroute broadcast agent tool has been removed until a separately authorized, fleet-by-fleet workflow exists.

## API Surface

| Method | Path | Description |
|--------|------|-------------|
| POST | `/webhooks/ussd` | Africa's Talking / Twilio-style USSD webhook for `*384*77#` |
| POST | `/api/gate-events/qr` | Record gate event from QR pass (GPS, photo, notes) |
| POST | `/webhooks/inbound-email` | Accept forwarded DO / BOL / invoice PDFs |
| POST | `/api/documents/upload` | Authenticated dispatcher-only base64 PDF upload (10 MB maximum) |
| GET | `/api/fleets/:fleetId/dashboard` | Authenticated fleet-scoped risk radar + disputes summary |
| GET | `/api/agents` | Authenticated agent catalog + tool schemas (agents:execute scope) |
| POST | `/api/agents/:agentId/tools/:toolName` | Execute a tenant-scoped agent tool (agents:execute scope) |
| GET | `/health` | Liveness / readiness |

## Pilot Commercial Model

- **60-day paid pilot**: $1,500 flat (up to 50 trucks, unlimited moves)
- **$7,500 ROI guarantee** tracked in the dashboard
- **Post-pilot tiers**: Starter ($950), Growth ($1,650 / $1,450 founding), Scale ($2,450)
- Optional 20% contingency on recovered historical carrier credits

## Architecture

```
Express API ──► PostgreSQL (containers, gate_events, invoices, disputes, api_keys)
     │
     └──► BullMQ / Redis
              ├── dockguard-doc-ingestion
              ├── dockguard-alerts (cron 0 6 * * * America/Chicago)
              └── dockguard-osra-disputes
```

## License

Proprietary — Austonix / DockGuard
