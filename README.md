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

## Quick Start

```bash
# Prerequisites: PostgreSQL 14+, Redis 6+, Node.js 20+

cp .env.example .env
# Edit .env with your DATABASE_URL and REDIS_URL

npm install
npm run db:migrate
npm run test:integration   # requires live Postgres + Redis
npm run dev
```

## API Surface

| Method | Path | Description |
|--------|------|-------------|
| POST | `/webhooks/ussd` | Africa's Talking / Twilio-style USSD webhook for `*384*77#` |
| POST | `/api/gate-events/qr` | Record gate event from QR pass (GPS, photo, notes) |
| POST | `/webhooks/inbound-email` | Accept forwarded DO / BOL / invoice PDFs |
| POST | `/api/documents/upload` | Direct base64 PDF upload |
| GET | `/api/fleets/:fleetId/dashboard` | Risk radar + disputes summary |
| GET | `/api/agents` | List DockGuard agents + tool schemas (function-calling) |
| POST | `/api/agents/:agentId/tools/:toolName` | Execute a tenant-scoped agent tool (`fleetId` required) |
| GET | `/health` | Liveness / readiness |

## Pilot Commercial Model

- **60-day paid pilot**: $1,500 flat (up to 50 trucks, unlimited moves)
- **$7,500 ROI guarantee** tracked in the dashboard
- **Post-pilot tiers**: Starter ($950), Growth ($1,650 / $1,450 founding), Scale ($2,450)
- Optional 20% contingency on recovered historical carrier credits

## Architecture

```
Express API ──► PostgreSQL (containers, gate_events, invoices, disputes)
     │
     └──► BullMQ / Redis
              ├── dockguard-doc-ingestion
              ├── dockguard-alerts (cron 0 6 * * * America/Chicago)
              └── dockguard-osra-disputes
```

## License

Proprietary — Austonix / DockGuard
