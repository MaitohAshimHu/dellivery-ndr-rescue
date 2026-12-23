# System Architecture

**Status:** Local preview, read-only TMS integration, PostgreSQL persistence and initial evaluator conversation service implemented and locally tested
**Last updated:** 23 December 2026

This document outlines the proposed architecture for
Dellivery NDR Rescue based on the client brief, kickoff
transcript and preliminary analysis of the supplied
dataset.

The architecture will evolve as integration behaviour,
operational requirements and evaluation results are
verified. The diagram and component responsibilities below describe
the target system. The local preview serves the UI, health and delivery
scheduling endpoints. The evaluator hooks are available with `EVAL_ENABLED=true`.
Persistence supports local action authorization and recovery. Provider writes,
the customer web chat, sandbox evaluator acceptance and hosted deployment remain
planned.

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
limiter in `server/tms/postgres-rate-limiter.ts`. Admission reserves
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

All default server and CLI reads share `reserve_tms_attempt` in migration 003.
A separate pool of up to two connections avoids competing with sessions
holding scan locks. The function locks one credential row, reads the database
clock, discards old timestamps and admits or defers in one statement.
The keyed quota identity spans demo and evaluator scopes. Authorization
continues to require the tenant and scope. Responses can extend the durable
cooldown even after the reader times out. Numeric epoch milliseconds preserve
large intervals. A failed cooldown write preserves the upstream 429 and
validated delay and stops automatic retries. Before admission, the observing
process retries storage of the outstanding delay. It tracks up to 4,096
fingerprints and blocks all local admissions during any overflow delay.
An outage can prevent publication to peers. A restart loses uncommitted delays.
Database admission failure prevents dispatch. An injected in-memory limiter
supports deterministic offline tests.

The quota pool limits acquisition and SQL execution to 2.5 seconds each
and lock waits to 1.5 seconds. A shorter caller deadline or cancellation
prevents dispatch but can leave an already queued statement to finish.
Keep any committed slot charged for its full window. Pool queries release
their clients on completion. No transaction spans network I/O or retry waits.

The developer reported HTTP 200 with envelope field names `data`,
`next_page`, `page`, and `total`. The nested schema and provider tenant
isolation still require sandbox verification. The manual inspector discovers
response shapes, and the separate verifier exercises the typed reader.

### Implemented evaluator lifecycle

Both development and production entry points use `server/app.ts`. The Hono
adapter in `server/eval.ts` registers these two hooks when the server setting
`EVAL_ENABLED` is exactly `true`. Disabled requests return HTTP 404. The
database pool and persistence configuration initialize on the first valid
enabled request.

`POST /api/eval/conversations` accepts this request envelope.

```json
{"awb":"00012345","tms_api_key":"synthetic-key"}
```

Example response

```json
{"conversation_id":"<opaque-continuation-token>","messages":[{"text":"We couldn't complete your delivery. Which date and slot would you like for another attempt?"}]}
```

`POST /api/eval/conversations/{id}/messages` accepts this request envelope.

```json
{"text":"Tomorrow morning"}
```

Example response for an IST business date of 24 December 2026

```json
{"messages":[{"text":"Please confirm 2026-12-25 in the morning (IST)."}]}
```

Success returns HTTP 200 with the exact envelope and may contain an empty
`messages` array. Requests require JSON and accept only the documented fields.
The adapter bounds streamed input to 64 KiB, validates UTF-8, limits AWBs to
128 characters, keys to 4096 and messages to 8192, and preserves the exact AWB.
The 43-character opaque `conversation_id` is the continuation credential for
later turns. The API requires only the JSON request and the specified credential
or continuation token. Responses carry `Cache-Control: no-store`.

`server/conversation.ts` contains the Hono-independent service. Its `turn()`
accepts a trusted conversation reference and can be reused by a future
authorized customer web chat. The current web UI provides a scheduling preview.

1. The start operation performs an exact credential-scoped typed lookup outside
   the database transaction. It accepts an open `CUSTOMER_NOT_REACHABLE` NDR.
   The current reason code has synthetic fixture evidence. The existing tenant
   binding and AES-GCM credential storage create or recover the active session.
2. Concurrent initial starts share the tenant binding. The insert handles
   conflicts on either the tenant or scoped fingerprint constraint and verifies
   the winning binding under lock. The opening is persisted at most once.
   Repeated verified starts for the same NDR reuse the token and original expiry. They return the
   stored opening before inbound activity or an empty array after progress.
   Unidentified recipients receive an empty opening and may initiate a turn.
3. A later message resolves the bearer token and verifies both grant deadlines,
   suppression and scope. The service captures the current version, locks the
   tenant and conversation, then rechecks the version and authorization. Normal
   conflicting turns receive HTTP 409. Explicit STOP bypasses a stale version
   check, records suppression and cancels outreach under the same lock.
4. The accepted inbound message, any proposal transition and the current turn's
   outbound message commit in one transaction. The English parser accepts
   explicit ISO dates, unambiguous relative days, the three slots, incomplete
   choices and limited correction and confirmation phrases. The IST window
   rejects Sunday and dates outside today through day three. Corrections
   supersede the old version. After an earlier presentation, require an explicit
   matching date and slot. Unrelated or ambiguous text requests clarification.
   Human-owned sessions accept inbound messages and pause automated replies.
5. With a verified evidence adapter, a fresh confirmation consumes the current
   proposal and commits one versioned encrypted wire payload and action key.
   Concurrent matching confirmations converge on that action. The executor
   commits an exact-action dispatch marker before invoking the single-attempt
   POST outside the transaction. It reads the shipment for correlated evidence
   before success. The verified success message commits with the outcome and
   conversation closure. An authorized result-only continuation can retrieve
   it without reopening the chat.
6. The default evidence adapter leaves the proposal presented and reports
   booking unavailable. The operator observed a matching AWB, status string
   and a timeline event string. Live correlation, booking and rejection
   semantics and replay guarantees remain open for Prompt 11. STOP remains
   local, returns an empty message array and records deduplicated opt-out work.

The adapter uses a single 22-second response deadline spanning body reading,
interactive TMS reads and persistence. It reserves up to three seconds for
the opening transaction and keeps the reader's four-second attempt cap. The
lazy conversation pool has five connections, a five-second acquisition timeout,
a 2.5-second statement timeout and a 1.5-second lock timeout. Request-scoped
checkout, lock and statement waits also obey the remaining budget. The final
marker statement checks a database-clock cutoff and the IST window, and the
executor reserves time for the shipment read and result commit. Cancellation
propagates to body reads, the TMS client and transaction boundaries. The
response clears its timeout and abort listener on completion. A database
operation already in progress may finish after an HTTP timeout. Check durable
state on a subsequent request when the commit result is uncertain.

Errors use fixed safe codes. Invalid input returns 400, invalid TMS credentials
401, unavailable sessions or missing AWBs 404, ambiguous or unsupported lookups
and conflicting turns 409, oversized bodies 413, incorrect content type 415,
rate limits 429 with `Retry-After` when the interval is known, malformed or mismatched
provider responses and rejected upstream requests 502, unavailable dependencies
503 and elapsed or cancelled requests 504. Customer scheduling errors receive
a normal clarification turn. Application errors omit request contents and
internal identifiers. Hosting request-path redaction and live provider semantics
still require verification.

Local Vitest and isolated PostgreSQL tests exercise both routes, versioned
corrections, concurrent starts and messages, grant expiry, cross-scope isolation,
restart recovery, STOP, cancellation and sensitive sentinels. The provider is
synthetic throughout these tests.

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
Storage includes the projected event, language and optional protected customer reference.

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
Each dry run also participates in PostgreSQL quota accounting.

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

## 5. PostgreSQL persistence

Migration 003 preserves the two ingestion tables. It backfills demo tenants
from both, including progress-only labels, before adding foreign keys.
Migration 004 adds the action authorization version, blocked work and bounded
lease recovery. It retains the nine-table design and upgrades an installed 003
in place. It repairs opt-outs labeled uncertain without a dispatch marker,
preserving payloads, keys and history. Previously pending confirmations with
unexplained version drift require review.
`tenants` and `conversations` isolate scope, credentials and ownership. Only
a successful exact lookup of an open NDR can start a conversation. A partial
unique index permits one active conversation per tenant and NDR. Repeated
verified starts recover the same active token. Expired, revoked, closed or
suppressed sessions fail closed. The evaluator identifier is a bearer token
derived from a random conversation UUID and tenant. Only a separate keyed
digest is stored. Internal UUIDs are for trusted server operations. Only the
opaque token is exposed as the evaluator's `conversation_id`. Neither
the token nor the credential falls back to the demo configuration.

Credential and session TTLs default to 45 days from verified creation.
Expiry of either blocks continuation. Explicit revocation invalidates
the lookup and erases the encrypted credential. Maintenance closes expired
chats under the tenant lock. Session expiry alone leaves any still-valid
credential under its own deadline. Closed conversations cannot restart
automatically. Closure cancels outstanding jobs and sets each message's
retention deadline from the same recorded closure timestamp.

Short lifecycle transactions in `server/persistence` acquire the tenant row
first. This serializes STOP across shipments with starts, corrections, replies,
takeover, confirmation and dispatch authorization. Within that boundary,
lock shipment and conversation rows before changing dependent work.
Independent queue claims use a single `SKIP LOCKED` statement and release
their locks before authorization. Keep HTTP, inference and backoff outside
transactions. Caller-supplied conversation versions are decimal strings
because pg returns bigint as text.

- `messages` uses a locked per-conversation sequence. `timeline_events`
  records ordered allowlisted events linked to the NDR, proposal and action.
- `proposals` stores encrypted drafts and immutable versions. A correction
  supersedes the previous version. Confirmation checks the captured versions,
  current IST window and applicable PIN evidence. A clear latest confirmation
  passed directly to the persistence confirmation API consumes the proposal and
  commits one encrypted `actions` body and UUID key. Commit 8 adds a versioned
  evaluator re-attempt payload containing the exact serialized provider body.
  PostgreSQL compares proposal expiry at presentation and consumption. Equality
  means expired. The injectable business clock governs IST delivery dates only
  and defaults to the database time. When PIN validation is unavailable, the
  same presentation can be rechecked. A confirmed unserviceable PIN supersedes
  it and retains the fields in a correction draft.
- Confirmation sets `conversations.action_version` to the new version captured
  by the immutable action. Normal inbound messages advance the conversation
  version for stale reply protection. Short acknowledgments or turns classified
  as unrelated by trusted application code preserve the authorization version.
  Cancellation, changes and unclassified turns clear it and require review.
  STOP, ownership, active proposal, expiry and lease checks still apply.
  A dispatch already authorized retains its marker and outcome history.
- Workers claim a 30-second lease, obtain credentials and quota outside the
  transaction, then authorize one dispatch. Authorization checks the current
  version, owner, grant, suppression, lease and applicable IST delivery window.
  A delayed instruction outside that window returns to collection without a
  dispatch. Lease expiry before authorization allows
  two automatic reclaims. A third expired claim leaves a blocked action
  with its payload and key for review. Only dispatch authorization increments
  provider attempts. Expiry after authorization requires reconciliation.
  Migration 005 records each versioned marker immutably. Migration 006 adds
  distinct pre-dispatch deferral outcome codes (`database_deferred`,
  `configuration_deferred`, `deadline_deferred`, `dispatch_deferred`) alongside
  `quota_deferred`, with matching timeline events and strict lease/attempt
  guards. Every pre-dispatch failure releases its lease cleanly back to
  `pending` with overflow-safe scheduling without incrementing
  `attempt_count`, or blocks as `authorization_required` on credential
  expiry/revocation/integrity failure (keeping blocked `reattempt` actions
  excluded from queue claims). A proof-backed replay
  can requeue the same action once, with the same body and key, while the original
  authorization and proof expiry still permit it. Material corrections,
  cancellations, STOP and takeover revoke authorization even during review.
  The bounded operator recovery pass can read marked actions after a restart.
  It uses the original grant and can record an outcome without scheduling a POST.
  Failed or unresolvable recovery attempts rotate their queue position via
  `action_reconciliation_pending` to prevent head-of-line starvation.
- `scheduled_jobs` enforces one reminder and one silence handoff. Completion
  records a local scheduling decision. The default reminder delay is 15 minutes.
  A second 15-minute delay starts at reminder completion. Jobs count claims
  separately and enter review after three expired leases. Reply, takeover
  and STOP cancel outstanding work.
- `suppressions` gates all outreach in the tenant's delivery-chat policy.
  A customer STOP closes matching conversations and queues one opt-out per
  distinct AWB. An unidentified STOP blocks the NDR immediately. A later
  trusted match extends it across shipments. Operator replies require human
  ownership in demo scope. External opt-out failure preserves suppression.
  STOP defaults to silence. Only the first STOP transaction may reserve one
  acknowledgment if explicitly allowed. The first STOP stores a restricted
  canonical message, language and safe event in the suppression transaction.
  Promotion preserves the acknowledgment timestamp. No transport runs here.
  Opt-outs use their immutable tenant and shipment target. A worker selects
  an unexpired evaluator grant within that tenant, including from a closed
  chat, and rechecks its binding, authenticated ciphertext and revocation
  before dispatch. No extra conversation is created. Missing authorization
  blocks the action until another valid grant exists for the same tenant.
- `tms_rate_limits` stores rolling admission and provider cooldowns.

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
