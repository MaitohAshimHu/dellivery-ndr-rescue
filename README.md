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
| Database foundation | Isolated PostgreSQL passed fresh installation through 009, upgrade from 008 with legacy actions preserved and repeat execution. |
| Read-only TMS AWB reader | Implemented and tested with synthetic responses. A valid lookup uses credential-scoped GETs with a shared rolling quota, deadline-aware read retries, a four-second attempt cap, a 2 MiB streamed body limit, exact AWB matching and runtime response validation. |
| TMS reliability | PostgreSQL coordinates admission of 30 attempts/minute per credential, with background admission capped at 24 total attempts and six slots reserved for interactive calls. Up to three read attempts, shared 429 cooldown and cancellation. |
| Manual TMS tools | Implemented and locally tested. `npm run --silent tms:inspect` discovers NDR response shapes and `npm run --silent tms:verify` exercises the typed NDR reader. `npm run --silent tms:shipment-inspect` projects allowlisted shipment and timeline metadata. All three use the shared PostgreSQL quota. |
| Demo ingestion | Paginated read-only sync, durable recovery, replay, opt-in paced CLI and background polling. Operator-reported live ingestion and recovery passed. |
| Sandbox contract | The operator observed HTTP 201 fixture creation, one open unreachable NDR, HTTP 200 re-attempt and a new `reattempt_scheduled` timeline event. The exact appointment and action key were absent from the reported matching paths. |
| Evaluator API | Both exact POST hooks share a deterministic conversation service behind `EVAL_ENABLED=true` (off by default). It supports five openings in English, Hinglish, Devanagari Hindi and Tamil script. When enabled, the hooks use the sandbox re-attempt adapter, require a corroborated booking before reporting success, and allow one bounded immediate same-key retry. |
| Live sandbox acceptance | On 24 December 2026, operator-run verification passed live re-attempt acknowledgement, immediate identical-key replay deduplication, repeated confirmation deduplication and two-tenant isolation on fresh synthetic sandbox fixtures. Long-term idempotency retention and action-specific restart reconciliation remain unverified. |
| Address correction | Local evaluator tests with PostgreSQL and fake transport cover four fields, PIN replacement, confirmation, one targeted write and a durable receipt. The default evaluator collects and corrects drafts, checks PIN serviceability and shows a checked preview. A fresh Commit 14 operator-run synthetic probe (Node 24.24.0) observed a 3-of-4 baseline (lacking `landmark`), HTTP 200 mutation, matching four-field receipt and GET, `ndr` lifecycle status, one new `address_updated` event, `observed_address_transition: true` and no matching request identifier (`ok: false`). Runtime shipment address writes remain gated pending completion-adapter wiring and evaluator verification. |
| Prepaid, returns and STOP | The evaluator presents confirmed prepaid and return requests, asks one persisted dispute question, and submits the documented mutations. STOP suppresses outreach immediately and queues one remote opt-out per shipment. Earlier Commit 12 probes left prepaid and opt-out unconfirmed and stopped before RTO write; fresh Commit 14 operator-run synthetic probes (Node 24.24.0) observed `cod` → `prepaid_pending` with one `payment_link_sent` event and payment-link fields (completion unverified), RTO status/event change to unrecognized values (semantics unverified), and `opted_out` `false` → `true` with one unrecognized event; all returned `ok: false`. These are contract findings, not end-to-end evaluator acceptance. Phase 03 remains open until runtime adapters are wired and verified. |
| Gemini scheduling clarification | Implemented behind `GEMINI_ENABLED=true`. The evaluator uses fixed scheduling categories for eligible ambiguous turns and caps HTTP 429 cooldown at one day. Commit 13 passed 6/6 offline and 2/2 live synthetic cases (max 1359 ms, 237 total tokens), including AQ.-style API key compatibility. Real-world customer conversation accuracy remains unverified. |
| Remaining scope | Customer web chat, live evaluator address writes, operations console, external reminders and evaluation against the 300 sample conversations remain open. |
| Hosted preview | Cloud hosting (AWS) deployment, persistent production PostgreSQL configuration, HTTPS evaluator verification, proxy access-log redaction and fresh-browser verification remain pending. No public hosted URL or demo credentials are published yet. |

**Phase 02 verification (24 Dec 2026)** — Automated offline (408 tests across 11 files), strict typecheck, production build, loopback smoke, isolated PostgreSQL 17 integration and both synthetic evaluator verification modes passed, including mocked lost-response recovery, exact reconciliation, inconclusive evidence, repeated confirmation and cross-tenant isolation. Separately, operator-run live sandbox checks on 24 December 2026 passed immediate identical-key replay (`ok: true`, `same_key_and_body: true`, `acknowledged: true`, `replay.schedule_delta: 0`) and live evaluator verification with two-tenant isolation (`ok: true`, cross-credential `404`/`404`, second-tenant start `200`, `booking_delta: 1`, `bookings_after_repeat: 1`). Live evidence does not establish long-term idempotency-key retention, independently returned date/slot fields, action-specific correlation IDs in timeline events, or guaranteed reconciliation of ambiguous historical writes after a delayed restart. See the [Foundation](docs/phases/01-foundation.md) and [TMS integration](docs/phases/02-tms.md) checklists.

**Commit 10 local verification (24 Dec 2026)** — On Node 24.24.0, 69 focused conversation tests and 455 offline tests across 11 files passed, with strict typecheck, production build and loopback smoke. Isolated PostgreSQL 17 passed all 20 openings, verified receipts in four languages and four COD competing-action denials. The synthetic verifier returned two cross-tenant 404s, one new booking and one total after repeat. Live and hosted checks for the expanded scope remain pending.

**Commit 11 local verification (24 Dec 2026)** — Node 24.24.0 passed 250 focused address, conversation and re-attempt tests and 604 offline tests across 12 files. Typecheck, build, loopback smoke, the offline probe and isolated PostgreSQL 17 passed. Database checks include fresh, upgrade and repeat migration through 008, read-only evaluator PIN validation, concurrent confirmation, and a matching shipment after an unconfirmed write. Synthetic scheduling isolation returned two cross-tenant 404s and one booking after repeat. Operator-run sandbox evidence is recorded below.

**Commit 12 acceptance verification (25 Dec 2026)** — Node 24.24.0 passed
310 focused tests, 664 offline tests across 13 files, strict typecheck, build,
loopback smoke, isolated PostgreSQL 17.12, synthetic evaluator isolation and
all four offline probes. The [Phase 03 checklist](docs/phases/03-agent.md)
records synthetic and operator-run evidence separately.

**Commit 13 verification (25 Dec 2026)** — 744 automated tests passed
across 14 files, including 80 focused Gemini tests; strict typecheck,
production build and `git diff --check` passed. The offline Gemini probe
passed 6/6 evaluation cases across four languages, skipped eight ineligible
messages and fell back on a conflicting suggestion and an abstention. The
live synthetic Gemini probe passed 2/2 cases (max latency 1359 ms, total
tokens 237), verifying AQ.-style API key compatibility. Independent AGY
review: GO. Prior local checks on Node 24.24.0 also passed loopback smoke,
the PostgreSQL 17.12 suite and synthetic evaluator isolation (404/404 and
one booking after repeat). Real-world customer conversation accuracy,
outstanding TMS evidence and hosted acceptance remain unverified.

**Phase 03 acceptance review** — On Node 24.24.0, the initial acceptance pass
ran 750 automated tests across 14 files, strict typecheck, production build,
loopback smoke, isolated PostgreSQL 17.12 and synthetic evaluator isolation,
verifying that switching to scheduling retires an active address proposal,
plus all four offline TMS probes and 6/6 offline Gemini cases. A subsequent
Commit 14 discovery-attribution hardening pass ran 800 automated tests across
15 files under Node 26.12.0 (strict typecheck, production build, all four
offline probes and `git diff --check f3086c4`). Independent AGY (Helium XHigh)
discovery review then returned **GO FOR SYNTHETIC SANDBOX DISCOVERY**, with
independent verification of **800 tests across 15 files** and all four offline
probes under **Node 24.24.0**. Final Node 24.24.0 gates also passed:
`npm run smoke` (loopback port `39987`), `npm run test:db` (isolated
PostgreSQL 17.12, migrations `001`–`009`) and synthetic
`eval:verify -- --synthetic --allow-write --check-isolation` (`404`/`404`,
`isolation_start: 200`, `booking_delta: 1`, `bookings_after_repeat: 1`).
Separately, the operator ran all four authorized synthetic sandbox probes
under Node 24.24.0 (all returned `ok: false`); those findings are recorded
below and in the [Phase 03 checklist](docs/phases/03-agent.md) as contract
discovery observations, not end-to-end evaluator acceptance. Phase 03 remains
open pending runtime address-writer and delivery-evidence adapters, RTO
response semantics, real-world interpretation accuracy and hosted acceptance.

## Proposed Architecture

```mermaid
flowchart TD
    A[TMS NDR Events] --> B[Event Ingestion]
    B --> C[Conversation Orchestrator]
    C --> D[Customer Chat]
    D --> E[Deterministic Intent and Language]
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
| AI inference | Gemini Developer API, optional structured scheduling clarification |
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
- [x] Durable conversation state and shared quota coordination (locally tested)
- [x] Evaluator hooks and initial English re-attempt conversation (locally tested)
- [x] Controlled live sandbox re-attempt acknowledgement, immediate same-key replay and two-tenant isolation (operator-verified 24 Dec 2026)
- [ ] Hosted HTTPS acceptance, proxy access-log privacy and production deployment
- [ ] Full conversation orchestration and customer web chat
- [x] Deterministic multilingual openings, interpretation and stale-confirmation checks (offline tests)
- [x] Verify multilingual booking and migration 007 on disposable PostgreSQL
- [x] Local address workflow with synthetic transport and migration 008
- [x] Confirmed prepaid and RTO requests, dispute clarification and evaluator opt-out synchronization
- [ ] Establish exact provider completion evidence for prepaid, RTO and opt-out
- [x] Verify sandbox PIN response shape and connect the evaluator PIN reader
- [ ] Verify the address mutation contract, then verify live evaluator write-back
- [ ] Operations console and human takeover
- [x] Opt-in Gemini scheduling clarification with local input allowlisting and simulated verification
- [x] Operator-run synthetic live Gemini contract verification
- [ ] Measure interpretation quality on representative customer conversations
- [ ] Automated evaluation harness on supplied conversations and performance measurement

## Local Development

### Prerequisites

- Node.js 24.x
- npm
- Git
- PostgreSQL 17 (required for `npm run test:db`, `npm run db:init`, evaluator hooks, ingestion and shared quota coordination)

### Installation and build

```bash
npm ci
cp .env.example .env
npm run dev
```

The development server runs at `http://127.0.0.1:5173`. Production build and start:

```bash
npm run build
npm start
```

No public hosted URL or demo login credentials are published yet.

### Testing and synthetic verification

```bash
npm run check
npm run smoke
```

### Optional Gemini scheduling clarification

The evaluator always parses locally first. For an ambiguous scheduling phrase
in an open unreachable or future-delivery conversation without a stored proposal revision,
the allowlist can send a language category, an ambiguity cue, relative day
offsets and slot categories. Gemini can suggest asking about the date or slot.
The evaluator checks every suggestion against current local evidence and uses
the existing localized prompts. It keeps the usual deterministic reply on
provider failure or abstention. STOP and address collection use the local flow.

| Server setting | Default | Purpose |
|---|---|---|
| `GEMINI_ENABLED` | `false` | Use literal `true` to enable Gemini for eligible evaluator turns. |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Approved model identifier. Model access depends on the operator's Gemini project. |
| `GEMINI_API_KEY` | Unset | Server-side Gemini Developer API key (16–256 chars: letters, digits, `.`, `_`, `-`). |

The offline probe stays isolated from `.env` and uses simulated responses.
The live operator probe loads `.env` (shell exports take precedence), sends at
most two invented scheduling hints and prints aggregate results, latency and
reported token counts.

```bash
npm run --silent gemini:verify -- --offline
GEMINI_ENABLED=true node --env-file-if-exists=.env scripts/gemini-verify.ts --live
```

See the [runtime flow and process limits](ARCHITECTURE.md#6-ai-and-business-logic)
and the [input privacy boundary](docs/SECURITY.md#runtime-gemini-privacy-boundary).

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
command twice to check repeatability. An installation through 008 applies only 009. Keep the migration ledger and previously applied files intact.

```bash
npm run db:init
npm run db:init
```

### Persistence and quota configuration

Apply migrations through `db/009.sql` with the command above before running the evaluator or recovery command.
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
delivery remains future work.

### Evaluator API

The existing `EVAL_ENABLED` setting defaults to `false`. Set it to literal
`true` to register the two evaluator POST routes. Both return HTTP 404 when
disabled. The enabled service requires `DATABASE_URL`, `IDENTITY_HMAC_KEY`,
`DATA_ENCRYPTION_KEY` and migrations through 009. The start request supplies
its own TMS key. Demo polling remains independently configured.

The [evaluator lifecycle](ARCHITECTURE.md#implemented-evaluator-lifecycle)
documents the exact envelopes, response errors and service behavior.

| Authenticated open NDR | Opening | Action policy |
|---|---|---|
| `CUSTOMER_NOT_REACHABLE` | Ask when the customer is available | Re-attempt after confirmation |
| `FUTURE_DELIVERY_REQUESTED` | Ask for a later date and slot | Re-attempt after confirmation |
| `ADDRESS_ISSUE` | Ask for house/street, landmark, city and PIN | Collect locally and validate PINs for identified customers. Default evaluator presents a checked preview while writes remain gated |
| `CUSTOMER_REFUSED` | Ask whether the customer accepts or refuses the delivery | Direct the unresolved issue to seller support |
| `COD_NOT_READY` | Offer prepaid conversion or a new slot | Re-attempt on an explicit scheduling request when there is no competing action |

Openings use the persisted preference for English, Hinglish, Devanagari Hindi or
Tamil script. Missing and unknown preferences prompt a language choice. A
recognized first request can proceed immediately. Explicit requests and clear
language evidence update the stored preference. A neutral acknowledgment leaves
it in place across restarts. An unidentified customer receives an empty opening
and may initiate a turn. A repeated verified start before inbound activity
returns the same stored greeting and original grant.

A complete date and slot produce a versioned presentation. Dates use the IST
window through day three, excluding Sundays. A fresh confirmation creates one
immutable action before the POST. After a correction, the customer must restate
the current date and slot. Switching to an incompatible request or cancelling
invalidates an outstanding proposal. The evaluator saves a localized booking
reply only after verification, atomically with closure. A repeated confirmation
or `booking status` can return the stored receipt. Explicit opt-out suppresses
local outreach immediately and records deduplicated local opt-out work. The
evaluator returns an empty message list for the accepted opt-out.

A synchronous HTTP 200 receipt can contribute evidence when it contains the
exact AWB and carries no explicit rejection or pending signal. The evaluator also checks a matching shipment timeline before
dispatch and after the acknowledgement. A clean baseline followed by exactly
one `reattempt_scheduled` event corroborates the receipt. Discovery, the evaluator
and the verifier share the same case, whitespace and hyphen normalization for
this event. Fields the
provider includes for the appointment or idempotency key must agree with the
stored action. Generic shipment status, old events and timeline growth without
an acknowledgement cannot confirm the action.

After a connection loss, timeout or HTTP 500/502/503/504, the original
evaluator turn checks for action-specific shipment evidence. If that evidence
does not settle the action and time remains, it can send the exact saved
request and `Idempotency-Key` once more. The second POST consumes a fresh
quota reservation and requires a valid lease, grant, consent and appointment.
The retry authorization and second dispatch marker commit together. Ordinary
4xx responses and HTTP 429 do not trigger this retry.

A successful same-key response still needs the normal receipt and shipment
verification. A negative replay response alone cannot rule out a write on the
first attempt. An unresolved outcome stays in review. After a restart or
later turn, the sandbox recovery path uses shipment GETs for previously
marked actions. Immediate identical-key replay was verified on a fresh sandbox
fixture on 24 December 2026 (`same_key_and_body: true`, `acknowledged: true`,
`schedule_delta: 0`). Long-term idempotency-key retention and action-specific
correlation fields in timeline events remain unverified.

### Local address workflow and contract probe

For an identified `ADDRESS_ISSUE` conversation, send labeled fields separated
by semicolons or answer one field at a time. The encrypted draft keeps
`line`, `landmark`, `city` and a six-digit `pin` starting with 1–9. The address
POST maps these to `line1`, `landmark`, `city`, `pincode`. A rejected PIN needs
replacement. An unavailable check permits retry. The default evaluator uses
the recovered evaluator credential and shared quota to check a complete
draft's PIN. It presents a checked address with an availability notice in
place of a confirmation prompt. An attempted confirmation cannot create an
action or send an address POST. With a write-capable synthetic adapter,
each edit supersedes the confirmation phrase and confirmation checks the PIN
again. A recognized switch to scheduling also retires the address proposal.
Verified updates have a durable receipt. Uncertain writes go to
review without replay.

Run `npm run test:db` for both evaluator hooks with synthetic transport.
Run `npm run --silent phase3:probe` for the offline contract fixture.
The operator-only command below requires the existing server-side
`TMS_API_KEY`, `DATABASE_URL`, `IDENTITY_HMAC_KEY` and optional `PG_CA_FILE`
for shared quota. It can create a fresh sandbox NDR and change its address.

```bash
npm run --silent phase3:probe -- --sandbox --case address --allow-write
```

The probe shares the evaluator's PIN decoder. It requires an exact string
PIN match and a boolean serviceability result while ignoring harmless
provider metadata. Before the mutation, it requires a matching shipment with a
comparable four-field address different from the test target. The report
distinguishes an exact address transition from a correlated receipt, and
separately reports a keyed update on read-back. A separate
`--sandbox --case pin-check` mode uses GET only.
Operator-run PIN discovery verified HTTP 200 and a matching serviceable PIN
with extra metadata.

Two earlier operator-run synthetic address probes (Commit 11) returned HTTP 200 for the POST and
independent shipment GET. Both reported `shipment_matches: true`,
`receipt_correlated: false` and `ok: false`. The second also verified the
POST's AWB and four address fields, classified its status as unrecognized
and found no keyed update evidence in the GET. In the Commit 14 operator-run
synthetic address probe (Node 24.24.0), PIN serviceability was verified, the
existing baseline contained `line1`, `city` and `pincode` (lacking `landmark`)
and differed from the requested address, the mutation returned HTTP 200 with
matching shipment identity, receipt and independent GET matched all four
requested address fields, shipment lifecycle status remained `ndr`, exactly
one new `address_updated` timeline event appeared,
`observed_address_transition` was `true`, and no matching request identifier
was observed. The probe returned `ok: false` because the runtime completion
adapter remains incomplete/unverified. These are operator-observed sandbox
contract findings, not end-to-end evaluator acceptance. Live evaluator
address writes and hosted checks remain pending.


### Confirmed prepaid, returns and STOP

A COD customer can ask about prepaid, request a prepaid conversion or choose
another eligible appointment. A refusal can lead to a return proposal. The
service asks once per conversation when the customer disputes an order. A
customer who changes their mind about a refusal can request delivery review.
The service issues a separate confirmation command with an action name and
proposal revision, in the current language. A confirmation expires after 15
minutes. The transport system handles payment links. Payment-mode confirmation
does not indicate payment collection. A verified return resolves the
conversation with the return outcome.

An authorized STOP commits local suppression before the bounded remote attempt.
The evaluator stays silent. The production server processes up to four eligible
evaluator opt-out rows per 15-second scan using background quota. It can use a
valid grant from the same tenant while sending the stored shipment's AWB. An
expired pre-dispatch lease can be reclaimed. Expired marked leases become
uncertain. A marked write has no automatic replay. Requests that lack verified
completion evidence go to review.

The following commands are for operator-run sandbox discovery. Each needs an
authorized sandbox key and the configured PostgreSQL quota coordinator. Each
creates a fresh synthetic shipment, checks the matching open NDR under the same
key, reads its initial state, attempts one mutation and reads back the result.

```bash
npm run --silent phase3:probe -- --sandbox --case prepaid --allow-write
npm run --silent phase3:probe -- --sandbox --case rto --allow-write
npm run --silent phase3:probe -- --sandbox --case opt-out --allow-write
```

Use `--offline --case <prepaid|rto|opt-out>` for an in-process fixture.
Live discovery reports fixed status categories, field types, counts and
identity or state comparisons. The prepaid probe requires a COD baseline.
Probes stop at a recognized terminal or already-applied baseline. A bounded
timeline summary counts candidate action events and separately counts those
with the exact attempt key. The labels are diagnostic candidates. Their
provider meanings and their sufficiency for completion still need verification.
A result with
`classification: "unconfirmed"` and `missing: "verified_exact_effect"`
means the request or state inspection did not establish the exact effect.
A required baseline timeout or shipment mismatch defers an unmarked prepaid or
return request. An opt-out can proceed after local suppression even if optional
evidence is unavailable. Marked HTTP 401, 403 and 404 are inconclusive. The
probes skip immediate read-back on HTTP 429 and report the cooldown category.

Earlier Commit 12 operator probes for prepaid and opt-out received HTTP 200 on both the POST
and the independent shipment GET. Identity matched and timeline count grew
from one to two in each case, without the intended state transition, and the
RTO probe stopped before POST on baseline HTTP 500. In the subsequent
Commit 14 operator-run synthetic sandbox probes (Node 24.24.0):

- **Prepaid:** matching synthetic fixture and COD baseline; mutation and
  read-back HTTP 200; `payment_mode` changed from `cod` to `prepaid_pending`;
  exactly one new `payment_link_sent` event; payment-link field present in
  receipt and read-back; payment initiation observed, payment completion
  unverified.
- **RTO:** matching synthetic fixture; baseline, mutation and read-back
  HTTP 200; shipment status changed from `ndr` to an unrecognized status; one
  new unrecognized event appeared; exact return semantics remain unverified.
- **Opt-out:** matching synthetic fixture; baseline `opted_out` was boolean
  `false`; receipt and independent read-back `opted_out` were boolean `true`;
  mutation and read-back HTTP 200; remote suppression state observed; one new
  unrecognized timeline event.

All four Commit 14 probes (including address) returned `ok: false` because
current runtime completion adapters remain incomplete or unverified. These
are operator-observed sandbox contract findings, not end-to-end evaluator
acceptance. The default evaluator keeps unfamiliar completion evidence in
review; the existing evaluator PIN and address preview remain available.

### Bounded re-attempt recovery

Use the configured application database after applying 009.

```bash
npm run --silent tms:reattempt-recover
```

The manual pass inspects up to ten marked actions within a 22-second budget.
It moves expired marked leases to uncertain and uses the original unexpired
grant for shipment GETs. Output is aggregate counts. It never sends a POST.
Unresolved actions stay in the ops queue. A later authorized turn can reclaim
an unmarked lease.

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

Start the application with `EVAL_ENABLED` set to `true` and migrations
through 009. The verifier targets `http://127.0.0.1:3000` by default and uses
the same shared quota configuration as the application. Set `TMS_API_KEY`
for the verification command. Set `EVAL_VERIFY_SECOND_TMS_API_KEY` only for
the optional two-credential test. Each invocation creates its own fixture.
Use credentials authorized to create and schedule a synthetic sandbox shipment.

```bash
npm run --silent eval:verify -- --allow-write
npm run --silent eval:verify -- --allow-write --check-isolation
```

A hosted target requires HTTPS and explicit origin approval.

```bash
npm run --silent eval:verify -- --allow-write --check-isolation \
  --origin=https://your-evaluator.example --trusted-origin=https://your-evaluator.example
```

A successful run requires an empty booking baseline, one verified appointment
after confirmation, and one schedule event after repeating confirmation.
The live verifier counts `reattempt_scheduled` events on the exact shipment
and requires the evaluator's exact appointment reply. The synthetic verifier
also checks stable identifiers and appointment fields from its mock provider. Isolation additionally requires two
cross-credential 404 responses and a separate second-tenant conversation. The
verifier stops on a rate limit, validates that the fixture is an exact open NDR,
and rejects redirects. An inconclusive run can still have created a fixture or
dispatched a re-attempt. Use the sanitized discovery command and provider
documentation to establish field semantics before changing the evidence rules.

For a previous failure, use the operator database connection configured
through PostgreSQL client settings to run the read-only 24-hour summary.

```bash
psql -X -v ON_ERROR_STOP=1 -f scripts/tms-reattempt-diagnostics.sql
```

It reports aggregate action states, dispatch markers, attempt counts, safe
event types and active cooldown counts. A dispatch marker precedes the POST.
`/api/health` always returns the preview label. The evaluator logs sanitized
stage, outcome and upstream HTTP status where available. Share those categories
and the aggregate SQL output for the failed run. Successful route availability
and booking acceptance use the evaluator verifier.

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

### Manual shipment timeline inspection

Run from the repository root with the configured demo `TMS_API_KEY` and
the existing PostgreSQL quota settings. Migration 004 is the minimum quota
schema for this inspector. The current application schema is 009.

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
using shared PostgreSQL quota admission and cooldown for every request, fresh
`Idempotency-Key` values for the two distinct POSTs, four-second request caps
and 2 MiB bounded JSON parsing. The report contains sanitized response shapes,
allowlisted enum labels and field paths where the expected date, slot and key
match on the same event. `[unlisted]` marks a match under a field whose name
is outside the output allowlist. The report omits raw field values and names
outside the allowlist. A dropped or ambiguous re-attempt response can still
produce a read-only after sample. The NDR lookup can retry transient HTTP 5xx within its read budget. HTTP 429 and redirects stop the procedure.
Use the result to ask the provider which field names and status or event values
prove a successful appointment, and how a timeline row links to a specific
request after a lost response.

### Verify identical-key replay on a fresh sandbox shipment

With the configured sandbox credential and shared PostgreSQL settings, run
one replay probe on a disposable fixture.

```bash
npm run --silent tms:shipment-inspect -- --discover-contract --allow-write --verify-replay
```

The command creates its own shipment and requires a clean baseline, a
validated first receipt and exactly one schedule event before issuing the
same serialized POST and key once more. A passing report shows `ok: true`,
`same_key_and_body: true`, `acknowledged: true`, and `schedule_delta: 0` in
the replay result. The final snapshot is sampled after a short visibility
delay. This checks immediate duplicate prevention within that observation,
and a usable replay receipt. It establishes no retention window or
long-term guarantee. The probe does not accept an existing shipment ID.

### Compare direct and evaluator sandbox writes

Restart the updated application with the same evaluator and quota database
configuration. Run the sequence on the same IST business date with the same
authorized `TMS_API_KEY` in the operator shell. The first command reads the
latest eligible uncertain shipment for that credential. It can update quota
accounting and leaves the action and provider shipment untouched. The other
two commands each create a new fixture and make their initial re-attempt once.

```bash
npm run --silent tms:reattempt-recover -- --inspect-latest
npm run --silent tms:shipment-inspect -- --discover-contract --allow-write
npm run --silent eval:verify -- --allow-write
```

Compare the direct `receipt` and `snapshot` output with the evaluator's receipt,
baseline and reconciliation diagnostics and the verifier's
`shipment_snapshots`. Confirm matching IST day offsets and valid slots.
Compare total timeline rows, literal and normalized schedule counts,
unrecognized events and the receipt's rejection or pending flags. A matching
shipment identity restricts the comparison to the intended record. If the
same-AWB response remains unchanged in both the after snapshot and the later
read-only inspection, obtain the provider's interpretation of the sanitized
receipt classification and its schedule visibility contract.

## Pilot data and analysis boundaries

The organizer-supplied pilot pack includes client requirements and briefing
documents, a kickoff transcript, approximately 2,000 NDR events and
approximately 300 sample customer conversations. Those source files are not
redistributed in this repository and are not required to install, build or run
the automated test suite.

Contributors who hold the organizer-provided files locally can generate
aggregate counts with the local profiling utility:

```bash
npm run pilot -- /path/to/extracted-pilot
```

`scripts/profile-pilot.mjs` reads `ndr_events.jsonl` and
`sample_conversations.jsonl` locally and prints fixed-bucket aggregate JSON
counts only (never message text, AWBs or customer identifiers):

- Event count and distinct brand count.
- NDR reason distributions (`CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`,
  `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`, `other`).
- Customer language preferences and missing-preference counts.
- Conversation count, total customer message count and unique turn sequences.
- Conversation language counts and expected outcome (`gold.action`) distributions.
- PIN rejection test cases (`firstPinMustBeRejected`).

Aggregate profiling is distinct from requirements interpretation, automated
evaluation and runtime inference:

1. **Dataset profiling:** local fixed-bucket counts over the supplied JSONL files.
   It is not model training, fine-tuning, semantic evaluation or full
   verification of all conversations.
2. **Requirements interpretation:** translating briefing notes and operational
   constraints into system design, rules and checklists.
3. **Automated evaluation:** replaying the 300 sample conversations against
   expected outcomes remains planned work (Phase 05); no accuracy figure is
   claimed yet.
4. **Simulated inference verification:** injected Gemini responses exercise six
   invented scheduling cases and the privacy and authorization boundaries.
5. **Runtime inference:** the optional Gemini adapter receives fixed scheduling
   features. Live model behavior and accuracy remain unverified.

The supplied pilot dataset is not assumed to represent live production traffic
or to be suitable for unrestricted external processing.

## Known limitations and verified provider boundaries

Operator-run sandbox checks (24 December 2026) established ordinary re-attempt
acknowledgement, one observed `reattempt_scheduled` event, repeat-confirmation
deduplication, immediate identical-key replay deduplication and two-credential
tenant isolation on fresh synthetic fixtures. They do **not** establish:

- Long-term idempotency-key retention windows.
- Independently returned appointment date and slot fields in observed provider
  responses.
- Action-specific correlation identifiers in observed timeline events.
- Guaranteed reconciliation of ambiguous historical writes after a delayed
  process restart.

Lost successful responses were tested using synthetic transport and PostgreSQL
integration tests, not a live dropped TCP response experiment. A scheduled
re-attempt does not prove successful physical delivery.

Current product scope limits:

- The evaluator checks PIN serviceability and previews the validated address.
  Live address writes await evidence that the provider completed the specific
  mutation. Prepaid conversion, RTO and remote opt-out requests use documented endpoints. Customer success replies for those actions require evidence of the exact effect. Phone-number changes remain outside automated writes.
- Customer web chat, operations console and external reminder delivery remain
  planned. The optional Gemini path covers a narrow set of scheduling phrases.
- Hosted HTTPS deployment, reverse-proxy access-log redaction, persistent
  backups and production retention scheduling remain pending.

## Engineering Documentation

- [Discovery and Requirements](docs/discovery.md)
- [System Architecture](ARCHITECTURE.md)
- [Implementation Plan](docs/PLAN.md)
- [Engineering Decisions](docs/DECISIONS.md)
- [Security Considerations](docs/SECURITY.md)

## AI Usage Log

This repository used AI coding assistants during development, debugging,
test generation, review and documentation preparation. The status and phase
checklists record operator-run TMS sandbox checks. Runtime Gemini clarification
is a separate, opt-in feature verified with simulated responses and a 2/2
live synthetic operator probe.

| Date | Tool | Engineering activity | Verification |
|---|---|---|---|
| 21 Dec 2026 | ChatGPT / Codex | Requirements interpretation, architecture planning, scaffolding, implementation assistance and local aggregate profiling utilities (`scripts/profile-pilot.mjs`). | Local unit tests, typecheck, build and loopback smoke. |
| 22–23 Dec 2026 | Codex | TMS integration, bounded JSON parsing, shared rolling quota and ingestion with checkpoints, migrations `001`–`004`, encrypted persistence, evaluator workflow, implementation assistance, debugging and regression testing. | Offline tests, typecheck, build, smoke and isolated PostgreSQL 17 integration (synthetic TMS). |
| 24 Dec 2026 | ChatGPT / Codex / Antigravity | Phase 02 adapter, migrations `005`–`006`, recovery and review. Commit 10 included ChatGPT planning, Codex multilingual routing and migration `007`, and Antigravity read-only review. Commit 11 included ChatGPT planning, Codex address handling and final integration review, and Antigravity PIN diagnostics, response compatibility, tests and docs. | Offline, build, smoke, isolated PostgreSQL 17 and synthetic isolation checks. Final Commit 11 review passed 250 focused and 604 offline tests plus the offline probe. |
| 24–25 Dec 2026 | Codex | Commit 12 implementation and synthetic verification for action-bound prepaid and returns, dispute clarification, remote opt-out recovery, migration 009, probe tooling and acceptance corrections. | Focused and offline tests, build, smoke, PostgreSQL 17, synthetic isolation and offline probes passed. The operator ran the live probes. |
| 25 Dec 2026 | Codex / Antigravity | Commit 13 implementation of allowlisted scheduling hints, bounded Gemini REST integration, deterministic clarification validation, AQ.-style API key compatibility fix, synthetic tests, live-probe docs and independent AGY review. | 744 automated tests (80 focused Gemini), 6/6 offline and 2/2 live synthetic Gemini cases passed (max 1359 ms, 237 tokens). Independent AGY review: GO. Real-world customer conversation accuracy, outstanding TMS evidence and hosted acceptance remain unverified. |
| 25 Dec 2026 | Codex / Antigravity | Commit 14 Phase 03 acceptance review, stale address confirmation and Gemini cooldown fixes, sanitized TMS probe diagnostics, discovery-attribution hardening, independent review (GO FOR SYNTHETIC SANDBOX DISCOVERY), documentation of operator-run synthetic probe findings (manual operator execution excluded from AI activity) and final verification gates. | Earlier local acceptance (Node 24.24.0): 750 tests (14 files), typecheck, build, smoke, PostgreSQL 17.12, synthetic isolation and offline probes. Attribution hardening pass (Node 26.12.0): 800 tests (15 files), typecheck, build, four offline probes and `git diff --check f3086c4`. Independent verification (Node 24.24.0): 800 tests (15 files), four offline probes, `npm run smoke`, `npm run test:db` (migrations `001`–`009`), synthetic `eval:verify -- --synthetic --allow-write --check-isolation` and `git diff --check`. Phase 03 remains open. |
