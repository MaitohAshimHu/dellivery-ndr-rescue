# System Architecture

**Status:** Target architecture with local preview and read-only TMS components implemented
**Last updated:** 22 December 2026

This document outlines the proposed architecture for
Dellivery NDR Rescue based on the client brief, kickoff
transcript and preliminary analysis of the supplied
dataset.

The architecture will evolve as integration behaviour,
operational requirements and evaluation results are
verified. The diagram and component responsibilities below describe
the target system. The local preview serves the UI, health and
delivery scheduling endpoints. Both evaluator endpoints still return
HTTP 404. Shipment actions and conversation persistence remain planned.

## 1. Design Objectives

- Minimize manual intervention in failed delivery recovery.
- Support multilingual customer interactions.
- Maintain reliable communication with the transport
  management system (TMS).
- Prevent duplicate or unauthorized shipment updates.
- Preserve customer privacy.
- Provide operational visibility and human intervention.
- Keep infrastructure and inference costs manageable.

## 2. High-Level Architecture

```mermaid
flowchart TD
    A[Dellivery TMS] --> B[NDR Ingestion]
    B --> C[Conversation Orchestrator]

    C <--> D[Customer Chat]
    C <--> E[AI Intent Extraction]

    C --> F[Business Rules and Validation]
    F --> G[TMS Integration]
    G --> A

    C <--> H[(PostgreSQL)]
    G --> H

    H --> I[Operations Console]
    I --> C
```

## 3. Component Responsibilities

| Component | Responsibility |
|---|---|
| NDR Ingestion | Retrieve and process failed delivery events |
| Conversation Orchestrator | Manage conversation state and customer interactions |
| Customer Chat | Provide a WhatsApp-style communication interface |
| AI Intent Extraction | Identify customer intent, language and relevant information |
| Business Rules | Validate proposed actions and customer confirmations |
| TMS Integration | Retrieve shipment information and execute authorized updates |
| PostgreSQL | Persist application state, shipment events and operational records |
| Operations Console | Monitor conversations, manage interventions and display metrics |

### Implemented read-only TMS boundary

For a valid lookup, the server-side TMS client performs one AWB-filtered `GET /v1/ndr`
on the fixed sandbox origin with the supplied credential in the
Authorization header. Redirects are rejected. Injecting `fetch` lets tests
simulate responses, timeouts, and distinct credentials without accessing
the provider. Zod validates untrusted JSON at runtime and projects the
record fields used by the reader, since TypeScript types are erased at runtime.

The reader requires HTTP 200, a valid envelope and an exact string AWB
match for a successful lookup. Empty complete results, ambiguous results,
identity mismatches and failures have distinct outcomes. A four-second
maximum deadline covers the request and body read. HTTP 429 returns a
validated retry interval when available. Retry scheduling, paginated
ingestion and write-back are future work.

The developer reported HTTP 200 with envelope field names `data`,
`next_page`, `page`, and `total`. The nested schema and provider tenant
isolation still require sandbox verification. The manual inspector discovers
response shapes, and the separate verifier exercises the typed reader.

## 4. Technology Selection

| Technology | Rationale |
|---|---|
| TypeScript | Shared types and consistent development across the application |
| Node.js | Asynchronous network operations and application runtime |
| Hono | Lightweight HTTP routing and middleware |
| React and Vite | Interactive customer and operational interfaces |
| PostgreSQL | Persistent storage, transactions and data integrity |
| Zod | Runtime validation of external and internal data |
| Gemini API | Proposed multilingual intent extraction |
| Vitest | Automated unit and integration testing |
| Docker | Portable development and deployment environments |

The initial architecture follows a modular monolith
approach to reduce deployment complexity and maintain
clear boundaries between application components.

## 5. Proposed Data Model

The application is expected to maintain the following
core entities.

| Entity | Purpose |
|---|---|
| NDR Event | Failed delivery information |
| Conversation | Customer interaction state and ownership |
| Message | Customer and agent communication history |
| Shipment Action | Proposed and executed shipment updates |
| Timeline Event | Chronological operational history |
| Scheduled Job | Reminders and deferred processing |
| Brand Configuration | Brand-specific communication and action policies |

Detailed relationships, database constraints and schema
definitions will be documented during implementation.

## 6. AI and Business Logic

The proposed system separates natural language
interpretation from business action authorization.

AI-assisted processing will support:

- Language identification.
- Customer intent classification.
- Structured information extraction.
- Interpretation of ambiguous customer responses.

Application-level business rules will govern:

- Delivery date and slot eligibility.
- Address and pincode validation.
- Customer confirmation requirements.
- Permitted shipment actions.
- Customer opt-out and escalation policies.

Shipment modifications will require appropriate
validation and authorization before execution.

## 7. Reliability Considerations

The supplied TMS has several known operational constraints.

- Rate limit of 30 requests per minute per API key.
- Paginated NDR retrieval.
- Intermittent server failures.
- Potential loss of responses after successful writes.
- Possible missed webhook events.

The proposed integration will incorporate:

- Rate limiting.
- Bounded retries and backoff.
- Idempotent write operations.
- Event deduplication.
- Persistent processing state.
- Reconciliation of uncertain shipment updates.

## 8. Security and Privacy

The following security requirements will guide
implementation.

- Mask personally identifiable information before
  external AI processing and application logging.
- Protect API credentials and sensitive configuration.
- Enforce tenant isolation.
- Validate external inputs and model-generated outputs.
- Restrict unauthorized shipment modifications.
- Enforce customer opt-out preferences.
- Maintain an auditable operational timeline.

Additional security considerations are documented in
[SECURITY.md](docs/SECURITY.md).

## 9. Open Engineering Decisions

The following decisions require further validation
during development.

- TMS response schemas and failure behaviour.
- AI model selection and inference costs.
- Conversation state transition design.
- Retry limits and request timeout allocation.
- Background job scheduling and reminder intervals.
- Deployment environment and resource requirements.
- Evaluation methodology and recovery metrics.

Significant engineering decisions and their rationale
will be maintained in [DECISIONS.md](docs/DECISIONS.md).
