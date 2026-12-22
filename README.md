# Dellivery NDR Rescue

An AI-assisted delivery recovery system designed to help
last-mile operations teams resolve failed cash-on-delivery
shipments through multilingual customer conversations
and reliable transport management system integration.

## Problem

Approximately 18% of cash-on-delivery shipments fail
during their first delivery attempt. Each shipment that
results in a return-to-origin (RTO) costs the brand
approximately ₹150–₹200 in freight.

The existing recovery workflow relies on manual customer
outreach, limiting the operations team's ability to
resolve delivery issues before shipments are returned.

## Objective

Build a delivery recovery system that can:

- Initiate customer conversations following delivery failures.
- Understand customer intent across multiple languages.
- Collect and validate corrected delivery information.
- Safely update shipment records through the TMS.
- Provide operational visibility and human intervention.
- Measure recovery effectiveness and operational costs.

## Development Status

| Area | Current status |
|---|---|
| Local preview | Implemented and locally tested. Server-side IST date and slot validation and the health endpoint are available. |
| Database foundation | Initial NDR event migration and connection configuration are implemented. Application persistence is planned. |
| Read-only TMS AWB reader | Implemented and tested with synthetic responses. A valid lookup uses credential-scoped GETs with a shared rolling quota, deadline-aware read retries, a four-second attempt cap, a 2 MiB streamed body limit, exact AWB matching and runtime response validation. |
| TMS reliability | Locally tested in-process admission of 30 attempts/minute per credential, with background admission capped at 24 total attempts and six slots reserved for interactive calls. Up to three read attempts, shared 429 cooldown and cancellation. |
| Manual TMS tools | Implemented and locally tested. `npm run --silent tms:inspect` discovers response shapes and distinguishes AWB presence from a unique, complete typed match. `npm run --silent tms:verify` exercises the typed reader. Both report validated rate-limit intervals and use one attempt per diagnostic GET within the shared process quota. |
| Sandbox contract | Developer reported HTTP 200 and top-level fields `data`, `next_page`, `page`, `total`. Nested field types, filtered lookup behaviour and actual tenant isolation remain unverified. |
| Remaining integration | Planned. Full M2, evaluator routes, conversation persistence, Gemini integration, pagination, cross-process quota coordination and durable shipment write-back remain outstanding. |
| Hosted preview | Heroku eligibility, credit activation and expiry, deployment and fresh-browser verification are pending. |

**Local verification (23 Dec 2026, Node 24.24.0)** — 241 focused TMS
tests, 252 total tests, strict type checking, production build and
loopback production smoke passed. TMS test responses were synthetic.
See the [Foundation](docs/phases/01-foundation.md) and
[TMS integration](docs/phases/02-tms.md) checklists.

## Proposed Architecture

```mermaid
flowchart TD
    A[TMS NDR Events] --> B[Event Ingestion]
    B --> C[Conversation Orchestrator]
    C --> D[Customer Chat]
    D --> E[Intent Extraction]
    E --> F[Business Rules and Validation]
    F --> G[Customer Confirmation]
    G --> H[TMS Write-back]
    H --> I[Shipment Timeline]
    I --> J[Operations Console]
```

Detailed architecture, data models and engineering
trade-offs are documented in [ARCHITECTURE.md](ARCHITECTURE.md).

## Technology Stack

| Component | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js 24 |
| Frontend | React, Vite |
| Backend | Hono |
| Database | PostgreSQL |
| Schema validation | Zod |
| AI inference | Gemini API (proposed) |
| Testing | Vitest |
| CI | GitHub Actions |
| Containerization | Docker |

## Implementation Roadmap

- [x] Initial project scaffolding
- [x] Preliminary requirements analysis
- [x] Initial architecture proposal
- [x] Development and testing environment
- [x] Read-only AWB reader, shared in-process reliability and manual verification tools (locally tested)
- [ ] TMS integration and event ingestion
- [ ] Conversation orchestration
- [ ] Multilingual intent extraction
- [ ] Idempotent shipment updates
- [ ] Operations console and human takeover
- [ ] Safety and privacy controls
- [ ] Evaluation and performance measurement
- [ ] Production deployment and verification

## Local Development

### Prerequisites

- Node.js 24.x
- npm
- Git

### Installation

```bash
npm ci
cp .env.example .env
npm run dev
```

The development server will be available at
http://127.0.0.1:5173.

### Testing

```bash
npm run check
```

## Engineering Documentation

- [Discovery and Requirements](docs/discovery.md)
- [System Architecture](ARCHITECTURE.md)
- [Implementation Plan](docs/PLAN.md)
- [Engineering Decisions](docs/DECISIONS.md)
- [Security Considerations](docs/SECURITY.md)

## AI Usage Log

AI-assisted development is used throughout this project.
Contributions and verification activities are documented
as development progresses.

| Date | Tool | Usage |
|---|---|---|
| 21 Dec 2026 | ChatGPT / Codex | Requirements analysis, dataset exploration, architecture planning, project scaffolding, initial implementation and test generation |
| 22 Dec 2026 | Codex | Read-only TMS schema inspector, synthetic privacy and request checks, local build and production smoke verification |
| 22 Dec 2026 | Codex | Evaluated independent AWB reader findings, added synthetic regression tests, bounded request validation, verifier failure summaries and local verification (160 tests, typecheck, build and smoke) |
| 22 Dec 2026 | Codex | Reconciled public documentation with source, tests and the developer-reported sandbox observation, and repeated local checks and production smoke |
| 22 Dec 2026 | Codex | Reproduced read-only TMS review findings, bounded streamed JSON and manual deadlines, unified AWB checks and verified 189 synthetic/local tests, build and loopback smoke |
| 23 Dec 2026 | Codex | Added 46 synthetic TMS reliability tests, shared rolling quotas, read retries, deadline and cancellation handling, and verified 235 tests, strict typecheck, build and loopback smoke |
| 23 Dec 2026 | Codex | Reproduced external review findings, isolated late 429 cooldowns, corrected deadline handling and probe diagnostics, and added 17 synthetic cases. Verified 252 tests, strict typecheck, build and loopback smoke. |
