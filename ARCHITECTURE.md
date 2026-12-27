# Dellivery NDR Rescue architecture

**27 December 2026** · [Setup and verification](README.md) · [Decision record](docs/DECISIONS.md) · [Security](docs/SECURITY.md) · [Acceptance](docs/verification.md)

The first design question came from the TMS team. If the courier system accepts a booking and the response goes missing, what should a second confirmation do? The service saves the exact request before dispatch, checks the shipment for evidence and keeps uncertain outcomes available for review. This lets the desk distinguish a request that never left the application from one that may already have reached the courier.

## System boundaries

One Node.js 24 process serves a Hono API and the built React application. Vite serves the preview during development. Strict TypeScript shares the request types, and Zod validates data crossing the HTTP and provider boundaries. PostgreSQL 17 holds both conversation state and the coordination records that must survive a restart.

```mermaid
flowchart TD
  E["Evaluator client"] --> H["Hono evaluator routes"]
  H -.->|Optional clarification| G["Gemini clarification and intent hints"]
  H --> C["Conversation service and deterministic policy"]
  U["React and Vite customer chat"] --> B["Hono browser authentication"]
  O["React and Vite operations console"] --> B
  B -->|Bound customer turn| C
  B --> A["Demo inbox, takeover and replies"]
  B --> M["Read-only demo metrics"]
  C -->|Confirmed proposal| D["Guarded action dispatch"]
  C -->|NDR and PIN reads| R["TMS client and shared quota"]
  C --> P[("PostgreSQL 17")]
  A --> P
  M --> P
  W["Opt-out worker"] --> D
  D <--> P
  D --> R
  I["Demo poller"] --> R
  I --> P
  J["Demo opening and durable job worker"] <--> P
  R <--> P
  R <--> T["Sandbox TMS"]
```

The landing page links to customer chat at `/chat`, operator sign-in at `/ops/login` and a standalone scheduling preview at `/preview`. The desk supports `/ops`, `/ops#overview` and conversation links at `/ops/conversations/:uuid`. Browser sessions are restricted to demo data. Evaluator credentials establish a separate scope. See [authentication boundaries](docs/SECURITY.md#browser-authentication).

With the [public demo](docs/SECURITY.md#public-demo) enabled, a deliberate start opens `/demo/ops`. The selected sample links to `/demo/chat/:uuid` in another tab. Guest routes reuse the conversation service, customer history and desk with a separate session and temporary PostgreSQL tables. The desk sees six cases. One cookie binds the workspace and each sample has a separate server-side customer session. Provider clients and background workers have no access to this data.

### Connected browser access

The operator login offers one optional secondary entry. The two modes share the desk, customer interface and turn adapter. `PUBLIC_DEMO_ENABLED` uses the temporary data above. `SANDBOX_DESK_ENABLED` uses [durable assignments](server/persistence/sandbox-desk.ts). The [administrative CLI](scripts/sandbox-desk.ts) reserves one batch before creating fresh fixtures or [selecting preseeded stock](scripts/sandbox-inventory.ts). Only an authorized synthetic tenant can supply the latter. The bounded scan uses open-list pagination, tenant-specific phone references, historical exclusions, exact AWB lookups, independent negative lookups and [shipment checks](server/tms/desk-inventory.ts). It prefers the scenario languages and preserves the original provider preference. A batch needs six independent cases. Existing ingestion and suppression checks apply.

The five-minute reservation window is separate from 45-day stock validity. A new start claims a 20-second check lease under the tenant lock, releases the connection, repeats all provider checks and compares a keyed snapshot. A second locked transaction verifies the same lease, stock age, tenant, capacity, identities, suppression and untouched state. It installs a temporary operator identity, six per-case session digests and the original opening workflow including five reminders and one unassigned handoff. Attempt timestamps remain historical. Contact begins with the first persisted message at assignment. Search, queues, details, history, metrics and writes use the authorized conversation IDs. The 30-minute expiry never extends.

The authenticated operator route `/ops/sandbox-chat/:uuid` is independent of anonymous inventory. An allowlisted staff operator in an explicitly authorized synthetic sandbox can open any eligible conversation in that credential-bound demo tenant. The route reads the original operator session and joins the selected conversation and NDR under the configured tenant fingerprint on history, turn admission and pre-dispatch. It creates no customer grants, conversations or duplicate outreach. The normal customer, evaluator and offline routes cannot exchange these identities.

Both connected paths use the ordinary proposal, confirmation, durable action and provider evidence checks. A 15-second non-overlapping sandbox maintenance pass uses the browser pool, a 12-second budget and the desk binding for silence jobs, delivery recovery, opt-out dispatch and retirement of at most one expired batch. Fixture provisioning runs only from the CLI. Existing workspace resumes, polls and customer tab opens consume no provider requests.

## Implemented evaluator lifecycle

[HTTP adapter](server/eval.ts) · [JSON schemas](shared/contracts.ts) · [Conversation service](server/conversation.ts)

Set `EVAL_ENABLED=true` to register the hooks. Disabled routes return 404. Send `application/json` with only the documented fields. Responses use `Cache-Control: no-store`. The placeholders below illustrate the envelopes.

**Start a conversation** with `POST /api/eval/conversations`.

```json
{"awb":"<shipment-number>","tms_api_key":"<tenant-credential>"}
```

```json
{"conversation_id":"<opaque-continuation-token>","messages":[{"text":"<opening>"}]}
```

**Send a turn** with `POST /api/eval/conversations/{id}/messages`. Substitute the returned `conversation_id` for `{id}`.

```json
{"text":"Tomorrow morning"}
```

```json
{"messages":[{"text":"<localized response>"}]}
```

A 200 response can contain an empty `messages` array. For example, STOP deliberately returns silence. Only action-specific evidence permits a success message.

### Conversation and explicit confirmation

```mermaid
flowchart TD
  T["Authenticated turn"] --> S{"Explicit STOP?"}
  S -->|Yes| X["Suppress and cancel outreach"]
  S -->|No| O{"Current owner"}
  O -->|Human| H["Keep inbound for support"]
  O -->|Bot| V{"Valid actionable details?"}
  V -->|Incomplete| Q["Clarify without writing to TMS"]
  V -->|Yes| P["Present versioned proposal"]
  P -->|Correction| V
  P -->|Explicit confirmation| R{"Current proposal and policy valid?"}
  R -->|No| F["Reject or ask again"]
  R -->|Yes| A["Consume proposal and save one immutable action"]
```

1. **Start.** Use the supplied credential for an exact air waybill (AWB) lookup. Require one matching open NDR with a supported reason. The demo credential is never a fallback. Repeated verified starts reuse the active grant and its original expiry.
2. **Identify.** The trusted Indian TMS field `customer.phone` may contain exactly ten ASCII digits beginning with 6–9. Qualify that form with `+91` and run the same strict validator as for international input. Masked or invalid values cannot establish identity. The tenant-specific HMAC lets ingestion and evaluator lookup apply the same suppression policy.
3. **Interpret.** Resolve the token and check grant, scope, suppression and ownership. Process explicit STOP before ordinary intent. Unidentified customers receive no proactive opening. An inbound message can begin a conversation, but address changes still require a trusted customer reference.
   Weekdays match only the four civil dates from `deliveryWindow()` in Asia/Kolkata. A request can supply either date or slot first. Explicit forward-looking delivery requests disambiguate kal. Bare ambiguous words require clarification. Failure and tracking questions use the authorized NDR reason and can repeat a current proposal without confirming it or requesting tracking. The existing booking-status command still supports action recovery. A direct request for an agent in an open browser chat can queue an unassigned handoff when no action is pending or under review. Evaluator support requests direct customers to the seller.
4. **Present.** Store an encrypted draft. A complete valid proposal gets a version and a localized preview. Corrections supersede the old version. A request to switch from an address correction to scheduling retires the address proposal even though that NDR cannot be rescheduled.
5. **Confirm.** Recheck the current proposal, policy and authorization. Consume the proposal and insert one immutable action in the same transaction. A repeated confirmation can retrieve the existing result.
6. **Dispatch and settle.** Claim the action, check the shipment baseline, obtain quota and revalidate the lease, grant, ownership, suppression and current action. Commit the dispatch marker before sending the POST. Verify the result before saving the customer receipt. No database transaction spans provider requests, inference or retry waits.

The continuation ID is a 43-character bearer credential. Redact the path segment in server and proxy logs. Request limits are 64 KiB for the body, 128 characters for the AWB, 4,096 for the key and 8,192 for message text. Invalid input, oversized bodies and wrong media types return 400, 413 and 415. Other outcomes include 401 for rejected credentials, 404 for unavailable sessions or shipments, 409 for conflicts, 429 for quota, 502 for upstream errors, 503 for unavailable dependencies and 504 for timeout.

## What counts as a successful change?

[Re-attempts](server/tms/reattempt.ts) · [Address flow](server/address-turn.ts) · [Delivery dispatch](server/delivery-dispatch.ts) · [Sandbox evidence](server/tms/sandbox-delivery.ts) · [Shared envelopes](server/tms/envelope.ts)

Provider responses can include ordinary shipment status fields alongside operation results. The service checks the shipment, supplied request keys and all relevant supported envelopes for contradictions. An HTTP 200 or a longer timeline alone cannot settle an action.

| Operation | Authorization | Evidence for the observed sandbox path |
| --- | --- | --- |
| Re-attempt | Current date and slot in IST, today through day three, excluding Sundays. After a correction require the updated date and slot. | Matching synchronous acknowledgement, a clean baseline and one new normalized `reattempt_scheduled` event. Supplied date, slot or key must agree. |
| Address | Identified open address case, four fields, current revision and fresh serviceability check. | Changed baseline, matching POST response and independent read-back of `line1`, `landmark`, `city`, `pincode`, with one new `address_updated` event. A valid baseline may lack the landmark. |
| Prepaid | COD case and explicit prepaid confirmation. | COD changes to `prepaid_pending`. The receipt and read-back show a payment link and the timeline adds one `payment_link_sent` event. Close as `payment_pending`. Settlement remains unverified. |
| RTO | Refusal and explicit return confirmation. A dispute gets one clarification. Reconsideration retires the prior offer. | Exact normalized `["rto", "confirmed"]` confirmation in the response, shipment and one new event (staged `rto_initiated: true` with `rto_completed: false` allowed). Close as `rto`. Physical return and refund remain unverified. |
| Opt-out | An authorized STOP suppresses outreach immediately, including during human ownership. No confirmation prompt. | An eligible `opted_out: false` baseline changes to `true` in the receipt and read-back. Comparable timelines are validated for conflicts, identity and matching keys; no specific named opt-out event is required. |

Prepaid and RTO proposals expire after 15 minutes. Timely confirmation opens a separate 15-minute dispatch window. A request already authorized in that window can record its receipt after presentation expiry.

Where supported, a keyed receipt or keyed read-back can identify the action directly. Migration `010` records `keyed_receipt`, `keyed_readback` or `sync_corroborated` on eligible successful actions. Synchronous corroboration relies on a matching acknowledgement and a change observed during the request. A concurrent writer could cause the same change. An unkeyed snapshot after a lost reply cannot resolve that uncertainty by itself.

## Address validation and recovery

The PIN lookup runs once the draft is complete and again when the customer confirms. After each lookup, the service reacquires locks and compares the shipment, customer binding, conversation version, proposal revision, PIN, owner, suppression and grant. A correction, takeover or STOP can invalidate the result while the request is in flight.

| Confirmation-time PIN result | Next step |
| --- | --- |
| Exact PIN, boolean true and consistent evidence | Continue only if the current proposal still applies and the customer has confirmed it. |
| Coherent boolean false | Keep the other fields and ask for a replacement PIN. |
| Missing, mismatched, conflicting or exhausted lookup | Keep the proposal available for fresh confirmation while valid. Create no action. |

Each runtime PIN check allows up to three total GET attempts for transport errors, timeout or HTTP 500, 502, 503 and 504. Retry uses jittered backoff, fresh quota admission and the remaining turn budget. HTTP 429 stops the check and records a shared cooldown. A contradictory `status` or `outcome` is terminal for that check. The diagnostic PIN scan has a separate limit of one attempt per candidate and six candidates. The original historical live `pin_unavailable` failure cause remains unknown.

## Dispatch, retries and uncertainty

[Action persistence](server/persistence/actions.ts) · [Transport reliability](server/tms/reliability.ts) · [Quota coordination](server/tms/postgres-rate-limiter.ts)

```mermaid
flowchart TD
  A["Claim saved action and read baseline"] --> G{"Quota and dispatch guards pass?"}
  G -->|No| B["Defer or block before send"]
  G -->|Yes| M["Commit dispatch marker"]
  M --> P["POST saved bytes and key"]
  P --> E{"Action-specific evidence"}
  E -->|Verified| C["Save outcome and eligible receipt"]
  E -->|Definitive rejection| F["Record failure"]
  E -->|Inconclusive| R["Preserve uncertainty and check read-back"]
  R -->|Verified| C
  R -->|Still unclear| U["Review or later read-only reconciliation"]
```

| Failure point | Durable decision |
| --- | --- |
| Before the dispatch marker | No authorized attempt yet. Defer a transient failure, or block a permanent identity or authorization conflict. Revalidate before retrying. |
| After the marker, result unclear | The request may already have reached the TMS. Fence repeat sends and preserve the action for reconciliation. |
| Success verified | Persist the evidence and eligible customer receipt. A repeat can read that result without issuing another write. |
| Customer changes their mind during dispatch | Cancel any remaining authorization where possible. If the request may have left, preserve its history and avoid a stale success reply. |

**Re-attempt recovery.** Response loss, timeout and 5xx responses never authorize a second POST. Recovery checks the shipment. The generic retry mechanism requires explicit provider proof of non-application and a verified key-retention interval. The sandbox supplies neither. A missing or unkeyed event after response loss leaves the outcome uncertain.

**Address, prepaid, RTO and opt-out** each allow one mutation attempt with no automatic replay of uncertain mutations. The PIN retry policy only applies to reads. A marked write with an inconclusive response stays uncertain. Already-suppressed `opted_out: true` baselines skip duplicate POSTs and record `action_already_suppressed`. The operator can inspect the action and timeline without resending the customer’s request.

### Shared request budget

- A single 22-second evaluator deadline covers request parsing, external calls and persistence. Each TMS attempt has a four-second cap and a 2 MiB response limit. PIN lookup reserves 250 ms for finalization.
- PostgreSQL reserves up to 30 attempts per credential in a rolling minute. Background admission stops when total usage reaches 24, leaving six slots for interactive work. Retries and failed attempts consume capacity.
- A 429 extends the shared cooldown using `Retry-After` where available. Failed coordination prevents dispatch. During a database outage a process-local delay may be lost on restart.
- TMS requests use the fixed sandbox origin, server-side credentials and redirect rejection. A client timeout can precede a database commit. Inspect the durable record before deciding what happened.

## PostgreSQL persistence

Migration `015.sql` adds `sandbox_desks`, `sandbox_cases` and an extra action insert and dispatch guard for the reserved sandbox tenant namespace. It preserves the checks installed by `013.sql`. Migration `016.sql` adds only the nullable batch baseline `inventory_seal` and read lease `check_until`. Existing assignments retain their expiry. Unsealed legacy stock cannot acquire a new assignment. No uniqueness or mutation guard changes. The ordinary and offline authentication schemas are unchanged.

Use [the migration runner](scripts/db-init.ts) on a verified application database. It serializes installation with an advisory lock and records each applied filename in `schema_migrations`. Keep applied files immutable. Migrations `001`–`011` cover core persistence, actions and browser auth; `012.sql` adds partial demo-scoped inbox indexes and `suppressions_by_ndr`; `013.sql` extends `reattempt_authorized()`, `guard_action()`, `guard_address_wire()` and `delivery_action_authorized()` (used by `guard_delivery_wire()`) so bound, enabled `demo` tenants (`t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL`) can execute authorized shipment mutations while keeping demo conversation credential columns `NULL` (`db/003.sql`) and leaving evaluator credential/expiry/session rules intact; `014.sql` adds the partial index `ndr_events_open_eligible` on `(tenant_id, received_at, ndr_id)` for bounded demo opening catch-up scans.

| Records | Responsibility |
| --- | --- |
| Tenants, NDR events and ingestion progress | Separate demo and evaluator data, deduplicate by tenant and NDR, protect customer matching and resume scans. |
| Conversations, messages and proposals | Maintain one active conversation per tenant and NDR, ordered messages, encrypted drafts and the current revision. |
| Actions and timeline events | Preserve the request body, idempotency key, lease, dispatch marker, outcome evidence and ordered operational history. |
| Suppressions and scheduled jobs | Block outreach across linked shipments, cancel reminders and record handoff decisions. |
| TMS rate limits | Coordinate admission and cooldown across CLI processes, pollers and evaluator requests. |
| Browser operators, sessions, grants and login limits | Bind provisioned operators to demo tenants and customers to one demo conversation. Store password verifiers and bearer digests, and coordinate login admission across processes. |

Credentials, messages, proposals and action bodies use AES-256-GCM. HMAC-SHA256 protects lookup and customer references. Deployments sharing a database need stable, distinct identity and encryption keys. Key rotation requires a coordinated migration.

### Browser authentication and operations console

Hono mounts operator routes under `/api/ops` and customer routes under `/api/customer`. PostgreSQL supplies the operator UUID and tenant from the session. Each desk read verifies that session in a read-only transaction.

| Route under `/api/ops` | Purpose |
| --- | --- |
| `GET /conversations` | Combined filters, single-query queue counts and a microsecond keyset cursor |
| `GET /conversations/:id` | Case details and ownership |
| `GET /conversations/:id/messages` | Sequence-based transcript pages subject to retention and purge |
| `GET /conversations/:id/timeline` | Allowlisted shipment events |
| `POST /conversations/:id/takeover` | Claim an eligible conversation through `takeOver()` |
| `POST /conversations/:id/messages` | Send a localized template or policy-checked text through `conversations.reply()` |
| `POST /conversations/:id/unassign` | Versioned release to the human queue or return to the bot from an assigned or unassigned human case |
| `POST /conversations/:id/reconcile` | One read-only shipment check with session, case version and action checks before recording evidence |
| `POST /sync` | Manual poll for the bound staff tenant, two pages at most, one admission per minute per process plus shared database quota |
| `GET /metrics` | All-time demo aggregates for the session tenant |

Mutations acquire the demo tenant lock, verify the session again with `FOR SHARE OF o, s`, then lock the NDR and conversation. Takeover rejects suppressed, closed, revoked and already-assigned human conversations even with a fresh version.

The release body uses a decimal string `expected_version` and `target` of `unassigned_human` or `bot`. Only the assigned operator can release an assigned case. Returning an unassigned handoff to the bot needs no claim. Ownership changes reuse the `human_takeover` event and never restart reminders. Reconciliation accepts only `expected_version`. It uses a separate transaction after the GET and may settle a keyed reattempt or address change. The other operations need receipt evidence. Pending and blocked actions stay undispatched. Manual sync accepts an empty JSON object. Both provider controls are restricted to authenticated staff.

The workspace polls PostgreSQL-backed reads every three seconds while active and every ten seconds when idle. It backs off on errors and pauses when hidden. Refreshes consume no TMS quota.

Overview fetches `GET /api/ops/metrics` separately at sign-in and every 60 seconds while visible. One aggregate statement counts distinct demo NDR cases as of the query time. The rescue rate uses contacted rescues over contacted cases. Confirmed RTO takes precedence. The median includes only valid attempt-to-resolution intervals. The console validates both rates and the sample size, marks the last valid snapshot stale on transient failure and clears session data on expiry. See [metric definitions and exclusions](docs/ops-metrics.md).

The [customer API](docs/customer-api.md) documents grant exchange, session binding, transcript pagination and sign-out. The [security guide](docs/SECURITY.md#browser-authentication) covers revocation and cross-tab changes.

### STOP and background work

```mermaid
flowchart TD
  N["Eligible stored demo NDR"] --> O["Save opening and schedule reminder"]
  O -->|Still silent and eligible| R["Save one reminder and schedule handoff"]
  R -->|Still silent and eligible| W["Unassigned human queue"]
  W --> H["Operator claims conversation"]
  O -->|Reply or takeover| C["Cancel pending outreach jobs"]
  R -->|Reply or takeover| C
  S["STOP under any owner"] --> X["Suppress locally and close matching chats"]
  X --> C
  X --> A["Record opt-out work for separate dispatch"]
```

The STOP transaction closes matching conversations, cancels outreach and records opt-out work before contacting the TMS. An unidentified STOP blocks its NDR immediately. A later trusted match extends suppression to the customer’s other shipments within that tenant. A failed remote request never reverses local suppression. When a suppressed start commits and returns HTTP 404 (`{"error":"missing"}`), the evaluator emits only the post-commit allowlisted diagnostic `{"evaluator":"start","result":"customer_suppressed"}`.

Because sandbox fixtures in one tenant can share a customer identity, verification tooling requires a distinct `EVAL_VERIFY_OPTOUT_TMS_API_KEY` for live `--case=opt-out` while keeping `EVAL_VERIFY_SECOND_TMS_API_KEY` for isolation. The public evaluator routes continue to use the credential supplied in each request.

One singleton 15-second opt-out worker (`startOptOutWorkers()` in `server/eval.ts`) serves evaluator opt-outs when `EVAL_ENABLED=true` and configured-tenant demo opt-outs when `DEMO_TMS_ENABLED=true` (disabled by default; `TMS_DEMO_TENANT_ID` and matching `TMS_API_KEY` required). Demo opt-out dispatch runs independently of `EVAL_ENABLED`, requires no active customer session after suppression commits, supports shipment-level `conversation_id IS NULL` rows, preserves immutable payloads/idempotency keys/leases/dispatch markers/shared quota (24/30 background cap), never touches other demo tenants or replays uncertain mutations, and leaves unresolved actions visible in the operations `needs_review` queue. Evaluator grants must belong to the same evaluator tenant and each action keeps its original shipment. Expired marked work goes to review without replay.

The demo opening transaction schedules one reminder using `REMINDER_DELAY_MS` (default 15 minutes). A trusted caller can claim a due job in a short PostgreSQL statement with `SKIP LOCKED` and a 30-second lease. A separate transaction locks the enabled tenant, the shipment and conversation, and then the exact job. It checks the current bot owner, contact eligibility, silence, business state, version and lease. Reminder execution commits one encrypted assistant message, its timeline events, the completed job and one handoff job together. The handoff uses the post-append conversation version and is due `HANDOFF_DELAY_MS` (default 15 minutes) after the recorded completion time.

The customer and operator history APIs can read the persisted reminder. A scheduled job is pending work, and a persisted message establishes availability in chat without establishing a read or acknowledgement. Reply, STOP and takeover cancel outstanding jobs. If the customer remains silent, handoff execution uses the existing takeover path with an unassigned human owner. Customer polls can report `waiting` without a new message, and the desk can claim the case. The existing lease recovery policy sends a job to review after three expired claims.

The opt-in PostgreSQL-only background worker (`server/demo-automation.ts`) is wired into both `server/index.ts` and `scripts/dev.mjs` with chained non-overlapping `setTimeout` ticks (`DEMO_AUTOMATION_INTERVAL_MS`, default `15000`, bounded `1000..300000`), a dedicated `max: 3` connection pool, exponential outage backoff (capped at `max(intervalMs, 60000)`), and idempotent `SIGINT`/`SIGTERM` shutdown (also clearing `startPolling()` and calling `stopOptOutWorkers()`). Each tick enforces a 12-second budget with fixed non-starving sub-batches: expired leased jobs (max `2`, using `jobs_expired`), due pending jobs (max `4`, using `jobs_due`), and durable opening catch-up (max `4`, using `ndr_events_open_eligible` from `db/014.sql` with a rolling microsecond `(received_at, ndr_id)` keyset cursor wrapping to `NULL` after reaching the tail). When a sub-batch reaches its configured limit and makes progress, even with some skips or item failures, the next pause is the smaller of 2 seconds and the configured interval. A short tail or no progress restores the idle interval. Fatal errors and deadlines prohibit catch-up. This leaves the TMS poller, checkpoints, quota and transactional `openDemoConversation()` unchanged. See [capacity evidence](docs/verification.md#current-local-checks). While disabled (`DEMO_AUTOMATION_ENABLED=false` or `DEMO_CHAT_ENABLED=false`), pending jobs stay untouched and resume under current guards after re-enablement; expired leases wait for natural recovery. External WhatsApp/SMS transport is outside scope; web chat persists reminder availability directly.

### Configuration and retention

| Server setting | Default or requirement |
| --- | --- |
| `EVALUATOR_CREDENTIAL_TTL_SECONDS`, `EVALUATOR_SESSION_TTL_SECONDS` | 3,888,000 seconds each, from verified creation. Reusing the session does not extend either deadline. |
| `MESSAGE_RETENTION_DAYS` | 45 days from closure. Expiry checks and scheduled deletion are separate concerns. |
| `SANDBOX_DESK_ENABLED`, `SANDBOX_DESK_API_KEY` | Off by default. Dedicated isolated synthetic TMS tenant for preprovisioned guest desks. Admission also requires the independent `TMS_API_KEY`. |
| `SANDBOX_DESK_ADMIN` | Off. CLI-only switch. Provisioning additionally requires `--allow-write`, a batch UUID and the existing `TMS_API_KEY` for negative lookups. |
| `SANDBOX_DESK_SYNTHETIC_CONFIRMED` | Off. CLI-only confirmation of authorized synthetic inventory for `--source=preseeded`. |
| `SANDBOX_CHAT_OPERATOR_IDS` or legacy `SANDBOX_CHAT_OPERATOR_ID` | Unset. Comma-separated distinct operator UUIDs without spaces or a single legacy UUID. Blank (`""`) values are treated as unset; setting both to non-empty values or any invalid entry disables staff chat. Use only with `DEMO_CHAT_ENABLED`, `DEMO_TMS_ENABLED` and the configured synthetic sandbox tenant and key. Never set for private or production data. |
| `SANDBOX_DESK_GEMINI` | Off. Requires `GEMINI_ENABLED` and the existing model configuration. Eligible guest scheduling clarifications share the evaluator’s process limits. |
| `PUBLIC_DEMO_ENABLED` | Disabled by default. Literal `true` enables passwordless synthetic exercises lasting up to 30 minutes with browser configuration and a session-preserving database connection. |
| `REMINDER_DELAY_MS`, `HANDOFF_DELAY_MS` | 900,000 ms each. |
| `TMS_POLL_ENABLED`, `TMS_POLL_INTERVAL_MS` | Disabled by default, 60,000 ms between ticks when enabled. |
| `DEMO_TMS_ENABLED` | Disabled by default. Literal `true` enables remote demo TMS execution (opt-out worker and, when `DEMO_CHAT_ENABLED=true`, automated demo shipment mutations) for `TMS_DEMO_TENANT_ID` and matching `TMS_API_KEY` only. |
| `DEMO_CHAT_ENABLED` | Disabled by default. Literal `true` enables automated customer turns on `POST /api/customer/messages` (`200 { messages }` with optional restricted Gemini hints). When `false`, preserves `204` human-owned / `409 human_ownership_required` behavior. |
| `DEMO_AUTOMATION_ENABLED` | Disabled by default. Literal `true` enables durable demo opening catch-up, reminder persistence and silence handoff scanning. Requires `DEMO_CHAT_ENABLED=true`; independent of `DEMO_TMS_ENABLED`. |
| `DEMO_AUTOMATION_INTERVAL_MS` | `15,000` ms default between ordinary ticks, with up to 2,000 ms between full successful batches. Strict integer bounded to `1,000..300,000` ms. |
| `DEMO_AUTOMATION_SYNTHETIC` | Disabled by default. Local-only synthetic browser mode (`demo-ops-local`); refuses production, evaluator, `DEMO_TMS_ENABLED`, `TMS_POLL_ENABLED`, `TMS_*` credentials, non-loopback `HOST`/`BROWSER_AUTH_ORIGIN`, `PG_CA_FILE` and non-`rescue_demo*`/`rescue_test*` DBs. |
| `ESTIMATED_COST_PER_CONTACT_INR` | Optional blended amount per contacted case. See [cost assumptions](docs/ops-metrics.md). |
| `BRAND_ACTION_OVERRIDES` | Unset. Optional JSON map narrowing allowed actions per brand; all four core actions default to enabled. |
| `TMS_WEBHOOK_ENABLED`, `TMS_WEBHOOK_SECRET` | Off by default. Use an independent secret and restrict ingress. Polling remains primary. |
| `GEMINI_ENABLED`, `GEMINI_MODEL`, `GEMINI_API_KEY` | Disabled by default. The configured model defaults to `gemini-3.5-flash-lite` and live use requires a server-only key. |

The optional `POST /api/webhooks/tms` accepts one open TMS record (directly or inside a one-element `data` array) up to 64 KiB. Include the same fields as the poller, including explicit open status. With a configured secret, send `X-TMS-Signature` containing the hexadecimal HMAC-SHA256 of the exact request bytes, optionally prefixed with `sha256=`. Without a secret the receiver is unsigned. Expose that mode only behind independently authenticated ingress. The server uses its configured demo binding, persists the NDR and any trusted customer reference through shared deduplication, then returns 200. It leaves the poll cursor untouched. No provider call or conversation opening occurs in the request.

## AI and business logic

`gemini-3.5-flash-lite` uses the verified `responseFormat` payload. `gemini-3.1-flash-lite` and `gemini-2.5-flash-lite` use JSON MIME type and JSON Schema. The generation cap is 256 tokens. The 3.x models request minimal thinking and 2.5 uses a zero thinking budget. Failure warnings contain only outcome, HTTP status, allowlisted model and latency.

Eligible evaluator, automated customer and staff turns share one interpreter. The connected guest desk also requires `SANDBOX_DESK_GEMINI=true`. Unknown turns can supply a set of fixed cue names for a reviewed information reply. No raw message, address, phone number, name or shipment identifier is supplied. Neither model path can confirm, dispatch, select a date or change ownership. Brand policy is checked when creating and confirming a proposal and before dispatch (all four core actions are enabled by default; `BRAND_ACTION_OVERRIDES` can narrow them per brand). STOP always bypasses inference and brand restrictions.

The service first interprets each turn locally. With Gemini enabled, a fully recognized but ambiguous scheduling phrase can qualify in a bot-owned unreachable or future-delivery conversation without an active proposal. The following example shows every dynamic field in a request.

```json
{"language":"en","cue":"alternatives","relativeDays":[1],"slots":["morning","evening"]}
```

The provider can suggest `date`, `slot` or `none`. A local check rejects unsupported suggestions. The service rechecks authorization, ownership, suppression, version, proposal state and the IST date after the call. A valid suggestion selects a reviewed template. The assisted turn creates no proposal or action.

One call may use up to 2.5 seconds with a 1.5-second reserve for the rest of the turn. Disabled configuration, malformed output, blocking, timeout, quota and abstention fall back to local handling. Two concurrent calls, ten admissions per rolling minute and 120 per rolling day are process-local limits. The 429 cooldown is capped at one day. Replicas have separate counters and restarts reset them.

## Operator tools

The [README](README.md#verify-the-evaluator) covers evaluator setup. For demo tools set a stable `TMS_DEMO_TENANT_ID` and its authorized `TMS_API_KEY` alongside the shared database and server keys. Demo sync uses a session-preserving PostgreSQL connection. Keep secret values out of command history and diagnostics.

| Task | Command from the repository root |
| --- | --- |
| Validate two demo pages without storing events | `npm run --silent tms:sync -- --dry-run --max-pages=2` |
| Ingest two pages and save progress | `npm run --silent tms:sync -- --max-pages=2` |
| Recheck existing records without advancing normal progress | `npm run --silent tms:sync -- --replay --max-pages=2` |
| Resume across quota windows | `npm run --silent tms:sync -- --wait` |
| Inspect provider metadata | `npm run --silent tms:inspect`, `npm run --silent tms:verify` or `npm run --silent tms:shipment-inspect` |
| Inspect recent re-attempts using a configured PostgreSQL client | `psql -X -v ON_ERROR_STOP=1 -f scripts/tms-reattempt-diagnostics.sql` |
| Reconcile marked re-attempts with shipment GETs | `npm run --silent tms:reattempt-recover` |
| Inspect uncertain opt-out actions (local read-only; add `-- --sandbox-get` for bounded GETs) | `npm run --silent tms:optout-inspect` |
| Check the offline address fixture | `npm run --silent phase3:probe` |
| Check scheduling hints offline | `npm run --silent gemini:verify -- --offline` |
| Profile privately held pilot files locally | `npm run pilot -- /path/to/extracted-pilot` |

The demo poller reads up to 50 records per page. A tenant lock prevents overlapping scans. Each page and its checkpoint commit together. An invalid record rejects the page, and a subsequent scan can resume from the last committed checkpoint. Dry runs still use quota. Paced sync releases the database session before waiting.

<details>
<summary>Optional provider diagnostics · external calls and write permissions</summary>

Use synthetic fixtures and an authorized sandbox credential. Share only sanitized classifications and counts. Each write-enabled invocation can change a fresh shipment even if the command later fails. Run individual checks only when the evidence is needed.

- **Read-only PIN discovery** — `npm run --silent phase3:probe -- --sandbox --case pin-check`
- **Direct action discovery** — `npm run --silent phase3:probe -- --sandbox --case address --allow-write`. Other cases are `prepaid`, `rto` and `opt-out`.
- **Re-attempt discovery** — `npm run --silent tms:shipment-inspect -- --discover-contract --allow-write`. Adding `--verify-replay` deliberately submits the same request twice on the fresh fixture.
- **Live scheduling hints** — `GEMINI_ENABLED=true node --env-file-if-exists=.env scripts/gemini-verify.ts --live` sends up to two invented inputs to Gemini.

The probe scripts describe the provider’s behavior. Runtime authorization and completion decisions remain in the server modules.

</details>

## Scope and external boundaries

Upstream TMS execution owns payment link settlement, physical delivery, physical return and refund completion, named opt-out events, independent re-attempt date/slot/key read-back and long-term idempotency-key retention. Customer outreach runs through the persisted web chat interface; external WhatsApp/SMS transport and read receipts are outside scope. Deployment environments own HTTPS termination, reverse-proxy log redaction, scheduled retention cleanup and backup validation. Operational cost tracking and brand-owner policy overrides (`BRAND_ACTION_OVERRIDES`) are configured per deployment; see [release checks](docs/verification.md#pending-evaluation-and-release-checks).
