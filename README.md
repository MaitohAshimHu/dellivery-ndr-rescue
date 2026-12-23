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
| Database foundation | Migrations 001–006, tenant isolation, encrypted conversations, versioned proposals, immutable actions, re-attempt history, distinct pre-dispatch deferrals, scheduled jobs, suppression and safe timelines tested on disposable PostgreSQL 17. |
| Read-only TMS AWB reader | Implemented and tested with synthetic responses. A valid lookup uses credential-scoped GETs with a shared rolling quota, deadline-aware read retries, a four-second attempt cap, a 2 MiB streamed body limit, exact AWB matching and runtime response validation. |
| TMS reliability | PostgreSQL coordinates admission of 30 attempts/minute per credential, with background admission capped at 24 total attempts and six slots reserved for interactive calls. Up to three read attempts, shared 429 cooldown and cancellation. |
| Manual TMS tools | Implemented and locally tested. `npm run --silent tms:inspect` discovers NDR response shapes and `npm run --silent tms:verify` exercises the typed NDR reader. `npm run --silent tms:shipment-inspect` projects allowlisted shipment and timeline metadata. All three use the shared PostgreSQL quota. |
| Demo ingestion | Paginated read-only sync, durable recovery, replay, opt-in paced CLI and background polling. Operator-reported live ingestion and recovery passed. |
| Sandbox contract | Operator observed an open-list record without status and an AWB lookup record with status. Operator-reported ingestion processed full 50-record pages. Live tenant isolation remains pending. |
| Evaluator API | Both exact POST hooks and a shared deterministic English customer-unreachable conversation service are implemented and off by default. The re-attempt execution and recovery path is locally verified with synthetic TMS evidence. Default live wiring leaves the proposal presented while the provider evidence contract remains unverified. |
| Remaining integration | Controlled live re-attempt verification, customer web chat, broader conversation flows and Gemini integration remain open. Full M2, M3, M4 and Phase 02 acceptance remain open. |
| Hosted preview | Heroku eligibility, credit activation and expiry, deployment and fresh-browser verification are pending. |

**Local and synthetic verification (24 Dec 2026, Node 24.24.0)** — 65 focused
tests (`eval-verify`, `reattempt`, `tms-shipment-inspect`) passed. `npm run check`
passed all 391 offline tests in 11 files, strict type checking and the production
build (`dist/assets/index-BSEwQQGt.js`, 300.04 kB / 91.39 kB gzip). Loopback
`npm run smoke` passed. Isolated PostgreSQL 17 integration (`npm run test:db`)
passed migrations 001–006 with rollback safety, ingestion, persistence,
evaluator flows, pre-dispatch lease cleanup, deferral classification, SQL
transition rejections, replay cancellation/takeover, H3 recovery rotation and
subprocess CLI checks. Both standalone synthetic commands
(`eval:verify -- --synthetic --allow-write` and with `--check-isolation`) exited
0 with `booking_delta: 1` and `bookings_after_repeat: 1` (and two cross-tenant
404 responses plus a second-tenant start). Regular live verification currently
returns `{"ok":false,"failure":"sandbox_contract_unavailable"}`. All automated
provider responses were synthetic; live sandbox re-attempt acceptance and hosted
deployment verification remain pending.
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
- [x] Read-only AWB reader, deadline-aware retries and manual verification tools (locally tested)
- [x] Local read-only ingestion and durable polling checkpoints
- [x] Day 2, Commit 6 persistence mechanisms and shared quota coordination (locally tested)
- [x] Day 2, Commit 7 evaluator hooks and initial English re-attempt conversation (locally tested)
- [ ] Full TMS integration and sandbox acceptance
- [ ] Full conversation orchestration and customer web chat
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

### Database and demo ingestion

Use Node 24. Set `TEST_DATABASE_URL` in the repository's local `.env` or
export it in your shell. Shell variables take precedence, even when empty. The test command accepts a local PostgreSQL URL with a user, an
explicit database named `rescue_test` and no query or fragment. It uses a
random schema, requires schema creation privileges and cleans up that schema.
Only `TEST_DATABASE_URL` selects the test database. The migration command
uses the application `DATABASE_URL` and optional `PG_CA_FILE`.

```bash
npm run test:db
```

For application setup, verify the intended database first. Run the migration
command twice to check repeatability. An installation with 005 recorded applies
only 006. Keep the migration ledger and previously applied files intact.

```bash
npm run db:init
npm run db:init
```

### Day 2, Commit 6 configuration

The persistence changes build on the five commits through `645bd65`. Apply
migrations through `db/006.sql` with the command above before running the evaluator or recovery command.
Keep the same PostgreSQL database and server secrets across all deployments,
pollers and CLI processes through 31 January 2027. Generate two independent
random 32-byte values and store each in canonical padded Base64 in the
server environment. The loader rejects missing, malformed and reused keys.

| Server setting | Purpose |
|---|---|
| `IDENTITY_HMAC_KEY` | Stable tenant, continuation, customer, shipment and quota identities |
| `DATA_ENCRYPTION_KEY` | AES-256-GCM protection for evaluator credentials, messages, proposals and action bodies |

These secrets and `DATABASE_URL` are required for shared TMS admission, including
inspection, verification and dry runs. Keep both keys outside the database
and client build. Changing them requires a coordinated data migration.
The preview and synthetic tests run independently of these deployment secrets.

| Evaluation setting | Default | Starts at |
|---|---:|---|
| `EVALUATOR_CREDENTIAL_TTL_SECONDS` | 3888000 | Verified creation |
| `EVALUATOR_SESSION_TTL_SECONDS` | 3888000 | Verified creation |
| `MESSAGE_RETENTION_DAYS` | 45 | Conversation closure |
| `REMINDER_DELAY_MS` | 900000 | Scheduling the reminder |
| `HANDOFF_DELAY_MS` | 900000 | Recording reminder completion |

Use positive integer overrides. The 45-day grants cover delayed evaluation
and inactivity across restarts. The original expiry also applies to a repeated
verified start. If `EVALUATOR_SESSION_TTL_SECONDS` is omitted, its independent
default is 3888000 seconds. Neither inactivity nor deployment refreshes these
deadlines. Review shorter retention periods before production rollout.

Grant expiry blocks access immediately. The server maintenance method
`purgeExpired()` closes expired chats and removes expired credential material.
Explicit revocation closes the chat and clears the credential immediately.
Message deletion is due 45 days after closure by default. Maintenance still
needs a scheduler. Pending, blocked and uncertain action bodies remain available.

A short acknowledgment keeps a confirmed action eligible. A change, cancellation
or unclassified follow-up pauses new dispatch for review. STOP suppresses outreach
immediately. A shipment-specific opt-out without a valid evaluator credential
waits for authorization. Three expired pre-dispatch claims require review.
Possible dispatch with a lost result requires remote reconciliation.

The persistence API can claim and complete jobs locally. External reminder
delivery and shipment execution are future work.

### Evaluator API (Commits 7–8)

The existing `EVAL_ENABLED` setting defaults to `false`. Set it to literal
`true` to register the two evaluator POST routes. Both return HTTP 404 when
disabled. The enabled service requires `DATABASE_URL`, `IDENTITY_HMAC_KEY`,
`DATA_ENCRYPTION_KEY` and migrations through 006. The start request supplies
its own TMS key. Demo polling remains independently configured.

The [evaluator lifecycle](ARCHITECTURE.md#implemented-evaluator-lifecycle)
documents the exact envelopes, response errors and service behavior. The
initial flow recognizes `CUSTOMER_NOT_REACHABLE` and a bounded English date,
slot and confirmation vocabulary. It preserves stored language preference.
An unidentified customer receives an empty opening and can initiate an
inbound turn. A repeat verified start for the same NDR reuses the active grant and returns
the same saved opening while the conversation is still at its opening stage.

A complete date and slot produce a versioned presentation. After an earlier
presentation, confirmation requires the current date and slot. With a verified
evidence adapter, a fresh confirmation creates one immutable action before the
POST. The evaluator verifies the exact booking in the shipment timeline and
saves its reply atomically with closure. A repeated confirmation or `booking status`
can recover the existing result. STOP suppresses local outreach and records
deduplicated local opt-out work.

The default adapter reports booking unavailable. The operator observed a matching
string AWB, a shipment status string and a timeline with an event string. Prompt 11
must verify which event and appointment fields prove the exact action, which
responses are definitive rejections, and what same-key replay guarantees apply.
Synthetic fixture event names and correlation fields are test-only.

### Bounded re-attempt recovery (Commit 8)

Use the configured application database after applying 006.

```bash
npm run --silent tms:reattempt-recover
```

The manual pass inspects up to ten marked actions within a 22-second budget.
It moves expired marked leases to uncertain and uses the original unexpired
grant for shipment GETs. Output is aggregate counts. It never sends a POST.
Default live reads leave unresolved actions in the ops queue. An unmarked lease
can be reclaimed by a later authorized turn. A verified replay path preserves
the original bytes and key and requires a fresh attempt authorization.

### Operator evaluator verification

Run from the repository root under Node 24. For a complete local run, configure
the existing `TEST_DATABASE_URL` for the loopback `rescue_test` database. The user
must be able to create schemas. The command starts the actual evaluator on a
temporary loopback port, provisions a fresh synthetic shipment in its in-process
provider, and uses a disposable PostgreSQL schema. It shuts down the server and
drops that schema afterward. The optional isolation check provisions a second
fixture under a different generated credential and checks both access directions.

```bash
npm run --silent eval:verify -- --synthetic --allow-write
npm run --silent eval:verify -- --synthetic --allow-write --check-isolation
```

The second command produces this successful summary on stdout.

```json
{"ok":true,"http":{"start":200,"isolation_a":404,"isolation_b":404,"isolation_start":200,"proposal":200,"confirm":200,"repeat":200},"fixture_created":true,"unreachable_verified":true,"clean_baseline":true,"tenant_isolation_verified":true,"proposal_verified":true,"unchanged_before_confirmation":true,"reply_verified":true,"booking_delta":1,"repeated_reply_verified":true,"bookings_after_repeat":1}
```

The regular mode targets `http://127.0.0.1:3000` by default. It takes the
sandbox credential from `TMS_API_KEY` and the separate optional isolation
credential from `EVAL_VERIFY_SECOND_TMS_API_KEY`. The command requires
`--allow-write` before fixture creation or evaluator calls. It makes one
bounded request per step, stops on HTTP 429, and rejects redirects. A non-loopback
target requires an HTTPS origin and explicit matching approval through
`--origin=https://your-evaluator.example` and
`--trusted-origin=https://your-evaluator.example`. Use only a deployment you
trust to handle the sandbox credential and suppress sensitive access logs.

```bash
npm run --silent eval:verify -- --allow-write
```

The regular command currently returns
`{"ok":false,"failure":"sandbox_contract_unavailable"}` before making any request.
The repository has no verified provider operation for creating a dedicated
fixture, and the observed shipment timeline cannot yet prove a particular
booking. The verifier accepts no existing shipment identifier. Enable a live
adapter only after the fixture creation and action-specific verification
contracts are established. The synthetic success output is local test evidence.

### Manual ingestion

For an existing installation, add `TMS_DEMO_TENANT_ID` manually. Use a
stable, nonsecret local label such as `demo` for a new demo tenant. Reuse
the original label for existing events and checkpoints. Pair it with the
matching `TMS_API_KEY` and set `DATABASE_URL` even for dry runs.
Manual sync works with `TMS_POLL_ENABLED=false`. Run the following only for an authorized
demo tenant. Each command reads the provider and uses a direct PostgreSQL
session for the per-tenant lock. Use npm's silent mode for JSON output.

```bash
npm run --silent tms:sync -- --dry-run --max-pages=2
npm run --silent tms:sync -- --max-pages=2
npm run --silent tms:sync -- --replay --max-pages=2
npm run --silent tms:sync -- --wait
```

Dry runs start at page 1 and validate pages without changing events or progress.
Their inserted and existing counts stay zero. Persistent runs resume the saved
page. Replay starts at page 1 and persists events while leaving normal progress
intact. To check deduplication, run replay twice with a stable provider set.
Repeated records count as existing. Each page commits as one unit. An invalid
page rejects that entire batch. The summary reports pages read, records seen,
inserted, existing, rejected, status and elapsed milliseconds. Only complete
and limited exit successfully. By default, each page has a 12-second deadline.
A rate-limit deferral, busy lock or failure ends the invocation. Persistent
runs retain their last committed checkpoint for a later invocation.

Use `--wait` to keep a single CLI invocation running across quota windows.
It keeps the same background priority and page deadline, with a one-hour
overall budget for reads and waits. A page can use less time as that
budget runs out. The command releases its database session and advisory lock
before sleeping on a rate limit, then reacquires the lock and reloads durable
progress. Dry runs and replays instead retain their current page in memory.
The `--max-pages` limit counts all pages processed by the invocation.
The following examples can be combined with the existing demo configuration.

```bash
npm run --silent tms:sync -- --wait --dry-run --max-pages=2
npm run --silent tms:sync -- --wait --replay --max-pages=2
```

Rate-limit summaries include `rate_limit_source` (local, upstream or unknown)
and `retry_after_seconds` when a valid provider interval or actual enforced
admission delay is available. The latter can reflect the client's bounded
backoff after a 429 without a valid header. `resumable` indicates whether
the normal persistent checkpoint can resume the scan. Dry run and replay
start at page 1 in a new invocation. The paced command rechecks admission
after waiting, allows at least one second before reattempting a rate-limited
page and exits
when a safe wait interval is unavailable or would exhaust the budget.
Budget exhaustion reports `wait_budget_exhausted`. Ctrl+C or SIGTERM
cancels pending waits or fetches and releases the session after any current
database operation finishes. Interactive reads retain their existing budgets.

Only the `status=open` list query supplies an implicit `open` when a record
omits status. Explicit null, blank and contradictory statuses reject the page.
The AWB lookup requires a nonblank provider status. The stored status column
contains the projected value without a separate provenance flag.

For invalid pages, `rejected` counts every withheld record on that page.
The `validation` array groups issues by allowlisted field path and code.
One record can generate multiple issues. The page checkpoint advances only
after the entire page validates and its transaction commits.

Failures include a fixed `stage` and `error`. Configuration failures can
list variable names. Check those settings before retrying. A
`migration_required` result means the selected application database lacks
a required table, column or function. Verify the target before running `npm run db:init`.
Missing or malformed settings report `missing_configuration` or
`invalid_configuration`. Database connectivity and quota coordination failures
report `database_unavailable` or `quota_coordination_unavailable` and prevent
provider dispatch. Read-only scans ignore reminder and handoff settings.

If recording a 429 fails, sync keeps the upstream source and validated delay,
reports `cooldown_error` and stops even in paced mode. The observing process
protects the delay locally. Other instances and restarted processes can only
see committed database cooldowns. Pause competing workers during a complete
database outage and respect any outstanding provider delay before resuming.

Polling defaults to off. Set `TMS_POLL_ENABLED=true` to enable it in the
development or production server. `TMS_POLL_INTERVAL_MS` defaults to 60000
(range 1000–2147483647). The first tick waits one interval and each tick
scans up to 10 pages. After a deferral it skips ticks until the last reported
delay has elapsed, then automatically resumes from durable progress. The
first tick encountering a cooldown from another read may still open a session.
A completed pass resets the next page to 1. A scan
older than one hour restarts from page 1 on the next invocation. Choose an
interval that allows a pass to finish within that hour. The manual page bound
defaults to 1000, also the maximum accepted page number. Page size is 50.
Changing page boundaries are reconciled on subsequent passes. Missing events
retain their stored state. The first successful persistent page binds a
legacy demo label to its configured credential fingerprint. A conflicting
credential fails closed. A conflicting AWB or protected customer identity
for an existing NDR rolls back the page and leaves the checkpoint unchanged.
Provider reads charge the same rolling quota in
every process. Dry runs write quota reservations and provider cooldowns
while skipping event and checkpoint writes. Ingestion derives a protected
reference from a complete, explicitly country-qualified Indian mobile
identifier when available and applies existing STOP records to newly
discovered shipments.

**Operator-reported live verification (23 Dec 2026).** PostgreSQL integration
checks passed. Two dry runs processed 100 records each, initial ingestion
inserted 100 and replay found 100 existing with zero new inserts. The next
full scan inserted 1,100 before a rate limit, and a manual restart resumed
and inserted 800 more to completion. The operator reported 2,000 total
insertions and zero rejected records. Subsequent scans found existing
records without duplicate insertions. Paced CLI execution is locally tested
with synthetic responses. Hosted acceptance and full M2 remain open.

### Manual shipment timeline inspection (Commit 8)

Run from the repository root with the configured demo `TMS_API_KEY` and
the existing PostgreSQL quota settings on a database migrated through 004.

```bash
npm run --silent tms:shipment-inspect
```

The command samples one open NDR and reads its shipment at the fixed sandbox
origin. Each GET has one attempt, a five-second budget including quota
admission, a four-second request cap and a 2 MiB decoded body limit. Quota
reservations and provider cooldowns use the existing PostgreSQL coordinator.

Share the JSON summary. The `shipment.identity` classification records whether
an allowlisted shipment identifier exactly matched the sample. The `schema`
shows allowlisted field names and types, recognized enum classifications and
collection counts. `inspected_count` records how many items contributed shapes.
An exact identity match with projected metadata exits zero. Other results can
still contain schema evidence. The operator's read-only sample establishes
candidate field shapes. Correlation with a specific write, delivery status
semantics and replay safety require separate provider evidence.

To perform a single controlled sandbox contract discovery pass on a newly
created synthetic shipment (requiring explicit operator write authorization),
run:

```bash
npm run --silent tms:shipment-inspect -- --discover-contract --allow-write
```

Optional flags: `--reason-code=CUSTOMER_NOT_REACHABLE` and `--language=en`.
This executes one `POST /v1/sandbox/ndr`, baseline `GET /v1/shipments/{awb}`,
`GET /v1/ndr?awb={awb}` reason verification, one
`POST /v1/shipments/{awb}/reattempt` and an after `GET /v1/shipments/{awb}`
using fresh `Idempotency-Key` values, fixed-origin redirect protection, 4-second
request caps and 2 MiB bounded JSON parsing. It outputs only sanitized status
codes, shapes, `timeline_delta` and allowlisted field paths matching the
generated key/date/slot—never raw credentials, AWBs, customer names or values.
It stops on HTTP 429 or redirects and never enables automatic replay.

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
| 23 Dec 2026 | Codex | Implemented paginated demo reads, tracked migrations, atomic event and cursor persistence, replay and opt-in polling. Verified 264 offline tests, build, smoke and disposable PostgreSQL 17 integration checks. |
| 23 Dec 2026 | Codex | Aligned test database environment loading, added bounded sync diagnostics and verified manual sync with polling disabled using synthetic inputs. All 271 offline tests, typecheck, build and loopback smoke passed. |
| 23 Dec 2026 | Codex | Reproduced the reported open-list schema mismatch with 50 synthetic records, separated lookup and list validation, added aggregate diagnostics and verified 275 offline tests, typecheck, build and smoke. |
| 23 Dec 2026 | Codex | Added source-aware rate-limit summaries, bounded opt-in CLI pacing, poller cooldown skipping and 22 synthetic regression cases. Verified 297 offline tests, typecheck, build, loopback smoke and the extended disposable PostgreSQL 17 suite twice. |
| 23 Dec 2026 | Codex | Day 2, Commit 6. Added migrations 003–004, encrypted persistence, suppression, leases and shared quota coordination. Remediated confirmation, opt-out, PIN and cooldown handling. Verified 308 offline tests, typecheck, build, smoke and disposable PostgreSQL 17. |
| 23 Dec 2026 | Codex | Day 2, Commit 7. Implemented both evaluator hooks and the deterministic conversation service. Reproduced and fixed three review findings covering deadline resource cleanup, confirmation parsing and rejected proposal saves. Added synthetic 429 and cancellation tests. Verified 30 focused tests, 319 offline tests, typecheck, build, loopback smoke and isolated PostgreSQL integration. |
| 24 Dec 2026 | Codex | Commit 8 shipment inspection. Added a GET-only schema sample on shared quota coordination and 21 synthetic regressions for privacy, identity, deadlines, quota and path validation. Verified 340 offline tests, typecheck, build, loopback smoke and isolated PostgreSQL 17 integration. |
| 24 Dec 2026 | Codex | Commit 8 re-attempt execution. Added migration 005, exact-action dispatch, verified receipts, and bounded recovery. Verified 209 focused tests, 355 offline tests, typecheck, build, loopback smoke and isolated PostgreSQL 17 integration. Live execution remains gated on documented evidence. |
| 24 Dec 2026 | Codex | Prompt 10 acceptance audit. Expanded deterministic date, transport, restart, budget, authorization and privacy coverage. Verified 185 focused tests, 365 offline tests, typecheck, build, bundle sentinel scan, loopback smoke and isolated PostgreSQL 17 integration. |
| 24 Dec 2026 | Codex | Added the operator evaluator verifier with a dedicated local synthetic fixture, trusted-origin and mutation gates, optional isolation and sanitized summaries. Verified 384 offline tests, typecheck, production build, loopback smoke and actual evaluator HTTP against isolated PostgreSQL 17. |
| 24 Dec 2026 | Codex | Fixed the standalone verifier's ESM evaluation cycle by separating the CLI entry from the shared verifier. Verified both npm commands on Node 24 with disposable PostgreSQL and added subprocess checks for exit status, sanitized JSON, safety gates and schema cleanup. |
| 24 Dec 2026 | Antigravity | Remediated Commit 8 findings M1, M2, M3, H3 and H6. Added migration 006 for distinct pre-dispatch deferral outcomes and events, explicit pre-dispatch lease release/blocking (and excluded blocked re-attempts from queue claims), recovery rotation for starvation, POST 429 metadata/cooldown preservation across deadlines and default discarding of unused HTTP 200 POST bodies with opt-in bounded `readBody`, plus gated `--discover-contract --allow-write` discovery in `tms:shipment-inspect`. Verified 65 focused tests, 391 offline tests, strict typecheck, build, loopback smoke, isolated PostgreSQL 17 integration and both synthetic `eval:verify` commands. |
