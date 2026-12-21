# System Architecture

**Status:** Initial proposal
**Last updated:** 21 December 2026

This document outlines the proposed architecture for
Dellivery NDR Rescue based on the client brief, kickoff
transcript and preliminary analysis of the supplied
dataset.

The architecture will evolve as integration behaviour,
operational requirements and evaluation results are
verified.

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