# System Architecture

**Status:** Local preview, multilingual evaluator hooks, sandbox re-attempts, evaluator PIN checks, synthetic address write-back, guarded delivery mutations and optional Gemini clarification implemented
**Last updated:** 25 December 2026

The local preview serves the UI, health and delivery scheduling endpoints.
Behind `EVAL_ENABLED=true`, both evaluator hooks share one deterministic-first
conversation service. Commit 10 adds five NDR openings in four languages and
expands the confirmed re-attempt reason policy through migration 007. All 455 offline tests and loopback smoke passed. Isolated PostgreSQL 17 verified
20 openings and localized receipts in four languages. Live verification of the
expanded policy is pending. The Phase 02 operator-run sandbox checks verified
unreachable re-attempt acknowledgement, immediate identical-key replay and
two-tenant isolation. Commit 11 adds local address correction with synthetic
transport. Commit 12 adds confirmed prepaid conversion and returns, one-time
dispute clarification, and evaluator opt-out synchronization. The exact live
receipts for these three actions and address writes await provider evidence.
Commit 13 adds optional Gemini scheduling clarification with offline (6/6)
and live synthetic (2/2) verification (real-world accuracy remains
unverified). Commit 14 closes a stale address confirmation path, adds hardened
operator discovery for mutation evidence, records operator-observed
synthetic sandbox probe findings (contract discovery only, not end-to-end
evaluator acceptance) and leaves Phase 03 open pending runtime address-writer
and delivery-evidence adapters and RTO semantics. Customer web chat,
operations console and hosted deployment remain planned.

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

    D[Evaluator POST hooks] --> C
    C --> E[Deterministic Intent and Language]
    E --> F

    C --> F[Business Rules and Validation]
    F --> G[TMS Integration]
    F --> J[Local address draft and confirmation]
    J <--> H
    J --> K[Evaluator PIN reader]
    K --> A
    J --> L[Synthetic address writer]
    G --> A

    C <--> H[(PostgreSQL)]
    G --> H

    H --> I[Operations Console]
    I --> C
```

## 3. Component Responsibilities

| Component | Responsibility | Status |
|---|---|---|
| NDR Ingestion | Retrieve and process failed delivery events | Implemented (sandbox-verified) |
| Conversation Orchestrator | Manage conversation state and customer interactions | Five NDR openings in English, Hinglish, Devanagari Hindi and Tamil |
| Customer Chat | Provide a WhatsApp-style communication interface | Planned (preview UI only) |
| Intent and language | Classify bounded customer text and render reviewed templates | Deterministic first with optional structured Gemini clarification for ambiguous scheduling. |
| Business Rules | Validate proposed actions and customer confirmations | Implemented (IST window, proposals, confirmation) |
| TMS Integration | Retrieve shipment information and execute authorized updates | Implemented (re-attempt write-back & immediate replay sandbox-verified) |
| PostgreSQL | Persist application state, shipment events and operational records | Migrations `001`–`009` verified on isolated PostgreSQL. |
| Operations Console | Monitor conversations, manage interventions and display metrics | Planned (Phase 04) |

### Local address correction

The shared service restricts this branch to identified evaluator customers
with an open `ADDRESS_ISSUE` NDR. Inbound text and a merged encrypted draft
commit before GET `/v1/pincodes/{pincode}`. Confirmation captures the presented
revision and commits the inbound event before rechecking. After either GET,
the service locks tenant, shipment, conversation and proposal again. It compares
the grant, shipment and customer binding, ownership, suppression, state, version,
revision, PIN and expiry. Stale results produce no message. Outages permit
rechecking. A negative answer requires a corrected draft. Only the authorized
customer sees the complete presentation and revision phrase.

The generic queue excludes tagged address actions. Exact claims match tenant, scope,
conversation, action and kind. Confirmation freezes the AWB, protected identity
and serialized mapping from line/landmark/city/pin to line1/landmark/city/pincode.
Quota admission precedes grant and payload revalidation and a committed lease
marker. POST `/v1/shipments/{awb}/address` runs outside locks. Admission and
marker checks reserve 100 ms to begin dispatch and 250 ms for finalization.
A pre-marker quota deferral records `action_quota_deferred` and leaves zero
attempts. The next eligibility check uses a 1–60 second delay based on the
provider hint. Shared quota still enforces any longer cooldown.
A `not_dispatched` result skips the shipment GET. If authorization already
committed, the marker fences replay even when abort or expiry prevents fetch.

The injected adapter supports two strictly validated confirmation paths while
sharing `describeAddressReceipt()`, `describeAddressShipment()`,
`snapshotMatches()` and `addressStatusCategory()` between `server/tms/address.ts`
and `scripts/phase3-probe.ts`. Keyed receipts (`updated: true`, exact
`idempotency_key`, exact `awb`, strict 4-field `address` equality independent of
key order, no conflicts and no negative/pending/unrecognized `status` or
`outcome`) confirm synchronously or via legacy `address_update` read-only
reconciliation. For the observed flat HTTP 200/201 response shape (`awb`,
`address`, `status` without `updated` or `idempotency_key`), confirmation
requires an explicitly positive `status` (or `updated: true`), no conflicts
(including nested `data`, `result` and `address_update`), optional
`idempotency_key` matching the immutable sent key, and an independent
`GET /v1/shipments/{awb}` read-back matching `awb` and all four address fields
with no conflicts. Harmless unknown top-level metadata is stripped without
logging or forwarding; `address` remains strictly four fields. Unkeyed HTTP
202, unknown/empty/invalid POST `status`, missing confirmation signals, and
flat read-back alone after a lost or failed POST never confirm causation and
remain `unconfirmed` (`needs_review`). Success stores the encrypted reply with
its proposal and closes atomically. HTTP 400 and 422 return to collection and
clear address authorization. HTTP 401 and 403 leave the outcome unconfirmed.
If the evidence check throws, the service reloads the durable result after
checking cancellation. An outstanding marked lease can expire into review. No
address replay is authorized. The default evaluator injects only the PIN reader,
backed by the shared TMS quota and the conversation's recovered credential.
It presents a checked preview without a write confirmation prompt. A matching
confirmation with no writer can recheck serviceability and return an
availability notice. It creates no pending write action.

The runtime PIN reader and operator probe share `decodePinResponse()`.
Operator-run PIN discovery verified a matching string PIN and boolean
`serviceable: true` with extra metadata. The decoder checks exact required
fields and rejects explicit conflicts before ignoring harmless metadata.

Two earlier operator-run synthetic address probes (Commit 11) received HTTP 200 for both POST and
GET and observed the expected address on the correct shipment in the GET,
leaving receipt correlation unresolved. In the Commit 14 operator-run
synthetic address probe (Node 24.24.0), PIN serviceability was verified, the
baseline held `line1`, `city` and `pincode` (lacking `landmark`) and differed
from the target, the mutation returned HTTP 200 with matching shipment
identity, receipt and independent GET matched all four requested fields,
lifecycle status remained `ndr`, exactly one new `address_updated` event
appeared, `observed_address_transition` was `true` and no matching request
identifier was observed (`ok: false`). These are contract discovery findings,
not end-to-end evaluator acceptance. The synthetic writer accepts a
sufficiently correlated keyed receipt or an explicit supported completion
signal corroborated by an independent matching GET. Acknowledgment such as
`accepted` is pending.

An authenticated pre-write snapshot could show whether the target address was
already present. A different baseline followed by a match supports an observed
state transition. Concurrent updates can still obscure causation, so this would
need a completion signal or mutation-specific provider evidence before enabling
evaluator writes.


### Confirmed prepaid conversion, returns and opt-out

The shared conversation service offers COD rescheduling or prepaid conversion.
A refusal can present a return to sender. A dispute sets a durable clarification
flag in the same transaction as the question. Persistent doubt gets seller
guidance. Reconsideration before confirmation clears the proposal and keeps the
chat collecting. Reconsideration during a confirmed action uses the existing
review path. The return reason is `customer_refused_delivery`.

Switching from an address presentation to a recognized appointment request
retires the address proposal under the turn lock. The address NDR policy
still denies re-attempts. Prepaid and return prompts require a localized, action-specific confirmation
with the current revision and a 15-minute expiry. Consuming the proposal and
inserting its encrypted action are atomic. A timely consumption opens a
separate 15-minute dispatch window. The marker rechecks the exact action lease,
current proposal, authorized NDR reason, matching shipment and valid grant after
quota. Settlement uses the active lease, authorization and proposal binding,
including when the original proposal expires during the request. A verified
return closes as `rto`. A matching repeated command can return its stored
customer receipt. Pending and processing actions return a status prompt.
Uncertain and blocked actions return review guidance.

STOP commits local suppression and one immutable shipment-level opt-out before
a provider request. Authorized STOP is available after legitimate closure.
Normal closed-chat access is limited to stored receipts. Only opt-out can use an
alternate valid grant from the same tenant. A bounded selection skips corrupt
grants and leaves the NDR and AWB bound to the action. Startup installs one
timer per evaluator process. Dispatch scans only eligible opt-outs, budgets each
target independently, and uses background quota. A separate database-only
maintenance pass settles expired marked prepaid, RTO and opt-out leases to
`uncertain` without a transport request.

An invalid required baseline defers before dispatch. An optional opt-out
baseline can contribute evidence while local suppression and the POST stay
available. Marked HTTP 401, 403 and 404 leave the outcome uncertain. A 429
suppresses immediate read-back. Successful completion requires a known receipt
or corroborated state change. Earlier Commit 12 operator probes observed timeline growth without the exact
prepaid or opt-out effect and could not obtain an RTO baseline. In the
Commit 14 operator-run synthetic sandbox probes (Node 24.24.0), prepaid moved
`payment_mode` from `cod` to `prepaid_pending` with one new
`payment_link_sent` event and payment-link fields in receipt and read-back
(payment initiation observed, completion unverified); RTO returned HTTP 200 on
baseline/mutation/read-back with status changing from `ndr` to an unrecognized
status and one new unrecognized event (exact semantics unverified); opt-out
moved `opted_out` from boolean `false` to `true` in receipt and read-back
with one new unrecognized timeline event. All four Commit 14 probes returned
`ok: false` because current runtime completion adapters remain incomplete or
unverified; these findings are not end-to-end evaluator acceptance.

The operator probes compare fresh matching shipments before and after one
mutation. Address discovery validates an existing 3-of-4 or 4-of-4 baseline
separately via `describeBaselineAddress()` without assuming which field is
missing, while keeping outgoing writes and post-mutation checks strictly
four-field. Prepaid requires COD at baseline. The reports emit a separate
`diagnostic_only: true` `contract_discovery` projection covering finite
normalized status/outcome/payment-mode vocabularies, newly observed timeline
events (via in-memory SHA-256 and two-pass canonical event-signature multiset
diffs that preserve `null` counts when the baseline timeline is unavailable),
known boolean opt-out/suppression fields, baseline-diffed return/payment/
address categories, typed non-empty payment-link checks, receipt-only vs
corroborated conversion flags, and separated exact request-key, same-field
opaque receipt-ID and cross-field opaque receipt-ID match flags (excluding
baseline envelope and timeline IDs). Diagnostic reads allow up to three bounded attempts on transient GET
failures while auth failures, redirects, malformed responses, identity
mismatches and 429 cooldowns stop immediately. Fixture and mutation POSTs stay
single-attempt. The discovery projection has no role in evaluator authorization
or settlement.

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

Operator-run sandbox checks confirmed HTTP 200 envelope fields (`data`,
`next_page`, `page`, `total`), `CUSTOMER_NOT_REACHABLE` fixture discovery,
HTTP 200 re-attempt acknowledgement, normalized `reattempt_scheduled` timeline
events and two-credential tenant isolation (cross-credential `404`/`404`).
Broader pagination semantics, AWB max length, long-term idempotency-key
retention and action-specific timeline correlation IDs remain unverified.
The manual inspector discovers response shapes, and the separate verifier
exercises the typed reader.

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
   the database transaction. It accepts open `CUSTOMER_NOT_REACHABLE`,
   `FUTURE_DELIVERY_REQUESTED`, `ADDRESS_ISSUE`, `CUSTOMER_REFUSED` and
   `COD_NOT_READY` records. Tenant binding and AES-GCM credential storage
   create or recover the active session. The opening template receives the
   authenticated persisted reason and language only.
2. Concurrent initial starts share the tenant binding. The insert handles
   conflicts on either the tenant or scoped fingerprint constraint and verifies
   the winning binding under lock. The opening is persisted at most once.
   Repeated verified starts for the same NDR reuse the token and original expiry. They return the
   stored opening before inbound activity or an empty array after progress.
   Identified recipients without a recognized preference see a language choice.
   Unidentified recipients receive an empty opening and may initiate a turn.
3. A later message resolves the bearer token and verifies both grant deadlines,
   suppression and scope. The service captures the current version, locks the
   tenant, NDR and conversation before dependent rows, then rechecks version
   and authorization. Normal
   conflicting turns receive HTTP 409. Explicit STOP bypasses a stale version
   check and runs before ordinary intent handling, including during takeover
   and pending writes. It records suppression and cancels outreach under the same lock.
4. For scheduling, the accepted inbound message, language preference, proposal transition and
   current turn reply commit together. Classification uses normalized text and
   encrypted message storage retains the original fields. Explicit language
   requests win, followed by clear language evidence and the persisted
   preference. A neutral acknowledgment preserves the preference. The parser
   accepts ISO dates, unambiguous relative days and the three slots. The IST window
   rejects Sunday and dates outside today through day three. Corrections
   supersede the old version. After an earlier presentation, require an explicit
   matching date and slot. Unrelated or ambiguous text requests clarification.
   Cancellation and incompatible intents invalidate active proposals.
   Human-owned sessions accept inbound messages and pause automated replies.
5. The application and SQL allow direct re-attempts for unreachable and future
   delivery. COD shortfall can use an explicit scheduling request with no
   competing action. Address and refusal cases cannot schedule a re-attempt. Migration 007 widens the exact reason predicate in both
   `guard_action` (initial version-1 action and transitions) and
   `reattempt_authorized` (live dispatch and replay eligibility). The previous
   payload version, immutable history, proof and other guards stay intact.
   A fresh confirmation consumes the proposal and commits one encrypted
   immutable payload and action key. Concurrent confirmations converge on that
   action. The executor commits the dispatch marker before the POST and performs
   provider I/O outside the transaction. PostgreSQL coordinates quota and HTTP
   429 cooldowns across the application and operator commands.
6. The sandbox path reads the matching shipment before dispatch. An HTTP 200
   re-attempt response for the exact AWB can evidence the synchronous request
   for the immutable appointment when the receipt has no explicit rejection or pending signal. The evaluator also requires a fresh
   `reattempt_scheduled` event on the same shipment after shared event-label normalization. The unkeyed evidence path
   requires a clean baseline and exactly one schedule event. Echoed fields
   must agree when present. Without a validated acknowledgement, only a
   timeline row that links the stored key, date and slot can confirm.
   Confirmation saves the result and localized encrypted receipt with closure
   after checking current authorization, ownership, suppression and action version.
   A concurrent correction or takeover prevents an undispatched write or leaves
   an already marked write for reconciliation without a stale reply.
   An authorized continuation can retrieve the stored receipt without reopening the chat.
7. After a retryable transport failure or HTTP 500/502/503/504, the turn
   first checks for action-specific shipment evidence. If inconclusive, it
   can use a second quota reservation to retry the same bytes and key once
   before the original deadline. Under the original lease, one transaction
   rechecks consent, grant, proposal and appointment. It applies the
   existing replay guards and commits the second dispatch marker without
   exposing a pending retry to another turn. A replay reply still needs
   the same receipt and shipment checks.
8. An inconclusive write remains uncertain. Sandbox recovery on a later
   request or after restart reads the provider without replaying the POST.
   The immediate authorization expires with the turn or original lease.
   Immediate identical-key replay was verified on a fresh sandbox fixture on
   24 December 2026 (`same_key_and_body: true`, `acknowledged: true`,
   `schedule_delta: 0`). Long-term idempotency-key retention and delayed
   replay safety remain unverified, so ambiguous historical writes stay in
   ops review. STOP suppresses local outreach and records deduplicated opt-out
   work.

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
| Gemini API | Optional date or slot clarification from fixed local scheduling features |
| Vitest | Automated unit and integration testing |
| Docker | Portable development and deployment environments |

### Material Architectural Trade-offs

- **Single deployable Node.js application:** simplifies deployment, debugging
  and shared contracts as a modular monolith; revisit if queue volume justifies
  a separate worker process.
- **PostgreSQL-backed durable state and coordination:** unifies migrations,
  conversations, immutable actions, job leases and rolling TMS quota admission
  in one transactional store without adding Redis or a broker.
- **Typed runtime validation:** Zod validates untrusted HTTP, TMS and internal
  action payloads at runtime boundaries, since TypeScript types are erased.
- **Explicit action confirmation:** prevents speculative or stale mutations by
  requiring a fresh matching date and slot after an earlier presentation.
- **Immutable persisted request payloads:** commits exact serialized bytes and
  a UUID `Idempotency-Key` before dispatch so retries cannot drift.
- **Bounded same-turn retries:** permits at most one immediate same-key retry
  after an inconclusive check within the original turn/lease budget, supported
  by sandbox-verified immediate deduplication.
- **Conservative delayed recovery:** keeps ambiguous historical writes in ops
  review using read-only GET reconciliation because long-term idempotency
  retention and action-specific timeline correlation IDs are unverified.

## 5. PostgreSQL persistence

Migration 003 preserves the two ingestion tables. It backfills demo tenants
from both, including progress-only labels, before adding foreign keys.
Migration 004 adds the action authorization version, blocked work and bounded
lease recovery. It retains the nine-table design and upgrades an installed 003
in place. It repairs opt-outs labeled uncertain without a dispatch marker,
preserving payloads, keys and history. Previously pending confirmations with
unexplained version drift require review.

Migration 007 aligns the reason policy in both the version-1 action insertion
guard and the dispatch and replay authorization function. Isolated fresh install,
006 upgrade and repeat migration passed. The upgrade preserved the pending
action’s encrypted payload, key and version.

Migration 008 adds the immutable `address_wire` flag to distinguish frozen
version-0 address requests from legacy queue rows. The `address_receipt`
foreign key binds the encrypted assistant message to the tenant, conversation
and proposal. `guard_address_wire` checks authorization, a single leased
dispatch marker and receipt linkage. Concurrent confirmations of the same
bound revision return one action. Resolved status requests retrieve its
stored receipt while the session and message remain valid.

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

Phase 03 adds opt-in scheduling assistance in the shared evaluator
conversation service. All turns start with deterministic interpretation.
Only ambiguous phrases in an open unreachable or future-delivery chat
in bot ownership, with a valid grant and no stored proposal revision, can reach the provider.
The local matcher requires a fully recognized scheduling phrase. For example,
the only dynamic content for a choice between time slots tomorrow is
`{"language":"en","cue":"alternatives","relativeDays":[1],"slots":["morning","evening"]}`.

The snapshot read completes before `generateContent`. The adapter uses the
fixed Gemini API origin, the server-only API-key header, redirect rejection,
a 16 KiB streamed JSON reader and a strict one-field result with topic
`date`, `slot` or `none`. A returned topic must be supported by the local
ambiguity evidence. After inference the normal tenant and conversation locks
protect the authorization, suppression, ownership, state, version, shipment
reason and proposal checks. Relative dating is rechecked against the current
IST day. A newer turn or takeover produces a conflict, and STOP produces the
existing missing-session response to the pending turn. An IST date rollover
uses the deterministic interpretation under the current date.

An accepted topic adds one inbound message and one reviewed localized
clarification. This branch has no proposal or action operation. Explicit
confirmation, immutable action creation and transport verification remain in
the deterministic flow. Abstention, unsupported output, failed preprocessing,
disabled configuration and provider failures use the normal local reply.

The adapter makes one attempt for an eligible turn and caps it at 2.5 seconds,
with 1.5 seconds reserved for the rest of the turn and a 400 ms minimum
available call budget. It shares two in-flight slots, ten admissions per
rolling minute and 120 per rolling day across evaluator tenants in a process.
HTTP 429 uses `Retry-After` with a 30-second default, a one-second minimum
and a one-day maximum.
Authentication and unavailable-model errors cool down for one minute and
5xx responses for five seconds. Admissions, cooldown and telemetry reset on
restart and are independent across replicas. Counters report fixed
outcomes, call latency and validated token counts when present. A provider
suggestion count is independent of whether the reply later passes the
conversation checks.

The [Gemini model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)
lists structured output support. The adapter follows the
[generateContent REST contract](https://aistudio.google.com/api-reference/generate-content/generate-content)
and [structured output schema guidance](https://ai.google.dev/gemini-api/docs/structured-output).
The live synthetic probe verified 2/2 cases (AQ.-style API key
compatibility, max latency 1359 ms, 237 total tokens). Real-world customer
conversation accuracy, sustained production costs and hosted acceptance remain
open.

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

**Implemented controls:** server-side credential handling, AES-256-GCM
encrypted persistence for credentials/messages/proposals/actions, HMAC-SHA256
protected customer and quota identities, tenant isolation, fixed-origin TMS
requests with redirect rejection, sanitized structured diagnostics, explicit
business-action confirmation, idempotent dispatch markers, STOP suppression,
human ownership enforcement and separation of synthetic and live verification
paths.

**Gemini controls:** full local phrase allowlisting, enum-only input, fixed
provider endpoint, bounded and validated output, and deterministic fallback.

**Planned deployment controls:** hosted reverse-proxy access-log redaction,
encrypted backups and scheduled retention cleanup.

Detailed security boundaries are documented in [SECURITY.md](docs/SECURITY.md).

## 9. Open Engineering Decisions

The following areas remain open for upcoming phases and deployment:

- Long-term TMS idempotency-key retention and action-specific timeline
  correlation IDs for delayed restart reconciliation.
- Runtime address-writer and delivery-evidence adapter wiring (prepaid
  completion vs initiation, opt-out event semantics), RTO response semantics
  (unrecognized status and event observed) and phone-number change availability
  (not currently represented as a supported TMS operation).
- Real-world customer conversation accuracy and sustained inference costs for
  Gemini (2/2 live synthetic cases verified; max 1359 ms, 237 total tokens).
- Background job scheduling, external reminder delivery and operations console
  UX (Phase 04).
- Hosted cloud deployment, HTTPS deadlines, proxy access-log privacy, backups
  and production retention scheduling.
- Automated evaluation harness over the 300 sample conversations and measured
  recovery metrics (Phase 05).

Significant engineering decisions and their rationale are maintained in
[DECISIONS.md](docs/DECISIONS.md).
