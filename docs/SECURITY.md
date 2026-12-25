# Safety and release review

The preview accepts only a date and an allowed slot. The following controls must be verified as the pilot expands. Use synthetic evidence and disclose sensitive problems privately.

| Risk | Required evidence |
|---|---|
| Leaked credentials or PII | No raw phone, address, name, AWB, key or message in model inputs, logs, exception pages, analytics, traces or CI uploads. Capture a synthetic sentinel test before enabling a provider. |
| Tenant confusion | Separate demo from evaluator traffic. Check every lookup and write against a tenant. Use opaque conversation IDs, expiring protected key references, a fixed sandbox host and no forwarded credentials across redirects. |
| Untrusted input | Validate body types and size, use parameterized SQL, render chat as text and restrict model output to recognized intents. Require authorization on ops actions and protect browser sessions. |
| Wrong business action | Confirm the latest exact proposal. Apply PIN, IST, ownership, brand and suppression checks in code. Fence duplicate sends. Only an eligible re-attempt may replay once in the same turn with identical bytes and key. |
| Unwanted contact | Enforce STOP on customer, ops, reminder and delayed reply paths. Cancel queued outreach immediately. |
| Provider or DB failure | Keep remote certificate checks on. Handle deadlines and unknown writes without false success. Escalate if safe processing fails. |
| Dependency risk | Commit the lockfile. Review npm audit and dependency alerts for the versions actually installed. Retest after patches. |
| Public repository | Review the staged patch and full history, including prior secret exposure. Revoke leaked credentials promptly. Never serve the development server publicly. |

Use tests T1–T14 in [PLAN.md](PLAN.md). Keep public reports free of private data and unresolved reproduction details.

## Implemented protections

- **Tenant isolation:** tenant-scoped database bindings, keyed continuation lookups, `evaluatorTenant()` scope separation and live two-credential rejection (`404`/`404` observed 24 and 25 December 2026).
- **Server-side credential handling:** `IDENTITY_HMAC_KEY`, `DATA_ENCRYPTION_KEY`, `DATABASE_URL` and `TMS_API_KEY` remain server-only with lazy configuration validation and no client-bundle exposure.
- **Encrypted credential and payload persistence:** AES-256-GCM v1 envelopes protect credentials, messages, proposals and immutable action bodies with purpose- and record-bound AAD.
- **Protected customer identity references:** HMAC-SHA256 digests with strict `+91` validation. Only the trusted Indian TMS `customer.phone` extraction also qualifies exact ten-digit ASCII mobiles starting with 6–9. It rejects masked, malformed and repeated-digit placeholders and ignores alternative fields. The raw field stays out of event storage, evaluator responses, Gemini prompts and diagnostics. Identity matching does not confer mutation authority.
- **Sanitized structured diagnostics:** fixed HTTP error codes, allowlisted `timeline_events`, and `tms:shipment-inspect` / receipt / shipment diagnostics emit field types, enum classes, counts and match booleans without raw values, AWBs, keys or customer PII.
- **Fixed-origin TMS requests:** reads and writes target the fixed sandbox origin and reject redirects so credentials are never forwarded.
- **Explicit business-action confirmation:** confirm the latest presented proposal and revalidate its action-specific details before creating a write. STOP takes effect immediately.
- **Idempotent action dispatch:** immutable serialized request bytes and UUID `Idempotency-Key` are committed with a durable dispatch marker before POST; immediate same-key replay deduplication was verified on a fresh sandbox fixture on 24 December 2026.
- **STOP suppression and human ownership:** explicit STOP suppresses outreach atomically across matching shipments under the tenant lock and pauses automation; human takeover pauses automated replies.
- **Separation of synthetic and live paths:** `--synthetic` uses an in-process fixture provider and disposable `rescue_test` schema; live mutations require `--allow-write` and explicit `--trusted-origin` HTTPS approval for non-loopback targets.

Phone-number changes are not currently represented as a supported TMS operation
and remain outside automated write scope unless a provider endpoint is documented.

## Browser authentication · Phase 04

```mermaid
flowchart TD
  C["Single-use customer grant"] --> X["Atomic exchange"]
  X --> K["Customer cookie"]
  K --> U["One bound demo conversation"]
  O["Operator credentials"] --> L["Rate-limited login"]
  L --> B["Operator cookie"]
  B --> D["Session-bound demo tenant"]
  D --> A["Inbox, takeover and replies"]
  D --> M["Aggregate metrics only"]
  E["Evaluator start with supplied TMS key"] --> T["Separate evaluator tenant"]
  T --> G["Expiring conversation grant"]
  R["Opaque continuation token"] --> G
  G --> V["Evaluator conversation only"]
```

Operator accounts belong to an enabled, bound demo tenant. Provision them with the local administration CLI on a verified database. PostgreSQL stores a per-account random salt and a scrypt verifier (N=32,768, r=8, p=3). The login path applies the same derivation to unknown accounts and uses a generic credential error. A shared PostgreSQL window admits up to 30 attempts per minute globally and five per five minutes per keyed username bucket. The fixed 256-bucket set limits storage and can collide across usernames. Each auth runtime admits two simultaneous verifications. Proxy-level traffic limits and monitoring are still required for hosted use.

Operator sessions last eight hours. Customer grants last five minutes and customer sessions last two hours. The browser sends the grant once in a JSON body, and the database atomically consumes it and saves the new session. Session resolution checks expiry, revocation and the relevant account, tenant or conversation. Logout revokes the presented session before clearing its cookie. The internal `customerAuth(...).revokeGrant(token)` revokes an unredeemed grant. To withdraw a redeemed session, revoke the appropriate session or conversation in the trusted database. To offboard an operator, set `browser_operators.disabled_at` and revoke the matching `browser_operator_sessions` by tenant and operator UUID. Revoke surviving sessions and grants before re-enabling a tenant if the suspension must be permanent for those records.

Set `BROWSER_AUTH_ORIGIN` to the exact browser-facing origin and keep both server keys stable. All browser mutations require that `Origin` and JSON within a 4 KiB limit. Client-controlled forwarding headers play no part in this decision. Hosted mode uses separate `__Host-` cookies with `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/` and `Max-Age`, with no `Domain` attribute. Use a dedicated HTTPS origin and restrict the backend to the reverse proxy. Local HTTP requires explicit loopback configuration and uses separate names. Configure the proxy to preserve browser `Origin`, enforce HTTPS, limit traffic and request size, and redact cookies, bodies, `Set-Cookie` and evaluator continuation paths. Hosted behavior and logging are pending verification.

The trusted grant issuer must verify the recipient through the intended delivery channel before handing over a grant. Deliver it outside URLs and avoid browser storage, logs and diagnostics. Use the browser cookie for the resulting session. The session fixes the conversation. Bound requests use `X-Customer-Conversation` to detect a replaced cookie. The customer UI keeps the transcript in memory and renders messages as text. Explicit STOP commits suppression and cancellation locally before any remote opt-out. See the [customer API](customer-api.md) for terminal history and permitted writes.

## Operations Console · Phase 04 Commit 18

The desk treats `BroadcastChannel` as optional. A `changed` signal or restoration from the browser’s back-forward cache clears the workspace and starts a fresh server session check. Aborted checks cannot restore old state. Channel failure can delay detection in another tab. The server checks authorization on each request. A 401 clears the desk and requires sign-in.

`GET /api/ops/metrics` accepts no query parameters. It rechecks the operator session in a read-only transaction and returns only [allowlisted demo aggregates](ops-metrics.md) with `Cache-Control: no-store`. It does not open conversations, run jobs or call providers. No tenant selector is exposed.

Every `/api/ops/conversations*` route derives operator and tenant identity from the authenticated PostgreSQL session. The owner filter only narrows the inbox. Cross-tenant IDs and evaluator-scoped conversations return HTTP 404 without revealing existence. Inbox list queries, queue counts and brand lookups run parameterized SQL without decrypting messages, proposals or actions and exclude phone numbers, raw street addresses, customer digests, ciphertexts, idempotency keys, session tokens and provider payloads. Address proposal summaries expose field-presence booleans and PIN only. Timeline responses project only the 38 allowlisted `event_type` values from `db/010.sql` with static summaries.

URL and logging boundaries differ by layer:
- **Browser address-bar navigation:** contains only static route paths (`/`, `/chat`, `/ops`, `/ops/login`, `/preview`) or an opaque conversation UUID (`/ops/conversations/:uuid`), optionally with the desk’s `#overview` fragment — no AWB search terms, message bodies, passwords or session tokens.
- **HTTP API query strings:** `GET /api/ops/conversations?awb=...` currently places exact AWB search values and filter parameters in the API request query string. Message bodies, passwords, cookies and session tokens never enter query strings.
- **Application logging:** does not emit AWB search terms, message bodies, passwords, cookies, session tokens or customer contact details.
- **Reverse-proxy access logging:** redacting query strings (including `/api/ops/conversations?awb=...`), cookies, `Set-Cookie`, request bodies and evaluator continuation paths remains an **outstanding hosted deployment requirement** and has not yet been verified.

Operations mutations (`takeover` and `messages`) follow the tenant-first lock order: acquire `FOR UPDATE` on the demo tenant row, re-verify the operator session (`revoked_at IS NULL`, `expires_at > clock_timestamp()`, operator enabled, tenant enabled and bound) with `FOR SHARE OF o, s`, and then lock `(ndr_events, conversations)`. Logout, operator disablement or tenant suspension committed while a request waits on the tenant lock therefore fails closed with HTTP 401 and zero state change. Takeover forbids suppressed, closed, revoked and already-assigned human conversations (even with a fresh version).

Operator replies support two modes: server-resolved reviewed templates (`mode: 'template'`) and restricted free-form text (`mode: 'text'`). Free-form replies are never silently rewritten and cannot authorize any TMS mutation. `checkOperatorMessagePolicy()` rejects external/payment URLs, common commercial promises (discounts, refunds, cashback, free delivery) and unverified booking/address/payment/return claims across English, Hinglish, Hindi and Tamil patterns with HTTP 422 (`policy_rejected`). **Known limitation:** regex-based policy checks cannot catch every novel paraphrase, typo, slang or mixed-script evasion; reviewed templates, desk training and immutable message audit records remain essential.

`POST /api/customer/messages` uses the customer session cookie, exact origin check and 4 KiB strict JSON limit. It routes explicit STOP through the shared suppression transaction. Human-owned inbound remains available, and automated bot-owned turns require `DEMO_CHAT_ENABLED=true`.

## Demo TMS Authorization & Remote STOP · Phase 04 Commit 19A

`server/persistence/credentials.ts` separates evaluator and demo credential resolution without widening demo conversation rows (which continue keeping all credential/token columns `NULL` per `db/003.sql`):
- **Evaluator scope** retains per-conversation encrypted credential recovery (`recoverCredential`) and never falls back to a demo credential when missing, expired, revoked or corrupt.
- **Demo scope** accepts only the server-configured `TMS_DEMO_TENANT_ID` and `TMS_API_KEY`, verifies `scope='demo'`, `disabled_at IS NULL`, exact tenant identity and constant-time HMAC fingerprint equality (`timingSafeEqual`), and checks conversation existence/non-revocation where conversation-scoped. Browser requests cannot supply `tenant_id`, `operator_id`, `owner`, `tms_api_key`, `conversation_id`, `awb` or privileged action instructions (`z.strictObject({ text })`).
- **Explicit opt-in:** `DEMO_TMS_ENABLED` defaults to disabled (`false`). Synthetic previews, browser auth, operations reads, manual sync config and browser refreshes perform zero demo provider mutations unless `DEMO_TMS_ENABLED=true` is explicitly set with valid matching demo credentials.
- **Shared customer turn entry:** `server/customer-turn.ts` routes both `/api/customer/stop` and `/api/customer/messages` into `conversationService.turn()`, preserving tenant-first lock order (`tenants FOR UPDATE` → `browser_customer_sessions FOR UPDATE OF s` → `ndr_events, conversations FOR UPDATE OF n, c`). Session revocation, expiry, conversation revocation or tenant disablement while waiting on the lock fails closed with HTTP 401 and zero writes. Automated bot-owned demo turns stay gated behind `requireHumanOwner: true` (HTTP 409 `human_ownership_required`) until Commit 19B completes demo shipment mutation parity (`reattempt`, `address_update`, `prepaid`, `rto` remain strictly evaluator-only in both code and SQL triggers).
- **Remote demo STOP safety:** Local suppression commits before any provider IO; failures never restore contact permission. Shipment-level opt-outs with `conversation_id IS NULL` execute independently of `EVAL_ENABLED` and require no active customer session after suppression commits. `optOutTargets()` and `claimAction()` confine demo work strictly to the configured enabled tenant with matching fingerprint, preserve immutable payloads/idempotency keys/leases/dispatch markers/shared quota (24/30 background cap and shared 429 cooldown), never replay uncertain marked writes, and keep unresolved rows visible in the ops `needs_review` queue.
- **Opt-out evidence hardening:** Confirmed three Phase 03 P2 gaps in `server/tms/sandbox-delivery.ts` via failing-first tests: non-boolean suppression aliases across baselines/receipts/read-back/timelines/inspector now fail closed (`hasInvalidSuppressionAlias`), `inspectOptOutState()` classifies contradictory timeline suppression booleans symmetrically (`opted_out: true` vs `false` and `opted_out: false` vs `true`, plus internal entry contradictions), and `hasOptOutEventConflict()` rejects explicit suppression-removal, opt-out-disable/expiry, adjacent `do not contact`/`do not disturb` reversal pairs and channel-enable/restart/unblock events without widening positive matchers or rejecting valid metadata (`dnc_enabled`, `messaging_disabled`, `do_not_contact_updated`, `resume_metadata_updated`). No migration `013.sql` was required for Commit 19A.
- **Demo workflow parity & automated customer turns (Commit 19B):** Additive migration `db/013.sql` extends `reattempt_authorized()`, `guard_action()`, `guard_address_wire()` and `delivery_action_authorized()` (`guard_delivery_wire()`) to bound, enabled demo tenants (`t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL`) while preserving `db/003.sql` NULL credential columns on demo conversations and leaving evaluator credential/expiry/session constraints unchanged. `DEMO_CHAT_ENABLED` defaults to `false` (preserving Commit 18/19A `204`/`409 human_ownership_required`); when `true`, `POST /api/customer/messages` runs deterministic turns with zero Gemini inference, rejects extra browser fields (`tenant_id`, `operator_id`, `owner`, `tms_api_key`, `conversation_id`, `awb`, `action`, `scope`, `action_id`, `authorized`), returns customer-safe `200 { messages }` (excluding payment URLs, idempotency keys, credentials and raw street addresses from replies/timelines/logs), validates demo credential fingerprint independently at `confirmProposal()` and dispatch, enforces `authorizePreDispatch` across lock waits/PIN reads/baseline reads (never blocking committed `opt_out` or post-dispatch reconciliation), preserves cross-scope `UNION ALL` fairness in `expiredDeliveryTargets()`, `optOutTargets()` and `listReattemptRecovery()`, and hardens `hasPinConflict()` in `server/tms/address.ts` against non-boolean `pending`/`ok`/`success`/`accepted`/`updated` flags, non-string/empty `status`/`outcome`, nested envelope conflicts (depth ≤ 2) and additional negative/unserviceable tokens (`not_ok`, `unavailable`, `service_unavailable`, `notserviceable`, `pin_unserviceable`, `pin_not_serviceable`). Live demo sandbox acceptance and customer chat UI/browser acceptance remain pending.

Production and Vite dev servers allowlist SPA HTML responses strictly for `/`, `/ops`, `/ops/login`, `/ops/conversations/:uuid` and `/preview`. Production sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and a restrictive CSP (`default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'`). Private paths, source files, API errors and unknown routes return HTTP 404. The frontend renders all chat and timeline text via React text escaping without raw HTML injection. Local synthetic seeding (`scripts/ops-demo-seed.ts`) fails closed unless `DEMO_SEED_ALLOW_SYNTHETIC=true`, `--allow-local-demo`, a loopback host and a `rescue_demo*` or `rescue_test*` database name are present, and disables `fetch` during seeding.

## Customer history, chat UI and local grants · Phase 04 Commits 20A–20C

Customer history uses a single PostgreSQL snapshot for the session, the bound demo tenant and conversation, the customer-identification and suppression checks, and the message page. A read observes a consistent state at its statement snapshot. Once session or conversation revocation, tenant disablement, or suppression commits, subsequent reads fail closed. A read that already began may finish with its earlier snapshot. Ordinary closure permits a still-authorized session to see retained transcript entries and the saved terminal receipt. The existing active-session lookup, grant exchange and turn eligibility checks continue to apply to their respective paths.

The response projects only the conversation UUID, AWB, display language, customer-facing state and support mode, send eligibility, sequences and visible message fields. For human ownership, `support` projects only a boolean-derived assignment status (`waiting` when `owner_ref IS NULL`, `human` when assigned) and never exposes operator IDs, usernames, tenant identifiers, internal queue names or audit records. Only customer, assistant and human actors are eligible. SQL clears expired content before it can be decrypted and purged content is represented by a placeholder. History neither calls external providers nor changes stored state. Responses use `no-store` and `no-referrer`.

The browser pins the conversation UUID with `X-Customer-Conversation`. A mismatch returns a generic conflict before any read disclosure, turn processing, or session revocation on logout. Bound `POST /api/customer/auth/logout` validates the header identically, runs one atomic `FOR UPDATE OF s` CTE against `browser_customer_sessions`, returns `409 conversation_changed` without revoking or clearing the cookie when the cookie points to a different live session (including ordinarily closed or suppressed sessions), and preserves unbound legacy logout when the header is omitted. Bound sends and STOP still recheck the session in tenant-first lock order. Legacy writes can omit the header. Once prepared, a stale view keeps its pinned value, aborts in-flight requests, discards late responses, clears local drafts/transcripts after replacement, and never automatically calls logout or adopts the replacement conversation. A same-conversation exchange keeps the same binding and replaces the old cookie session.

The `/chat` React route is strictly allowlisted in `shared/ops.ts` (both Vite dev and production); `/chat/*` subpaths return HTTP 404. Grants, conversation IDs and customer details are never placed in URLs or persistent browser storage (`localStorage`, `sessionStorage`, `IndexedDB`). The access-code input clears immediately upon initiating exchange. Messages render strictly as plain React text with no `dangerouslySetInnerHTML`, Markdown parsing or auto-linking, and zero external font, icon or analytics requests.

The local-only `scripts/customer-demo-grant.ts` CLI requires explicit synthetic opt-in, loopback browser and database configuration, and an approved disposable database name. It verifies actual seeded identity markers under the grant transaction locks, uses the existing five-minute single-use grant lifecycle, and writes only to a user-only temporary file. Hosted recipient verification remains the responsibility of the trusted external delivery channel. See the [customer API and local workflow](customer-api.md).

## Browser reminders and silence handoff · Phase 04 Commit 21A

Job execution is an internal demo operation. It requires the enabled, credential-bound tenant and the identified, unrevoked conversation joined to its open supported NDR. The tenant-first lock serializes customer or shipment STOP, reply and ownership changes with completion. Pending or leased work cancelled by an earlier transaction cannot append a message. A reminder committed before a later STOP is historical. Subsequent customer history reads fail closed under the existing suppression rules.

Reminder text comes from fixed templates and contains no personal details. It uses the existing authenticated encryption binding to tenant, conversation, sequence and assistant actor, with the same history allowlists and retention behavior. A browser session can expire independently of the conversation. Silence handoff changes ownership to unassigned human support and adds a system audit event. The customer sees only the existing `waiting` state. A message commit provides availability in authenticated history. There is no read or acknowledgement signal or external notification transport in this phase increment.

## Automatic demo opening and background worker · Phase 04 Commit 21B

`server/demo-automation.ts` runs strictly opt-in (`DEMO_AUTOMATION_ENABLED=true`, default off) and requires `DEMO_CHAT_ENABLED=true`. Malformed configuration fails closed with a sanitized JSON warning without crashing the HTTP server or adding any public automation control endpoint or browser-selectable tenant. The worker runs PostgreSQL-only with zero TMS or Gemini requests and never requires `DEMO_TMS_ENABLED=true`.

- **Configured mode** validates `TMS_DEMO_TENANT_ID` and `TMS_API_KEY` via `configuredDemoCredential()` and verifies constant-time HMAC fingerprint equality against the enabled `demo` tenant row before opening or claiming. Partial or malformed credentials fail closed with zero synthetic fallback.
- **Local synthetic mode** (`DEMO_AUTOMATION_SYNTHETIC=true`, default off) refuses `NODE_ENV` outside development/test, `EVAL_ENABLED=true`, `DEMO_TMS_ENABLED=true`, `TMS_POLL_ENABLED=true`, any `TMS_*` credentials, non-`127.0.0.1` `HOST`, non-loopback `BROWSER_AUTH_ORIGIN`, `PG_CA_FILE`, non-numeric-loopback or parameterized `DATABASE_URL`, and database names outside `rescue_demo*`/`rescue_test*`. It pins the tenant to `demo-ops-local` using `syntheticDemoFingerprint` (`server/persistence/demo-binding.ts`). Setting both synthetic and real credentials fails closed.
- **Fingerprint and proposal fences:** `claimNextJob()` and `completeJob()` accept optional `credentialFingerprint` so mismatched or rotated workers cannot claim, exhaust or cancel another tenant's valid work (mid-flight mismatch returns `false` without cancelling). `canProcess()` adds a defense-in-depth `NOT EXISTS` check against orphan rows in `proposals` even when `current_proposal_version` is `NULL`.
- **Sanitized observability:** Logs emit only fixed worker/mode/status/error tokens, aggregate counters, delay settings (`accelerated_timing`), and duration — never keys, database URLs, AWBs, NDR IDs, conversation UUIDs, message text or stack traces. `reminder_recorded` timeline summaries state `'Scheduled reminder saved to chat (external delivery not sent)'`.
- **Local unopened demo tooling:** `scripts/demo-unopened-seed.ts` enforces the same numeric-loopback disposable DB and non-production/no-fetch guards and creates only unopened `ndr_events` rows (`auto-001`..`auto-004`). `scripts/customer-demo-grant.ts` extends grant issuance to `--case=auto-001..004` under the same transaction locks and `0600` private file delivery.

## Runtime Gemini privacy boundary

Optional Gemini inference receives one JSON object with a language category,
ambiguity cue, zero to two relative day offsets and zero to two slot
categories. A local grammar must match the entire phrase and emit fixed
enum values. Unknown words, digits in any script, labels, links, control
characters and instructions outside the grammar fail the match. The provider
receives no customer text, history, address, PIN, phone, identifier or TMS
credential. Existing local processing handles address and phone data.

The adapter sends its own server credential in `x-goog-api-key` to the fixed
Gemini API origin. Redirects are rejected. The API key stays outside browser
configuration, URLs and metrics. Response bodies and failures remain inside
the adapter, which exposes only validated clarification topics and fixed
aggregate counters, latency and token counts. The application emits no prompt,
provider response, credential or customer identifier in model diagnostics.
Hosted tracing and access-log redaction remain deployment checks.

Inference runs after the initial snapshot transaction ends. Before storing a
clarification, the service rechecks the bound conversation under lock and
validates ownership, suppression, authorization, version, proposal and
current IST day. The strict schema permits only `date`, `slot` and `none`.
Local evidence must support the topic. The selected reply comes from existing
multilingual templates, and this branch cannot create a proposal or action.

The deterministic conversation path keeps normalized classification local and
stores customer messages encrypted. Opening templates receive only the persisted
reason and language. Neither a language switch nor a bare first-turn affirmative
can authorize a shipment write. Corrections require a fresh response to the
current proposal. Scheduling corrections require explicit date and slot restatement. Explicit contact
withdrawal takes precedence over mixed shipment instructions and suppresses
outreach during takeover or a pending action. The evaluator remains silent on
opt-out. An already dispatched action may need reconciliation.

Offline tests inspect the full outbound request with synthetic privacy
sentinels and reject injected instructions, identifiers, conflicting
suggestions and malformed output. Simulated inference tests (6/6 offline) and
a 2/2 live synthetic operator probe (AQ.-style API key compatibility, max
1359 ms, 237 total tokens) exercise the provider boundary. Real-world
customer conversation accuracy, broader live provider behavior and hosted
privacy remain unverified.

Offline regressions also cover mixed correction and opt-out phrasing, language
evidence and both SQL reason predicates. The isolated PostgreSQL 17 suite passed
synthetic sentinel, stale-proposal, wrong-tenant, closed-NDR and revoked-grant
checks for Commit 10. All four competing COD action states blocked a second action.
The synthetic isolation verifier returned 404 in both cross-tenant directions,
200 for the second tenant and one booking after repeat. Hosted access-log
verification remains pending. The phrase vocabulary can miss out-of-scope wording.
Hosted tracing/log privacy and the 300-conversation evaluation remain future work; broader model privacy controls would be required before sending open-ended customer text to any external model.

## Persistence boundary · Day 2, Commit 6

Keep `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` in server-only configuration.
Each holds 32 independent random bytes encoded in canonical Base64. Share them
across trusted instances. Loss or replacement requires a recovery plan for
existing records, quota identities, suppression references and continuations.
The v1 envelope authenticates purpose and record identity with the tenant,
a fresh 12-byte nonce and 16-byte GCM tag. Purpose-specific subkeys separate
credential, message, proposal and action content. HMAC domains separate lookup
tokens, customer and shipment references, tenant binding and shared quota.

Treat continuation IDs as bearer secrets. Redact evaluator request paths and
headers when configuring hosting and proxy logging. Restrict access to decrypted chat,
action bodies and credential recovery to authorized server code. A validated
provider phone is normalized locally into a keyed reference. Missing, masked
or ambiguous identities block proactive automation. Local suppression applies
before any provider synchronization. The first explicit STOP can reserve
one acknowledgment if policy allows. Repeated requests cannot reserve another.
Treat the reservation as permission only. No delivery is recorded. The first
STOP is stored as an encrypted canonical message. Its timeline contains only
allowlisted event fields. An NDR-level acknowledgment reservation follows
the suppression when a trusted identifier becomes available.

A blocked opt-out can resume with an existing, authenticated grant for the
same evaluator tenant, including one attached to a closed conversation.
Recheck grant expiry and revocation independently from chat access. Missing
authorization has no dispatch marker. Once dispatch is possible, retain
evidence and prohibit replay without authoritative reconciliation.

Only trusted server logic may classify a pending-action follow-up as
unrelated. Keep this control outside public inputs and model outputs.
When cooldown publication fails, retain the provider interval and safe error
category. Do not log connection strings, database exceptions or quota keys.
Uncommitted delays cannot protect other processes during an outage.

The evaluation settings in README allow inactivity through 31 January 2027.
Every read enforces applicable grant and message deadlines independently of
cleanup. Revocation removes credential ciphertext and the lookup digest,
closes open chats and cancels outreach. The persistence maintenance method
`purgeExpired()` closes expired chats, removes expired credentials, clears
message bodies past their closure-based deadline and reclaims idle quota
rows after cooldown. A shorter session lifetime does not extend or shorten
the underlying credential grant. Scheduling maintenance remains an operations
task. Preserve action evidence for pending, blocked and uncertain work. Define terminal
payload deletion, backup retention and shorter production lifetimes before
real customer rollout.

## Evaluator HTTP boundary · Day 2, Commit 7

The two evaluator routes default to disabled and return HTTP 404 in that state.
Literal `EVAL_ENABLED=true` enables the routes, with lazy server-side persistence
configuration. The JSON adapter enforces strict input fields, valid UTF-8 and
a streamed 64 KiB limit. Lookup uses the supplied credential and exact AWB.
Subsequent turns resolve only the opaque evaluator continuation token and check
both grant deadlines, tenant scope, suppression and ownership. The tenant and
conversation locks protect persisted inbound messages, proposal versions and
outbound replies. STOP closes affected conversations and records local opt-out
work in the same transaction.

HTTP responses use `Cache-Control: no-store` and fixed error codes. The app
returns the continuation token only in the start response. The service outputs
generated messages and keeps customer text, credentials and proposal bodies in
the encrypted persistence layer. The timeline uses allowlisted event fields.
Synthetic tests cover rejected requests and sensitive sentinels in response
errors and application logs. Timeout and caller cancellation propagate to the
reader and transaction boundaries. Completed responses release deadline resources.

When enabled, the sandbox evaluator binds
immutable request bytes and an attempt history to the originating tenant,
conversation and grant. Pre-dispatch credential expiry, revocation or integrity
failure blocks the undispatched action as `authorization_required` and releases
its lease without incrementing dispatch attempts. Read-only recovery uses that
grant and keeps inconclusive outcomes in review, rotating failed items to prevent
starvation. POST 200 bodies are discarded by default when unused, and
opt-in `readBody` stays bounded to 2 MiB strict UTF-8 JSON with redirect
protection and single-attempt transport. Upstream HTTP 429 attribution,
`Retry-After` metadata and cooldown persistence are preserved across timeouts
and cancellations. The gated `tms:shipment-inspect --discover-contract --allow-write`
mode projects only allowlisted field names, types, enum classifications, counts
and boolean key/date/slot match paths—never raw credentials, AWBs, customer
names, idempotency keys or response values. Unlisted paths are redacted before
reporting exact-match hints within scheduled events. Both discovery POSTs use the
shared quota coordinator and send once. The result path returns the linked encrypted message only
while the original continuation, grant and message remain valid and outreach
is permitted. Receipts use allowlisted events and omit provider bodies, notes
and credentials. Hosting and proxy access-log redaction, encrypted backups, production
retention scheduling, long-term idempotency-key retention and a named provider
opt-out event remain pending verification (Commit 15 verified the `opted_out:
false → true` state transition). On 24 December 2026,
operator-run live sandbox checks verified re-attempt acknowledgement,
immediate identical-key replay deduplication, repeat-confirmation deduplication
and two-tenant isolation on fresh synthetic fixtures.

## Commit 11 · Address boundary

Only an identified evaluator conversation can present the four encrypted
fields. A keyed binding covers tenant, NDR, conversation, shipment and protected
customer identity. A revision phrase is compared with the persisted proposal.
The server derives every target and grant. Edits invalidate confirmation before
lookup. The second transaction discards stale results after STOP, takeover,
identity change or a newer edit. Exact claims, quota admission, a fresh grant
check and a committed single-attempt marker fence the write. An expired marked
lease requires review. Version-1 replay proofs apply only to re-attempts.

PostgreSQL 17 tests exercised delayed reads, wrong grants, tenant collisions,
stale versions and leases, concurrent bound confirmation, deadline checks,
a failed post-dispatch evidence read and sentinel-free timelines. Authorization
failures leave address writes unconfirmed. A quota deferral records an
allowlisted event before the next eligible claim. Offline tests cover malformed
fields, mismatched PINs and aborts after authorization. Probe diagnostics
project only allowlisted paths under `data`, `result` and `address`. An unknown
wrapper cannot establish serviceability or a verified receipt. Keep PIN paths, request
bodies and provider responses out of access logs and tracing. A sandbox probe
can create a fixture and mutate it. Its fixed arguments and synthetic data
limit scope. The shared `inspectPinResponse()` validates the provider PIN object with a stripping Zod
schema (no `z.any()`, `passthrough()`, coercion or unchecked assertions),
requiring an exact matching string `pincode`, an actual boolean `serviceable`,
and no explicit error or contradictory status flags (`pending: true`,
`ok`/`success`/`accepted`/`updated: false`, non-empty `error`/`errors`, or
negative/pending `status`/`outcome`). Harmless unknown metadata is discarded so
extra provider fields are never stored, forwarded or logged. Operator-run live
PIN discovery verified this shape and the default evaluator uses it with the
conversation's recovered credential and shared quota. In Commit 11 the evaluator
displayed a checked preview without an address writer; Commit 15B subsequently
wired `sandboxAddressEvidence` into `server/eval.ts`.

PIN checks compare exact normalized `status` and `outcome` tokens.
`unserviceable`, `not_serviceable`, `non_serviceable` and `nonserviceable`
conflict with `serviceable: true`. The token `serviceable` conflicts with
`serviceable: false`. A coherent false result requires a replacement PIN.
Unknown metadata cannot establish serviceability.

Runtime retries apply only to transient PIN GET failures, up to three
attempts under the original turn deadline and shared quota. Authentication
errors, recognized redirects, 429s, invalid data and conflicts end the
check. Discovery permits one GET per candidate. After a retry, a correction,
STOP or takeover invalidates the old authorization. An exhausted or
contradictory recheck creates zero actions. Uncertain address writes stay
fenced for review.

For an unavailable PIN check, server warnings use the fixed stage
`address_pin_proposal` or `address_pin_confirmation`, a bounded failure
category, an optional HTTP status (100–599) and a `request_started` boolean.
HTTP 429 failures add only `retry_after_present` and `cooldown_failed`
booleans. The reporter receives no PIN, request path, identifier, response
body, validation issue, configuration variable list or exception text.
The public evaluator response keeps its existing message envelope.

Two operator-run synthetic address probes observed the desired state in
independent shipment GETs after HTTP 200 POST responses. Receipt correlation remained false
and the second probe classified the POST status as unrecognized. A matching
shipment can accompany an unconfirmed write. The synthetic writer treats
`accepted` as pending, rejects conflicting evidence and keeps an uncertain
attempt fenced against replay. Probe output reports allowlisted field names,
booleans, counts and fixed categories. Hosted log redaction still needs
verification.


## Commit 12 · Prepaid, return and opt-out boundary

Payment-mode and return changes require a current, unexpired presentation and
an action-specific confirmation. The app revalidates scope, shipment, NDR
reason, grant, owner, suppression, lease, action version and the 15-minute
dispatch window before marking. A valid in-flight request can settle after
proposal expiry. Receipt storage rechecks the action and lease and rejects
presentation messages as completion receipts.
The encrypted action freezes the target and body. The return reason is a
constant. Payment links, provider bodies and arbitrary receipt fields are
excluded from customer replies and diagnostics. Discovery reports fixed field
types, categories, match flags and counts.

STOP commits local suppression first, including under human ownership and after
authorized ordinary closure. The closed-chat route still verifies the token,
tenant, grant expiry and revocation. The normal receipt route grants access
only to a matching stored receipt. Opt-out processing can borrow a valid
same-tenant credential, while checking the action's own AWB, shipment digest
and suppression. Provider failures or expired credentials preserve local
suppression. A grant that fails local authentication is excluded from further
opt-out selection. Only opt-out is eligible for background dispatch. Shared
quota applies across interactive and background calls. Background recovery
moves expired marked prepaid, RTO and opt-outs to review. Marked authorization
and routing errors preserve uncertainty. Probe diagnostics expose fixed redirect
and quota categories and skip read-back during a provider cooldown.

### Commit 14 · Probe evidence and stale confirmation

Mutation probes require explicit operator approval and a fresh sandbox fixture
with a matching NDR and shipment baseline. `describeBaselineAddress()` allows a
legitimate 3-of-4 or 4-of-4 baseline with valid known field types and no extra
fields to qualify for one synthetic diagnostic address write, without assuming
which field is missing; outgoing address writes and post-mutation verification
retain strict four-field matching. The probe classifies at most 256 timeline
entries and emits only finite normalized categories, counts, known
discriminator presence/types for new unknown events, and exact-match flags
under `diagnostic_only: true`. Baseline statuses, typed non-empty payment-link
evidence (`payment_link` non-empty string or `true`; URL fields non-empty
string only), `payment_link_sent === true` and receipt-only `payment_mode`
claims are separated from after/new-event-corroborated transitions. Missing,
ambiguous, invalid or truncated baseline timelines preserve `null` diff counts
and empty `baseline_recognized_events`. Recognized event-category flags use
two-pass canonical event-signature multiset diffing so metadata-only edits on
existing entries do not assert new actions. Exact `request_key` matches,
same-field opaque receipt IDs and cross-field opaque receipt IDs are reported
separately after excluding identifiers already present in baseline envelopes
and baseline timeline entries. `projectProbeEvidence()` inspects all
recognized timeline containers and event discriminator fields and blocks
`rto_initiated`, ambiguous, invalid or truncated baselines before POST across
all four probe kinds. The address probe checks nested
`data`/`result`/`shipment` AWB mismatches before passing receipt or read-back
snapshots into discovery comparison. Raw field values, unknown field names, free text,
URLs, dates, timestamps, keys, addresses, PINs, AWBs and event text stay inside
the process. Diagnostic GET reads reuse shared reliability with up to three
bounded attempts for transient errors and immediate termination on auth
failures, redirects, malformed responses, identity mismatches and 429
cooldowns. Candidate observations have no role in runtime settlement. The probe
does not replay fixture creation or mutation POSTs. Subsequent Commit 14
operator-run synthetic probes (Node 24.24.0, sanitized findings only) observed
expected transitions for address (3-of-4 baseline, four-field match,
`address_updated` event, no matching request identifier), prepaid initiation
(`cod` → `prepaid_pending`, `payment_link_sent`, link fields, completion
unverified) and opt-out (`opted_out` `false` → `true`, one unrecognized
event), plus an unrecognized RTO status/event transition; all four returned
`ok: false` as discovery findings. Subsequent Commit 15B–15 work superseded the
missing-adapter gap for the verified sandbox paths.

A recognized appointment request supersedes an active address proposal under
the same tenant and conversation lock. Its old confirmation cannot create a
write, and the address reason still forbids a re-attempt. Gemini HTTP 429
cooldown is bounded to one day to keep an extreme header from disabling optional
inference for the process lifetime. The deterministic reply remains available
throughout the cooldown.

### Commit 15B · Evidence-backed sandbox write-back boundary

`server/tms/sandbox-delivery.ts` isolates the verified provider-specific
completion rules from diagnostic scripts (zero imports from `scripts/`) and
keeps `ndr` strictly a lifecycle status rather than a global success value.
`createDeliveryClient()` still defaults to `evidence = undefined` (failing
closed to `unconfirmed`), and `createAddressClient()` gates unkeyed
`address_updated` confirmation behind explicit `{ evidence: sandboxAddressEvidence }`
and a verified eligible 3-of-4 or 4-of-4 differing baseline read before
marking. Nested AWB mismatches (`data`, `result`, `shipment`, depth ≤ 2),
negative/error/pending/conflict flags, key mismatches, metadata-only or
historical timeline entries, ambiguous/truncated timelines, and missing
baselines all fail closed without replay.

Forward migration `db/010.sql` (preserving `001`–`009` unchanged) records
`actions.evidence_source` (`keyed_receipt`, `keyed_readback`,
`sync_corroborated`), distinguishing unkeyed synchronous corroboration from
exact request-ID correlation, and sets `conversations.close_reason =
'payment_pending'` for prepaid initiation so payment-link initiation is never
miscounted as paid or rescued. Already-suppressed remote opt-outs
(`opted_out: true` baseline with no conflict) skip duplicate POSTs and record
`action_already_suppressed`. Unkeyed synchronous corroboration is never
generalized to lost responses or delayed restart reconciliation. Payment URLs
are never emitted in replies, errors, diagnostics or logs.

### Commit 15C · Independent review hardening

Shared pure validators in `server/tms/envelope.ts` enforce consistency across
root, `data`, `result` and `shipment` envelopes through depth 2 (`awb` and
`awb_number`, `idempotency_key`, `address`, `rto_status`, `return_status` and
return booleans). Opt-out dispatch with a baseline adapter now requires a
positively eligible baseline before POST (blocking permanent conflicts,
missing required `opted_out`, nested identity mismatches and HTTP 401/403 as
`blocked/review` to prevent endless worker loops, while deferring transient
429/`Retry-After`, 5xx, timeout and unavailable failures for revalidated
recovery). Immediate silent local suppression commits before provider IO and
survives every provider outcome. Keyed address receipts can no longer bypass
nested identity, address, key, conflict or configured `AddressEvidence`
checks. Unkeyed opt-out verification requires valid comparable non-shrinking
object-entry timelines, validates new event outcome flags, `pending`, errors,
identity, return state, discriminator normalization and negative event tokens,
rejects mismatched or malformed event keys, and passes the actual event-key
classification into `resolveEvidenceSource`. Return-status checks reject
contradictory `rto_status`/`return_status` values across baseline, receipt and
read-back using finite exact token sets (no substring matching). RTO
initiation booleans (`rto`, `is_rto`, `rto_initiated`, `return_initiated`) are
validated separately from physical completion booleans (`rto_completed`,
`return_completed`, `returned`), allowing `rto_initiated: true` alongside
`rto_completed: false` while still rejecting false initiation or true
completion claims.

The independent follow-up blocks an explicit shipment identity conflict before
opt-out in both evaluator and worker dispatch, including with the legacy
synthetic state adapter. A conflict leaves local suppression intact and the
unmarked action in review. Address settlement checks the POST and GET for
conflicting evidence across supported envelopes and sibling address updates.
Timeline corroboration requires preservation of prior evidence. Metadata-only
edits are tolerated, and nested event outcomes must agree with the requested
action. A response keyed to a different attempt leaves the write uncertain
even if the response reports rejection.

### Commit 15 final acceptance evidence

On 25 December 2026, the operator ran all five evaluator modes against the actual
local HTTP endpoints with fresh synthetic shipments and two independent tenant
credentials. All five returned `ok:true`; bidirectional cross-tenant isolation
returned 404/404 with independent second-tenant starts, and all four
confirmation-based actions left the shipment unchanged before confirmation.
Address progressed four-field match `false → false → true → true` (events
`0 → 0 → 1 → 1`); prepaid progressed `COD → COD → prepaid_pending →
prepaid_pending` with payment link `absent → absent → present → present` (one
event, settlement unverified); RTO confirmed the return instruction (`0 → 0 → 1 →
1`, physical return and refund unverified); re-attempt recorded `0 → 0 → 1 → 1`
(delta 1, repeat total 1, omitting date, slot and key read-back); opt-out
progressed `opted_out: false → true → true` (STOP HTTP 200, repeat HTTP 404, no
specific provider event name established). These five action checks do not cover
every possible NDR conversation.

Remaining risks and unverified boundaries: external notification transport,
live demo provider acceptance, full 300-conversation evaluation and measured
accuracy, hosted AWS deployment and HTTPS verification, reverse-proxy
access-log redaction, production retention scheduling and backups, and
long-term provider guarantees (including idempotency-key retention). Opt-in
durable reminder and handoff scanning was subsequently implemented locally in
Commit 21B (`DEMO_AUTOMATION_ENABLED=true` with `DEMO_CHAT_ENABLED=true`;
PostgreSQL-only, zero TMS/Gemini calls).

### Commit 15E · Evidence and write-back safety hardening

Following independent static review of Commit 15 (before any new live check),
seven safety gaps were reproduced failing-first and corrected locally without
changing migrations `001`–`010`, evaluator HTTP contracts, customer identity or
STOP policy:

- `splitContractTokenParts()` in `server/tms/envelope.ts` keeps
  `normalizeContractToken()` strict (`[\s_-]+`) while allowing exact
  camelCase/acronym and separator-consistent conflict checks for
  `isRtoConfirmedToken()`, opt-out negative events (`optOutFailed`,
  `opt-out.failed`, `opt_out:denied`, `rtoConfirmed`, `RTOConfirmed`,
  `rto.cancelled`, `rto/completed`), and PIN serviceability contradictions
  (`notServiceable`, `not.serviceable`, `not-serviceable`, `NOT  SERVICEABLE`,
  `not_serviceable`, `nonServiceable`, `non-serviceable`, and `SERVICEABLE`
  against `serviceable: false`).
- `inspectPaymentLinkFields()` distinguishes absent optional link fields from
  explicitly inactive, invalid or contradictory link fields across root, `data`,
  `result` and `shipment` envelopes in both receipt and read-back.
- Coherent already-applied baselines (`prepaid_pending`, `payment_link_sent`
  with matching `prepaid`/`prepaid_pending` mode and no contradictory link
  evidence; `opted_out`/`opt_out`/`suppressed` with `opted_out: true` and no
  conflicting alias) block duplicate POSTs as `blocked/review` without claiming
  the current action succeeded or settled; already-suppressed baselines record
  `action_already_suppressed`. Status-only or contradictory baselines remain
  `ineligible` with zero POSTs.
- Keyed address receipts with HTTP `202` are rejected universally in both
  `describeAddressReceipt()` and `createAddressClient.resolve()` (updating the
  prior Commit 11 test expectation). POST bodies carrying incompatible
  cross-action statuses (`rto_confirmed`, `rtoConfirmed`, `RTOConfirmed`,
  `rto.cancelled`, `prepaid_pending`, `payment_link_sent`, `opted_out`,
  `suppressed`) across envelopes or sibling `address_update` rows cannot be
  overridden by keyed read-back.
- `server/address-turn.ts` reuses `deliveryRateLimited()` so redirected HTTP
  `429` responses emit `action_dispatch_deferred` rather than
  `action_quota_deferred`.
- `scripts/eval-verify-actions.ts` mirrors acronym splitting independently in
  `countNormalizedEvent()` so `RTOConfirmed` counts accurately without relying
  on the runtime settlement verdict.

These Commit 15E corrections are locally verified on synthetic fixtures and
isolated PostgreSQL only; they have **not** yet received live sandbox
verification. The 25 December 2026 live sandbox evidence recorded above
predates Commit 15E.

### Commit 15F · Final safety hardening, verifier separation and STOP observability

Building on Commit 15E without altering migrations `001`–`010`, evaluator HTTP
contracts or customer-level STOP policy:

- **Provider evidence hardening (`server/tms/envelope.ts`,
  `server/tms/sandbox-delivery.ts`, `server/tms/address.ts`):** Added bounded
  conflict-only punctuation/camelCase/acronym splitting
  (`splitConflictTokenParts()`, leaving `normalizeContractToken()` and
  `splitContractTokenParts()` strict so positive matchers never widen).
  Opt-out timeline validation rejects explicit failure, reversal,
  resubscription and incompatible lifecycle events (including
  `opt_out_failed!`, `RTO_NOT_CONFIRMED`, `rtoInitiated`, `reSubscribed`) while
  preserving legitimate unknown non-contradictory metadata (such as
  `do_not_contact` and `un_subscribed`). Present `payment_link_sent` fields must
  be actual booleans agreeing across supported envelopes, settlement and
  already-applied baselines. PIN serviceability conflict checks reject
  `un_serviceable` and equivalent negative forms against `serviceable: true`
  in both `status` and `outcome`.
- **Verification-only credential separation (`scripts/eval-verify-actions.ts`,
  `scripts/eval-verify-cli.ts`, `scripts/eval-verify-local.ts`):** Live
  `--case=opt-out` requires a valid server-side `EVAL_VERIFY_OPTOUT_TMS_API_KEY`
  distinct from both `TMS_API_KEY` and `EVAL_VERIFY_SECOND_TMS_API_KEY`, fails
  before fixture creation or network traffic when missing or conflicting, never
  falls back to `TMS_API_KEY`, and never accepts keys as CLI arguments.
  Synthetic verification generates isolated ephemeral credentials and requires
  no real keys. Public evaluator routes continue using the request-supplied
  `tms_api_key`.
- **Post-commit suppressed-start diagnostic
  (`server/persistence/conversations.ts`, `server/conversation.ts`):** Only
  after a committed suppression outcome blocks conversation start does the
  evaluator emit `{"evaluator":"start","result":"customer_suppressed"}` while
  returning unchanged HTTP 404 `{"error":"missing"}`. Unknown AWBs, auth
  failures, missing identity, ordinary closed conversations, provider failures
  and rolled-back transactions do not emit it.
- **Read-only uncertain opt-out inspector (`scripts/tms-optout-inspect.ts`,
  `server/tms/sandbox-delivery.ts`):** Operator-only CLI defaults to local
  read-only database inspection scoped to the tenant derived from
  `TMS_API_KEY`. Explicit `--sandbox-get` performs bounded single-attempt GETs
  at the fixed sandbox origin with validated AWB binding, shared quota
  coordination, timeouts and redirect rejection. It never issues POSTs, retries
  uncertain writes, modifies business state or settles actions from
  `opted_out: true` alone (`causation_proven: false` always).

Both Commit 15E and Commit 15F are locally verified on synthetic fixtures and
disposable PostgreSQL 17 only; fresh live sandbox verification remains pending.
The 25 December 2026 live sandbox evidence recorded above is historical
evidence prior to Commits 15E–15F.

Development assistance came from ChatGPT, OpenAI Codex and Google Antigravity
as the three primary assistants, with supplementary static review and
documentation assistance from GitHub Copilot on 25 December 2026 (Copilot did
not execute tests or network calls). Operator-run live sandbox and Gemini checks
were executed separately by the operator. Runtime Gemini is an optional
server-side scheduling clarification feature using allowlisted categories only,
not an implementation assistant or autonomous mutation authority.
