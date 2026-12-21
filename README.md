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

Currently under active development.

The initial implementation establishes the project
structure, development environment, architectural
proposal, database foundation and preliminary
delivery scheduling validation.

Further development will follow the documented
implementation phases and acceptance criteria.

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