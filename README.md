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
# Provision one credential per fleet and webhook purpose; copy the token once.
npm run db:webhook-credential -- --fleet <slug> --purpose INBOUND_EMAIL --label email-primary
# Revoke when rotating or retiring a webhook token.
npm run db:webhook-revoke -- --credential-id <uuid>
npm run test:integration   # requires live Postgres + Redis
npm run test:architecture # verify process responsibilities
npm run dev               # terminal 1: HTTP API only
npm run dev:worker        # terminal 2: queue workers + LFD scheduler
```

## Production adapters & auth

| Concern | Env / mechanism |
|---------|-----------------|
| Object storage | `S3_*` (S3 / R2 / MinIO SigV4 PUT). Falls back to internal pseudo-URLs when unset. |
| Document extraction | Rule-based subject/URL parser + optional `OPENAI_*` LLM JSON extraction |
| SMS | Twilio (`TWILIO_*`). Logs to console when unset. |
| Email | Postmark (`POSTMARK_*`). Logs to console when unset. |
| Webhook auth | Per-fleet, purpose-bound bearer tokens stored as hashes; every request includes a five-minute timestamp window and one-use nonce. Provision/revoke with the database CLI commands below. |
| Agent/API auth | `Authorization: Bearer dg_...` or `X-Api-Key` → active `api_keys` record (SHA-256 lookup). Fleet, actor and role are resolved from the credential record; callers cannot set them in request bodies. Credentials have role-bounded scopes, expiry and revocation. No bootstrap or body-fleet fallback is enabled. |

USSD, QR and inbound-email routes require a per-fleet credential whose purpose is bound to that route. Each request must send `Authorization: Bearer <token>`, `X-DockGuard-Timestamp` (Unix seconds, within five minutes) and a fresh `X-DockGuard-Nonce`; a nonce can be accepted only once during its retention window. Tokens are stored as hashes, expire within 1–365 days (90 days by default), and can be revoked. This normalized DockGuard credential contract establishes the fleet boundary and replay protection; it does not validate native Twilio, Africa's Talking or Postmark signatures. A trusted relay must validate the external provider's native signature and map the provider account/event to the correct fleet before forwarding. Never expose the normalized credential directly to an untrusted client. Agent routes always require a valid, unexpired, non-revoked API key with the required scope (401/403). Legacy API keys have a maximum 90-day lifetime from their original creation date; rotate expired keys. USSD phone assignment fails closed when a number matches more than one active container. QR events inherit the fleet from the container that owns the token; a client-supplied fleet ID is never authoritative. Gate events persist fleet ownership and PostgreSQL composite foreign keys reject cross-fleet event/container relationships. Dispute jobs carry fleet identity and the invoice, container and packet must belong to the same fleet before evidence is collected or a PDF is written. Reroute jobs require one fleet ID and only update/notify containers in that fleet. The global terminal/carrier reroute broadcast agent tool has been removed until a separately authorized, fleet-by-fleet workflow exists. QR passes expire seven days after issue, can be rotated or revoked by a dispatcher with the `gate-passes:manage` scope, and record last use. Legacy QR tokens receive a seven-day transition window from migration time.

## API Surface

| Method | Path | Description |
|--------|------|-------------|
| POST | `/webhooks/ussd` | Africa's Talking / Twilio-style USSD webhook for `*384*77#` |
| POST | `/api/gate-events/qr` | Record gate event from QR pass (GPS, photo, notes) |
| POST | `/api/fleets/:fleetId/containers/:containerId/qr-pass/rotate` | Rotate an expiring QR pass (gate-passes:manage) |
| POST | `/api/fleets/:fleetId/containers/:containerId/qr-pass/revoke` | Revoke a QR pass (gate-passes:manage) |
| POST | `/webhooks/inbound-email` | Accept forwarded DO / BOL / invoice PDFs |
| POST | `/api/documents/upload` | Authenticated dispatcher-only base64 PDF upload (10 MB maximum) |
| GET | `/api/fleets/:fleetId/dashboard` | Authenticated fleet-scoped risk radar + disputes summary |
| GET | `/api/agents` | Authenticated agent catalog + tool schemas (agents:execute scope) |
| POST | `/api/agents/:agentId/tools/:toolName` | Execute a tenant-scoped agent tool (agents:execute scope) |
| GET | `/health` | Liveness / readiness |

The API and worker are separate processes. The API creates queue producers and serves HTTP; it does not consume jobs or register repeatable schedules. The worker process owns all BullMQ consumers and the morning LFD scheduler. Run one API service and at least one worker service from the same build. Scaling the API does not create additional consumers or duplicate schedulers. The `/health` endpoint reports API database/Redis connectivity; it does not claim to prove worker liveness.

For production process commands:

```bash
npm start
npm run start:worker
```

Run the worker as a distinct process/service with the same database and Redis configuration. Do not start the worker command inside the API container entrypoint.

## Pilot Commercial Model

- **60-day paid pilot**: $1,500 flat (up to 50 trucks, unlimited moves)
- **$7,500 ROI guarantee** tracked in the dashboard
- **Post-pilot tiers**: Starter ($950), Growth ($1,650 / $1,450 founding), Scale ($2,450)
- Optional 20% contingency on recovered historical carrier credits

## Architecture

```
HTTP API process (npm start)
  ├── Express routes + API-key / webhook authentication
  ├── PostgreSQL connection pool
  ├── BullMQ queue producers
  └── HTTP health endpoint
          │
          ▼
      Redis queues
          │
          ▼
Worker process (npm run start:worker)
  ├── Document ingestion worker
  ├── Alerts worker + 6:00 AM LFD scheduler
  └── OSRA dispute packet worker
          │
          ├── PostgreSQL
          ├── Object storage
          └── Notification providers
```

## License

Proprietary — Austonix / DockGuard
