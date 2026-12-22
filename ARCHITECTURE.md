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

For a valid lookup, the server-side TMS client uses AWB-filtered `GET /v1/ndr`
requests on the fixed sandbox origin with the supplied credential in the
Authorization header. Redirects are rejected. Injecting `fetch` lets tests
simulate responses, timeouts, and distinct credentials without accessing
the provider. Zod validates untrusted JSON at runtime and projects the
record fields used by the reader, since TypeScript types are erased at runtime.

The reader requires HTTP 200, a valid envelope and an exact string AWB
match for a successful lookup. Empty complete results, ambiguous results,
identity mismatches and failures have distinct outcomes. Each attempt has a
four-second maximum deadline and a 2 MiB streamed body limit. The reader
defaults to a four-second total operation budget and three total attempts.
A caller can pass an absolute Unix millisecond deadline via `deadlineMs`
and an abort signal. The operation converts the deadline once to a monotonic
elapsed budget covering admission waits, backoff, fetch and body consumption.
At or beyond the deadline the read returns `timeout`, including when a 429
arrives. The limiter still honors the cooldown from those headers. The
reliability result retains observed rate-limit metadata for ingestion
diagnostics.

`server/tms/reliability.ts` coordinates reads through the shared
`AttemptLimiter` boundary in `server/tms/rate-limiter.ts`. Admission reserves
one attempt immediately before dispatch, including retries and failed requests.
The slot stays charged if the final pre-dispatch check finds cancellation
or an expired deadline.
A credential can use 30 attempts per rolling 60 seconds. Background admission
stops once total usage reaches 24 so six slots are available to interactive
traffic. Waiters recheck admission without reserving future slots. An
ineligible request waits only when its deadline allows it, otherwise it
returns a typed rate-limit result with the blocking source and known retry
interval. The latest blocking time determines whether local capacity or an
observed provider cooldown controls admission. An unclassified deferral is
reported as unknown. Unresolved capacity may supply a recheck interval
internally without claiming a known retry delay.

Transport failures, timeouts and HTTP 500, 502, 503 and 504 can retry with
exponential jittered backoff (300 ms base, factor between 0.5 and 1.5).
A 429 updates the credential-wide cooldown when response headers arrive.
Valid Retry-After seconds and HTTP dates are honored without shortening.
Missing or invalid metadata uses bounded jittered backoff. Ordinary
4xx responses and invalid successful-response schemas terminate the operation.
Cancellation clears its pending wait or aborts the active fetch and discards
late response bodies. The manual tools retain one attempt per diagnostic GET.

The limiter is scoped to one process and uses process-private HMAC-SHA256
credential fingerprints and monotonic timestamps. Expired windows are
reclaimed on access. The limiter holds up to 4,096 active windows with up
to 30 attempts each. If fetch ignores abort and outlives the rolling window,
a separate table holds up to 4,096 fingerprints awaiting headers or serving
a late cooldown. Each late 429 affects its originating credential. When
both tables fill, outstanding requests retain their slots until capacity
frees up. A transport that never settles can therefore delay new admissions.
Independent processes, including separately launched manual commands, have
independent windows. Restarts lose window state and the fingerprint secret.
Use the default shared reliability instance for application reads. Injected
instances allow isolated tests and future coordinated state.

For PostgreSQL coordination, adapt the limiter's atomic admission and cooldown
operations to transactions keyed by a stable, protected credential fingerprint.
Use a shared time source and account for asynchronous coordination in the
operation deadline. Durable mutation idempotency,
reconciliation and write-back remain pending. Mutation execution will use
a separate path with the saved action and idempotency key.

The developer reported HTTP 200 with envelope field names `data`,
`next_page`, `page`, and `total`. The nested schema and provider tenant
isolation still require sandbox verification. The manual inspector discovers
response shapes, and the separate verifier exercises the typed reader.

### Demo polling and storage

The manual sync and optional timer use a configured demo identity and the shared
background GET budget. A page gets a 12-second operation deadline. The reader
requires the requested one-based page, up to 50 validated open records and a
strictly increasing next page through 1000 or null. Total may change.
For a missing status, ingestion derives open from the explicit `status=open`
query filter. A supplied status must match open case-insensitively.
Individual AWB lookups still require explicit status. Both schemas project
the same business fields and accept nullable preferred language.
A session advisory lock excludes overlapping scans for the tenant. Use a
session-preserving PostgreSQL connection. Each page is fetched outside a
transaction. A short transaction inserts new events, fills missing legacy
metadata and advances the tenant checkpoint. The provider supplies attempted
time and PostgreSQL assigns first receipt time. A failed transaction rolls
back both changes. Disconnect releases the lock. A retry after uncertain
commit reads durable progress and the tenant/event primary key guards replay.
Only projected event fields and preferred language reach storage.

The default sync and poller stop at rate-limit deferrals that exceed the
page budget or retry allowance. The poller skips subsequent ticks during
its last reported delay, then resumes from the saved checkpoint. The
optional CLI `--wait` returns early from rate-limit admission, releases
the session, waits for the known delay and rechecks eligibility on the
next page attempt. Persistent runs reload the current durable checkpoint
under a fresh lock. Dry runs and replays carry their own page cursor.
The invocation counts all processed pages and caps reads and waits at one
hour, while an in-progress database operation finishes safely. Cancellation
clears the wait or aborts fetch, and cleanup releases the session. The
12-second individual page budget and interactive reserve still apply.
The limiter and cooldowns remain process-local. Database-backed quota
coordination across CLI and server processes belongs to the next
persistence milestone.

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
