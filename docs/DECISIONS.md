# Decisions

Record only choices with a consequence. Add a date, rationale, trade-off and revisit condition when one changes.

| 21 Dec 2026 | Why | Revisit when |
|---|---|---|
| Node 24, strict TypeScript, React, Vite, Hono and Zod | A single language and deployable process. Node runs erasable server TypeScript directly. Type checking runs separately. | A library needs transpilation or hosting requires another runtime. |
| Plain CSS for the preview | The first interaction needs a single stylesheet and no component setup. | Multiple console views need common components. |
| PostgreSQL with pg and SQL | The tenant and event primary key is visible in db/001.sql. Action constraints and job leases will use the same DB. | Measured queue load merits a separate worker. |
| One typed flow for chat and evaluator | Parsing is separate from permission, confirmation and write-back. Use an external model only after safe local preprocessing. | Measured misses justify a more complex flow. |
| Poll with reconciliation | The kickoff reports dropped webhook events. Budget by API key, share between background and interactive requests. | Webhooks improve latency while polling remains the fallback. |
| Working assumption for STOP | Immediately suppress outreach, issue opt-out, allow at most the brief acknowledgement expected by sample labels, then silence. | Organizer guidance clarifies whether to return an empty reply on the initial STOP. |

| 22 Dec 2026 | Why | Revisit when |
|---|---|---|
| Bound read request inputs to 128 AWB and 4096 credential characters | Limit query and header size before a request. Preserve exact AWB spelling and case, including leading zeroes. The local limits may reject larger provider values. | Sanitized provider contract evidence establishes different limits or field types. |
| Preserve validated Retry-After intervals in the reader and both manual tools | Share the parsing rules and report only the numeric interval. A caller must compare seconds with its remaining budget before scheduling a retry, since shortening the interval could retry too early. | The action or ingestion retry scheduler is implemented. |
| Limit each read to 2 MiB of bytes delivered by fetch | Budget 32 KiB per record for 50 records plus 448 KiB for envelope and variation. Count the stream independently of Content-Length. Cancel overflow and classify it with invalid UTF-8 and JSON as malformed_response. Transport errors remain unavailable. | Sanitized page sizes or provider limits become available. |
| Share exact AWB validation and typed filtered-result checks | Accept bounded strings with internal spaces and punctuation. Reject C0, DEL, C1, edge whitespace and lossy encoding. Preserve leading zeroes and reject numbers. Presence alone cannot verify a filter. | Provider documents the grammar or filtered envelope. |

| 23 Dec 2026 | Why | Revisit when |
|---|---|---|
| Atomic in-process rolling admission by HMAC-SHA256 credential fingerprint | Count every attempt against 30 per 60 seconds. Background admission stops at 24 total attempts to reserve six interactive slots. Use monotonic time, expire idle state on access and defer new credentials at the 4,096-window cap. Track up to 4,096 additional expired windows awaiting headers or serving a late cooldown so one delayed 429 stays scoped to its credential. Unsettled requests can retain capacity when both tables fill. Process restart loses quota and cooldown state. Separate processes use independent budgets. | Add PostgreSQL-backed coordination with a stable protected fingerprint, shared time source and atomic reservation and cooldown transactions. |
| Read retries use a single elapsed deadline | Up to three total attempts with exponentially increasing jitter from a 300 ms base. Convert the caller deadline once, cap each attempt at four seconds and consume the budget during admission, sleep and body reads. Cancel waits and requests on abort. Apply the elapsed cutoff to all response types while retaining any provider cooldown. HTTP 429 shares a cooldown across the credential and preserves validated intervals, with jittered backoff for absent metadata. Terminal classifications and schema failures end the read. | Hosted turn budget and live provider failure behavior are verified. |
| Manual diagnostics share admission with application reads | Keep a single attempt per diagnostic GET to make the observed failure meaningful. Apply the same four-second attempt cap, using a five-second total sample budget and four seconds for the typed verifier lookup. Each CLI invocation is a separate process. | Persistent coordination is implemented. |
| Ordered SQL migrations with a PostgreSQL session lock | Reuse idempotent 001 for legacy installations. Record each numbered SQL file in the same transaction as its changes. | The deployment requires a migration service or transaction pooling. |
| Serialize demo scans per tenant and commit one page at a time | A dedicated session holds an advisory lock across reads. Page writes and the resume cursor commit together. Revisit page 1 on completion or after one hour to recover shifts. Replay keeps the normal cursor. | Confirm provider pagination or observe scans too large to finish within the restart interval. |

| 23 Dec 2026 | Why | Revisit when |
|---|---|---|
| Return rate-limit source and known delay from read admission | Distinguish actual provider cooldowns, local capacity and unavailable attribution. Preserve a direct validated Retry-After or an enforced admission interval. Omit unknown delays. | Shared PostgreSQL admission and provider contract verification. |
| Opt-in paced CLI with a one-hour elapsed budget | Release the tenant advisory lock and database session before waiting on a rate limit. Reload the durable cursor after reacquisition and count pages across the invocation. Keep replay and dry-run cursors local. The background poller skips ticks during its last known cooldown. | Measured scan duration or cross-process rate-limit coordination. |

### Day 2, Commit 6 · 23 December 2026

| Decision | Reason and trade-off | Revisit when |
|---|---|---|
| Use migration 003 for nine additional application tables | Backfill existing demo labels and preserve the ingestion primary key and checkpoint. A tenant row lock simplifies race handling across customer STOP, conversation changes and authorization. | Measured tenant contention requires finer locking. |
| Store evaluator grants, messages, proposals and operation bodies as versioned AES-256-GCM envelopes | Server-only independent identity and encryption keys permit restart recovery with PostgreSQL alone. A keyed continuation lookup supports the fixed follow-up contract. | Before changing either key or adding key rotation. |
| Use 45-day credential and session lifetimes and 45 days of message retention after closure | Delayed automated evaluation must remain possible through 31 January 2027. Verified repeat starts reuse active grants without extending them. Revocation closes open chats immediately. Expiry blocks continuation immediately and maintenance closes expired chats so their retention clock can start. | Set shorter production policies before rollout. |
| Derive a tenant and delivery-policy customer reference locally | Require an explicit Indian country prefix and complete mobile number. Unidentified recipients cannot receive automated outreach. A later match extends an NDR STOP. A shipment digest deduplicates external opt-out independently of customer scope. STOP defaults to silence with an optional first-transaction acknowledgment reservation. | Provider identifier formats and additional messaging channels are verified. |
| Consume the latest presented version once and save immutable operation bytes and key | A clear latest confirmation remains valid after correction. Ambiguity and stale captures cannot create an action. Expired leases after dispatch enter reconciliation. | The provider supplies definitive idempotency and timeline semantics. |
| Coordinate all default TMS attempts in PostgreSQL | A stable quota digest, bounded array, server clock and atomic cooldown extension replace per-process accounting for deployed reads. A small dedicated pool avoids starvation behind scan sessions. | Database connection capacity or admission latency warrants another allocation. |
| Lease scheduled work with a 15-minute reminder delay and another 15 minutes after completion | One job per conversation and kind. Claims are recoverable and a final version and ownership check fences stale work. | The delivery channel and pilot timing policy are finalized. |
| Apply changes after 003 in forward migration 004 | An operator may already have applied 003. Keep the ledger intact, distinguish blocked actions from uncertain dispatches and preserve immutable operation data. | Further schema changes require a new migration. |
| Separate conversation and authorization versions | Acknowledgments must invalidate stale model output while preserving a confirmed operation. Unclassified or material changes pause dispatch for review. PostgreSQL governs expiry. A transient PIN outage leaves the presentation recheckable. | The shared conversation service implements broader deterministic intent handling. |
| Resolve evaluator opt-out grants by tenant | A credential is bound to the verified tenant. A suppressed shipment can use an existing grant without a new conversation. Missing authorization blocks work. Preserve the first acknowledgment reservation on promotion. | Provider authorization becomes shipment-specific. |
| Permit two automatic lease recoveries before review | Preserve work after three interrupted claims. Count actual dispatch attempts independently. A possible remote effect always requires reconciliation. | Worker failure data supports a different bound. |
| Keep observed 429 evidence when durable publication fails | Stop retries and retain a bounded local cooldown. Other processes cannot observe uncommitted delays. Late committed reservations stay charged when caller deadlines expire. | A coordinated outage recovery mechanism becomes necessary. |

### Day 2, Commit 7 · 23 December 2026

| Decision | Reason and trade-off | Revisit when |
|---|---|---|
| Run each deterministic turn in one short tenant-locked transaction | Capture the conversation version before locking and recheck it under lock. Inbound messages, proposal changes and outbound replies commit together. Conflicting concurrent turns receive 409. STOP bypasses the version comparison. Keep external reads outside the transaction. | Model inference or wider channel concurrency requires separating interpretation from the fenced commit. |
| Require an explicit date and slot after a prior presentation | The fixed evaluator message contract supplies text only. Restating the current choice fences ambiguous delayed confirmations following a correction. | A channel supplies a trusted prompt identifier or measured evaluation behavior warrants an equally safe confirmation rule. |
| Enable the exact hooks with the initial English flow and defer proposal consumption | Local validation and conversation recovery can be tested independently. A valid confirmation leaves the presentation available and reports booking unavailable. Future execution requires a fresh confirmation, an immutable action and provider evidence. | Commit 8 connects dispatch and reconciliation to confirmation. |
| Use one 22-second evaluator response budget | Include streamed input, reserve time for opening persistence and retain existing TMS retry and attempt bounds. Bound database waits and clear the request timer and listener at completion. A lost database result still requires reading durable state. | Hosted request limits and measured latency are verified. |

### Commit 8 · 24 December 2026

| Decision | Reason and trade-off | Revisit when |
|---|---|---|
| Inspect shipment metadata through a separate manual command | Reuse the fixed-origin GET reader and quota coordinator. Restrict shipment AWBs to a single unreserved URL segment and keep the existing NDR query validator. A fixed output allowlist bounds incidental disclosure and limits discovery to candidate fields. | Sanitized sandbox evidence establishes shipment identifier grammar, timeline structure and action correlation. |
| Keep sandbox outcome classification tied to the original action | The observed HTTP 200 and schedule event establish the response shape. Use one timeline row matching the stored date, slot and key after response loss. A synchronous HTTP 200 and exact AWB can supply evidence when the parsed receipt has no explicit rejection or pending flag. A clean baseline and one newly scheduled event corroborate it without requiring undocumented field echoes. Preserve inconclusive writes for read-only reconciliation. | A sanitized live sample or provider documentation establishes the authoritative appointment fields, definitive rejections and same-key retention. |
| Keep every authorized attempt and replay authorization in 005 | A deferred lease does not count as a provider attempt. A new marker appends immutable history, and replay is fenced by the prior attempt, intact consent and an expiring proof. The existing result message retention also applies to completed-result retrieval. | Provider evidence supports a different replay policy or measured recovery volume warrants a background worker. |
| Require a verified fixture provider for operator write verification | A fresh fixture is the boundary for safe mutations. The local verifier uses the actual HTTP hooks with an isolated synthetic provider. Regular mode creates a dedicated sandbox fixture and verifies a clean booking baseline before starting the evaluator. | Verified live on 24 December 2026: fixture creation (`HTTP 201`), acknowledged booking (`booking_delta: 1`), repeated-confirmation deduplication (`bookings_after_repeat: 1`) and two-tenant isolation (`404`/`404`, second-tenant start `200`). |
| Separate pre-dispatch deferral classes in forward migration 006 | Preserve applied migrations 001–005 unchanged. Keep `quota_deferred` strictly for actual rate limits, and classify database, configuration, deadline and other pre-dispatch failures distinctly without incrementing `attempt_count`. Block undispatched actions on credential expiry/revocation/integrity failure (`authorization_required`) and exclude blocked re-attempts from queue claims. | Provider error semantics or retry policies change after live discovery. |
| Discard unused POST 200 response bodies by default while allowing bounded `readBody` | Avoid buffering slow or oversized POST bodies in the default execution path where only timeline GET evidence determines success. Keep opt-in bounded 2 MiB UTF-8 JSON reading available for live contract discovery and future evidence adapters that require POST body fields. | Live sandbox discovery shows POST body fields are required for booking confirmation or correlation. |
| Extend `tms:shipment-inspect` with gated `--discover-contract --allow-write` | Reuse the existing allowlisted shape projection and identity checks on one newly created synthetic shipment (`POST /v1/sandbox/ndr`, baseline `GET`, reason `GET`, single `POST /v1/shipments/{awb}/reattempt`, after `GET`) without adding a separate unrelated script or enabling automatic replay. | The command uses shared PostgreSQL admission for both POSTs and projects match paths by schedule event. Provider documentation and targeted sandbox evidence must establish appointment and correlation fields. |
| Verify sandbox acknowledgement separately from schedule visibility | Read the shipment before dispatch and require a new scheduled event after a matching synchronous acknowledgement. Give a newly acknowledged action one additional bounded read for visibility. The live verifier checks counts on the same shipment and the exact evaluator reply. | Live acknowledgement and repeat deduplication passed on 24 December 2026. Revisit if provider documentation establishes explicit date/slot echoes, rejection statuses or action correlation IDs. |
| Share the discovery event spelling rules across all sandbox reads | A label can be recognized in discovery after normalization while previously counting as zero in the evaluator. Normalize case, edge whitespace, spaces and hyphens before comparing the same event token. Treat other event tokens as separate values. | Provider examples may establish additional event meanings or shape variants. |
| Allow one immediate same-key retransmission under the original lease | Reconciliation gets the first chance to settle the action. Fresh quota, current consent and the existing database replay guards must authorize attempt two in the same transaction. A restart sees either the first marker or the second marker, with no pending retry to claim. The local cutoff is the turn deadline or the original lease expiry. | Operator-run live replay probe passed on 24 December 2026 (`same_key_and_body: true`, `acknowledged: true`, `replay.schedule_delta: 0`), supporting bounded same-turn retries. Delayed recovery remains read-only because long-term idempotency retention, independent date/slot fields and action-specific timeline correlation IDs remain unverified. |

### Commit 10 · Bounded multilingual scheduling

Use deterministic phrase recognition and fixed localized replies for five
authenticated opening reasons. Re-attempts use a narrower allowlist. Unreachable
and future delivery can schedule directly. COD shortfall needs an explicit slot
request with no competing action. Unresolved address and refusal cases cannot
schedule directly. Allowing every open NDR would obscure unresolved issues.
Treating all multilingual text as a model request would add uncertainty and a
data boundary. The bounded parser trades vocabulary coverage for predictable
confirmation, correction and suppression rules.

Migration 007 replaces the live reason predicates in `guard_action` and
`reattempt_authorized`. Widening only one function would accept an action at one
stage and reject it at another. The version-1 payload, history, replay proof
and other guards are preserved. The COD competing-action check runs in
application code under the tenant lock, blocking confirmation while a
non-opt-out action on the same NDR is pending, processing, uncertain or blocked.

### Commit 11 · Exact address claims and receipts

Use a tagged version-0 envelope and separate receipt reference in migration
008. An unfiltered queue claim could lease another shipment. Version 1 carries
scheduling-specific replay and receipt rules. The extra discriminator and
trigger keep legacy actions separate and permit one address marker. A
confirmed action freezes the target and body. A read-only check can settle
a lost reply only with exact action evidence. This trades automatic retries
for operator review when evidence is missing.

Split draft and confirmation processing around the PIN GET. Extra transactions
let STOP and corrections proceed during lookup.

Operator-run live read-only PIN discovery on 24 December 2026 returned HTTP 200
with a matching string `pincode`, boolean `serviceable` and one harmless extra
field (`extra_field_count: 1`). Rejecting all unknown provider fields blocked
PIN validation, so runtime and probe share `decodePinResponse()` in
`server/tms/address.ts`, using `z.object()` to strip unknown metadata while
requiring exact string/boolean types and failing closed on missing, mismatched,
wrapped or contradictory/error responses.

Runtime and probe share receipt and snapshot validation. Early unkeyed HTTP 200
address responses could not be attributed by read-back alone, so Commit 11 kept
the live writer gated behind `AddressEvidence` until Commit 14–15B established
the verified baseline-plus-`address_updated` synchronous corroboration rule.
HTTP 200 `accepted` remains pending, unknown receipts stay unconfirmed without
replay, and unkeyed read-back alone cannot attribute a change when another
writer could act.


### Commit 12 · Confirmed prepaid and return requests, remote opt-out

Prepaid and return commands name a proposal revision and action. A single
localized dispute question survives restarts and language changes. Acceptance
before confirmation returns the conversation to collection with seller guidance. Reconsideration during a confirmed action uses review. Migration
009 adds a dedicated wire flag and receipt reference for confirmed prepaid and
return actions. Legacy, re-attempt and address rows retain their authorization and
marker rules. The evaluator can submit the documented requests once after the
marker. Synthetic tests can supply explicit completion evidence. Live success
requires a provider contract for the exact effect, so a generic 2xx or unfamiliar
receipt stays in review.

STOP retains the existing local suppression transaction and shipment-level
deduplication. A separate post-commit attempt and an opt-out-only scan share
the existing action leases and PostgreSQL quota. A grant from another
conversation may authorize that tenant's opt-out. The immutable shipment target
does not change. Only outstanding work without a dispatch marker can be sent
after restart. Marked, inconclusive writes require reconciliation.


#### Dispatch window and opt-out recovery trade-offs

Proposal expiry controls consumption, while a separate 15-minute dispatch window
starts at consumption so an authorized in-flight request can settle after
proposal expiry. Required baseline failures defer before marking; marked
authentication and routing failures remain uncertain rather than replaying. The
opt-out worker skips corrupt grants, gives each target its own deadline and runs
a separate recovery pass for expired marked actions. Diagnostics report fixed
payment-mode, redirect and quota categories and skip read-back during cooldown.

### Commit 13 · Allowlisted Gemini scheduling clarification

Require a full match against a small multilingual scheduling grammar before
constructing provider input. Sending categories instead of redacted prose
avoids relying on name or address recognition for privacy. This limits
coverage for open-ended text and privacy-sensitive contexts. The model can
choose a clarification topic supported by local candidates. Existing reply
templates and deterministic authorization keep it outside shipment decisions.

Use native fetch and the official Gemini structured-output REST contract.
Run inference between the snapshot and the locked turn. If another turn,
takeover or STOP changes the snapshot, reject the pending response before it
stores a message or updates a proposal. An IST date rollover falls back to
deterministic processing with the new date.

Keep admission limits, cooldown and counters in memory across tenants of one
evaluator process. A 2.5-second cap, one attempt and no queue protect the
existing turn budget. Replicas and restarts have independent limits. The
AQ.-style API key allowlist accepts `[A-Za-z0-9._-]{16,256}` without relaxing
header-injection checks. Revisit coverage and provider coordination when
measured real-world traffic and accuracy justify changes.

### Commit 14 · Discovery stays outside settlement

Require a fresh matching shipment baseline for operator mutation discovery.
Validate existing provider baseline addresses separately from strict four-field
outgoing writes so legitimate 3-of-4 baselines can be probed symmetrically
without weakening post-mutation exact matching. Compare COD to prepaid and keep
bounded finite-token `contract_discovery` diagnostics (`diagnostic_only: true`)
separate from runtime confirmation. An action label in an unknown provider
contract, even when accompanied by a matching key, requires verified semantics
before we use it for evaluator success. Keep the live address writer and
default `DeliveryEvidence` implementation gated until fresh sandbox evidence
establishes the exact completion contracts, and continue fencing uncertain
mutations from replay.

Retire an address proposal when the customer switches to a recognized
appointment request. The address reason still has no scheduling authority.
Bound an extreme Gemini `Retry-After` at the existing one-day admission
horizon so optional inference can recover in a long-lived process.

Operator sandbox discovery kept completion rules gated until each provider
contract was observed: address `3-of-4 → 4-of-4` with `address_updated`,
prepaid `cod → prepaid_pending` with `payment_link_sent`, opt-out
`opted_out: false → true` and RTO `["rto", "confirmed"]` (Commit 15A).

### Commit 15B · Standalone runtime adapters and migration 010

Following Commit 15A (`scripts/phase3-rto-evidence.ts`) and the operator-run
live RTO probe observing ordered normalized tokens `["rto", "confirmed"]`
across receipt status, changed GET status (from `ndr`) and one new timeline
event (baseline `delivery_failed`, no request ID, no conflict), implement
provider-specific runtime completion rules in `server/tms/sandbox-delivery.ts`
without importing `scripts/` diagnostics or expanding generic status lists
with `ndr`. Keep `createDeliveryClient()` failing closed without an explicit
adapter and wire `sandboxAddressEvidence` and `sandboxDeliveryEvidence` only
in `server/eval.ts`.

Add forward migration `db/010.sql` (preserving `001`–`009`) to persist
`actions.evidence_source` (`keyed_receipt`, `keyed_readback`,
`sync_corroborated`), `conversations.close_reason = 'payment_pending'` for
prepaid payment-link initiation (distinct from paid shipments and rescued
deliveries) and timeline events `payment_link_initiated`,
`action_evidence_keyed`, `action_evidence_corroborated` and
`action_already_suppressed`. Treat already-`opted_out: true` baselines as
`already_applied` without forging `dispatch_started_at` or sending duplicate
POSTs (preserving `db/003.sql` invariants). Treat `["rto", "confirmed"]` strictly
as a confirmed return instruction, never physical return completion. Keep
unkeyed synchronous corroboration scoped strictly to HTTP 200 receipt +
verified baseline + independent HTTP 200 GET, never delayed restart recovery.
Revisit when operator-run live evaluator runs or provider docs reveal keyed
event IDs, payment settlement webhooks or physical RTO completion states.

### Commit 15C · Shared envelope checks and staged RTO booleans

Extract pure bounded validators into `server/tms/envelope.ts` to eliminate
divergent root-only vs nested envelope checks across `address.ts`,
`delivery-actions.ts` and `sandbox-delivery.ts` without introducing circular
imports or diagnostic-script dependencies. Gate `opt_out` dispatch under
`transport.evidence.baseline` on a positively eligible baseline, using
`block_reason = 'review'` for permanent conflicts and non-transient auth/HTTP
failures so worker retries never spin indefinitely while preserving transient
deferral and `Retry-After` recovery. Keep `!transport.evidence.baseline`
compatible with the existing Commit 12 `delivery_stop_provider_rejection`
contract test (`baseline: 'mismatch'` with `{ state, receipt }` only) while
still blocking non-transient baseline HTTP errors and explicit rejections.
Separate initiation booleans from physical completion booleans so staged
`{ status: 'rto_confirmed', rto_initiated: true, rto_completed: false }`
responses confirm as return instructions rather than failing closed, without
ever claiming physical return completion. Require valid comparable timelines
and per-event validation (including event-level `idempotency_key` matching)
on opt-out verification so missing or malformed timelines cannot conceal
contradictory events.

### Commit 15D.1 · Normalize domestic mobile format at the Indian TMS boundary

The operator diagnostic showed that the trusted TMS sends domestic Indian
mobile strings. Qualify only exact ten-digit ASCII strings starting with 6–9
from its `customer.phone` field before the existing `+91` validator and tenant
digest. Evaluator lookup and ingestion share this boundary. The same number
keeps its existing reference and suppression across representations. The
generic validator still requires the explicit country code and rejects
placeholders. Phone text supplied in chat and unverified provider fields
cannot establish an identity or authorize a mutation.

### Commit 15D.2 · Diagnose unavailable PIN rechecks before dispatch

The operator's address evaluator reached a presented proposal and then
recorded `pin_unavailable` with zero actions. That event covers admission,
transport and response validation failures. A synthetic HTTP 503 reproduced
the timeline, but the original upstream result is unknown. Report the
failure at the PIN reader while it still has the category and HTTP status.
Keep the existing single attempt per check and require fresh confirmation
after an outage. Reusing the preview result could authorize an address
whose serviceability has changed.

### Commit 15D.3 · Bound runtime PIN retries and reject conflicting serviceability

Synthetic tests reproduced a single failed GET ending a check even when
the next response would succeed. Runtime PIN checks now opt into the shared
reader's three-attempt limit for transient failures. HTTP 429 stops the
check and shares the cooldown. The default stays at one attempt to keep
discovery within six GETs. A fresh confirmation is still required after
exhaustion. Mutation retries are outside this policy.

The decoder previously accepted a positive boolean alongside an explicit
unserviceable status. Compare both status fields against the boolean using
exact serviceability tokens, including the equivalent English spelling
“non-serviceable”. A generic successful lookup can report a coherent
negative result. These synthetic reproductions leave the original live
failure cause unresolved.

### Commit 15E · Keep positive token normalization strict and reject HTTP 202 address receipts

Add `splitContractTokenParts()` in `server/tms/envelope.ts` for exact
camelCase/acronym and separator-consistent conflict checks (opt-out negative
events, `isRtoConfirmedToken()`, PIN serviceability contradictions and
incompatible address POST statuses) while leaving `normalizeContractToken()`
restricted to `[\s_-]+`. Widening `normalizeContractToken()` globally would
risk turning punctuation-separated or camelCase variants into recognized
positive status or mode tokens.

Reject HTTP `202` universally as independent address completion evidence in
both `describeAddressReceipt()` and `createAddressClient.resolve()`, matching
`delivery-actions.ts` and updating the historical Commit 11 test expectation
from `[202, 'confirmed']` to `[202, 'unconfirmed']`. HTTP `202` means accepted
for processing, not completed.

Permit coherent already-applied baselines (`prepaid_pending`,
`payment_link_sent` with `prepaid`/`prepaid_pending` mode and absent optional
link fields; `opted_out`/`opt_out`/`suppressed` with `opted_out: true` and no
conflicting alias) solely to block duplicate POSTs (`blocked/review`), never to
claim the current action caused a link delivery, settlement or suppression.
Contradictory `payment_link_sent: false`, inactive, invalid or conflicting
link fields remain `ineligible` with zero POSTs. Keep Commit 15F (post-STOP
verification fixture isolation) separate.

### Commit 15F · Dedicated opt-out verifier key, suppressed-start diagnostic and read-only inspector

Keep customer-wide STOP suppression unchanged in production and isolate
repeatable live opt-out verification strictly in verification tooling via
`EVAL_VERIFY_OPTOUT_TMS_API_KEY` (distinct from `TMS_API_KEY` and
`EVAL_VERIFY_SECOND_TMS_API_KEY`, server-side only, failing closed before
fixture creation). Do not add phone overrides to fixture creation or auto-create
sandbox tenants.

Emit `{"evaluator":"start","result":"customer_suppressed"}` strictly after a
committed suppression outcome while keeping HTTP 404 `{"error":"missing"}`
unchanged, avoiding transaction-internal logging that could mislead on
rollback. Add `scripts/tms-optout-inspect.ts` as a read-only operator CLI
(local by default; explicit `--sandbox-get` for bounded fixed-origin GETs) that
distinguishes observed remote suppression from proof of historical causation
without settling uncertain actions.

Use a dedicated conflict-only tokenizer (`splitConflictTokenParts()`) in
`server/tms/envelope.ts` to catch punctuated opt-out failures and PIN
contradictions without widening positive matchers, require actual booleans for
present `payment_link_sent`, and reject `un_serviceable` against
`serviceable: true`. Revisit once fresh authorized tenants run live
post-15F acceptance.

### Commit 17 · Separate PostgreSQL browser authentication

Use CLI-provisioned demo operator accounts with salted scrypt and stable UUIDs. Use distinct cookie names, digest domains and persistence tables for operator and customer authentication. Fixed login buckets keep admission shared and bounded without trusting proxy-supplied client IPs. Review global limits and add edge controls before hosting.

Issue customer grants from trusted server code after recipient verification. Exchange consumes the grant and creates a conversation-bound session in one tenant-locked transaction. Use the same lock order to recheck a live session for STOP and apply the established local suppression policy. Keep browser origin checks scoped to browser mutations. The evaluator continues to use its current transport authorization and request contract.

### Commit 18 · Authenticated operations console, safe takeover and explicit SPA routes

Expose `/api/ops/conversations` (list, detail, sequence-cursor messages, allowlisted shipment timeline, takeover and reply) through the existing Commit 17 browser authentication middleware and cookie/origin/JSON boundary rather than introducing a second auth system. Re-verify the operator session inside every read query and `FOR SHARE OF o, s` under the tenant lock on every mutation so logout, operator disablement or tenant suspension cannot be bypassed while waiting on locks.

Tighten `conversations.takeover()` and the ops takeover route to reject suppressed conversations and already-assigned human conversations even when the caller supplies a fresh conversation version. Bot-owned conversations and unassigned human handoffs may be claimed; repeated same-operator takeover with the current version is a no-op. Reuse `conversations.reply()` with `expected_version` so rapid double-submits and stale replies deterministically fail with HTTP 409 without silent retries. Provide server-resolved localized templates in `shared/ops-templates.ts` and a heuristic policy check on free-form operator text that never rewrites text or authorizes TMS mutations.

Add forward migration `db/012.sql` (preserving `001`–`011`) with partial demo-scoped inbox indexes and `suppressions_by_ndr`. Keyset pagination uses `(updated_at, conversation_id)` with microsecond-preserving UTC timestamps and deterministic tie-breaking. Limit `POST /api/customer/messages` strictly to STOP and human-owned conversations with zero bot replies or TMS calls. Serve `dist/index.html` only for an explicit allowlist of SPA routes (`/`, `/ops`, `/ops/login`, `/ops/conversations/:uuid`, `/preview`) with CSP and frame-denying headers so private paths, API errors and unknown routes remain HTTP 404. Use plain CSS and lightweight React 19 components with visibility-aware polling (3 s active, 10 s idle, exponential backoff on errors) and zero external analytics or UI dependencies.

### Commit 19A · Demo credential resolution, shared customer turn adapter and remote demo STOP

Introduce `server/persistence/credentials.ts` to resolve demo credentials exclusively from server-side `TMS_DEMO_TENANT_ID` and `TMS_API_KEY` verified against the enabled `demo` tenant's `credential_fingerprint` (`timingSafeEqual`), while leaving evaluator per-conversation recovery strictly isolated with zero demo fallback and leaving demo conversation credential columns `NULL`. Gate real demo provider execution behind explicit `DEMO_TMS_ENABLED=true` (default `false`) so synthetic previews, browser auth, ops reads and manual sync configuration never send demo mutations unexpectedly.

Route `POST /api/customer/stop` and `POST /api/customer/messages` through `server/customer-turn.ts` into the shared `conversationService.turn()` via optional `beforeRowLock`, `idempotentStop` and `requireHumanOwner` hooks, preserving Commit 17/18 tenant-first lock order (`tenants` → `browser_customer_sessions` → `ndr_events, conversations`), idempotent demo STOP (HTTP 204), and human-owned inbound message behavior while keeping automated bot-owned demo turns disabled until Commit 19B completes `reattempt`, `address_update`, `prepaid` and `rto` authorization parity.

Extend existing `opt_out` action claiming, preparation, target selection, expired-lease recovery and the singleton 15-second worker (`startOptOutWorkers()` in `server/eval.ts`) to support configured-tenant demo opt-outs (including `conversation_id IS NULL`) independently of `EVAL_ENABLED`, with no schema migration (`001`–`012` already support scope-agnostic `opt_out`). Defer non-`opt_out` demo mutations strictly at both application and SQL trigger layers until Commit 19B.

Fix three reproduced Phase 03 P2 opt-out evidence gaps in `server/tms/sandbox-delivery.ts`: fail closed on non-boolean suppression aliases, make `inspectOptOutState()` timeline boolean checks symmetric (plus internal entry contradictions), and extend `hasOptOutEventConflict()` conservatively for explicit suppression removal, opt-out disable/expiry and channel enable/restart/unblock pairs while keeping positive matchers strict.

### Commit 19B · Demo shipment write-back parity, automated customer turns and PIN conflict hardening

Add forward migration `db/013.sql` (preserving `001`–`012` immutable) to extend `reattempt_authorized()`, `guard_action()`, `guard_address_wire()` and `delivery_action_authorized()` (`guard_delivery_wire()`) to enabled, bound `demo` tenants (`disabled_at IS NULL AND credential_fingerprint IS NOT NULL`) without loosening `db/003.sql` NULL demo conversation columns or evaluator encrypted credential/expiry/session rules.

Gate automated deterministic customer turns on `POST /api/customer/messages` behind explicit `DEMO_CHAT_ENABLED=true` (default `false`) to preserve the Commit 18/19A `204`/`409 human_ownership_required` HTTP contract for existing callers while enabling `200 { messages }` without Gemini inference when opted in. Keep remote demo writes separately gated behind `DEMO_TMS_ENABLED=true` (default `false`); when `DEMO_CHAT_ENABLED=true` and `DEMO_TMS_ENABLED=false`, deterministic replies and reattempt proposals remain honest with zero provider calls and zero actions.

Require `resolveConversationCredential()` independently inside `confirmProposal()` (so rotated or mismatched server credentials fail closed before creating any demo mutation action), during `claimAction()` (for all non-`opt_out` demo claims while keeping Commit 19A wrong-key `opt_out` `blocked/authorization_required` visibility), at dispatch, and in `listReattemptRecovery()` (using fair per-scope `UNION ALL` selection: `LIMIT 5` per scope when both enabled, `LIMIT 10` single-scope). Enforce `store.authorizePreDispatch` strictly before dispatch (lock wait, PIN lookup, baseline read, `authorizeDispatch()`, `authorizeImmediateReattemptRetry()`, non-`opt_out` `prepareDeliveryDispatch()`) and never on committed `opt_out` execution or post-dispatch reconciliation/receipts.

Harden `hasPinConflict()` in `server/tms/address.ts` to inspect `collectEnvelopeRows()` (depth ≤ 2), reject non-boolean `pending`/`ok`/`success`/`accepted`/`updated` flags and non-string/empty `status`/`outcome`, and recognize `not_ok`, `unavailable`, `service_unavailable`, `notserviceable`, `pin_unserviceable` and `pin_not_serviceable` while keeping root-level `pincode`/`serviceable` mandatory.

### Commit 20A · Session-bound customer transcript and synthetic access

Read customer state and a bounded message page in a single SQL snapshot. This pairs every page with the session, tenant, identification and suppression rules that authorized it. Keep ordinary closure readable while a session remains valid so the browser can recover a retained verified receipt after a failed response. Use the existing sequence indexes and guard decimal bigint validation before conversion.

Reuse the conversation UUID as a comparison header. Bound reads and writes reject a different cookie target and bound ordinary turns require an open conversation. Legacy write bodies and supported receipt replays continue to work. The frontend can consolidate write responses into the canonical transcript through GET. A write retry cannot be identified by matching the text, so exact inbound deduplication would require a separate submission-key contract and a transactional uniqueness constraint.

Reuse the seed identity markers and normal grant issuance. Verify the fixture under the issuance locks and deliver the grant through a short-lived private file on the developer's workstation. The grant CLI shares the seed's disposable database rules and requires the loopback browser profile. No schema change was needed.

### Commit 20B · Customer chat UI and bound logout hardening

Extend optional `X-Customer-Conversation` checking to `POST /api/customer/auth/logout` via one atomic `FOR UPDATE OF s` CTE on `browser_customer_sessions`, leaving unbound legacy logout unchanged and avoiding tenant locks during logout. This closes the stale-tab revocation race without altering lock ordering, migrations (`001`–`013`), or evaluator contracts.

Implement `/chat` using the existing React 19, plain CSS and Zod stack with zero added UI/icon/font/analytics dependencies. Keep session bootstrap on a single unbound `GET /api/customer/messages`, pin `conversation_id` strictly in memory, keep older-history pagination separate from incremental polling, reconcile writes canonically via `GET` rather than double-appending POST payloads, guard UTF-8 JSON bytes (`4 KiB`) alongside the `2,000`-character limit for Indic scripts, and render all messages strictly as plain text. Add a zero-dependency headless Chromium CDP verification script (`scripts/customer-browser-verify.mjs`) using Node's built-in `WebSocket` and disposable PostgreSQL 17 schemas.

### Commit 20C · Conversational scheduling wrappers, handoff assignment status and synthetic address consistency

Allow the shared deterministic parser (`server/conversation-intent.ts`) to bypass the trailing question guard only when anchored conversational prefixes or availability suffixes surround a full supported date and optional slot, and only explicit forward-looking delivery verbs disambiguate `kal` / `कल`. This preserves IST window and Sunday exclusion, explicit confirmation, STOP precedence, negative/ambiguous rejection, and zero LLM write authority.

Extend the customer history `support` enum with `waiting` (`owner='human'` and `owner_ref IS NULL`) distinct from `human` (`owner_ref IS NOT NULL`), reusing the existing backend ownership representation and updating across empty incremental polls without exposing operator IDs, usernames, tenant details, queue names or audit records.

Derive `AWBDEMO003`'s synthetic customer input, `address_update` proposal, `pinCheck.pin` and prompt from one shared synthetic address object in `scripts/ops-demo-seed.ts` without changing address parsing or business rules.

### Commit 21A · Browser reminder and silence handoff execution

Use the existing queue claim and an independent lifecycle transaction for completion. Commit the encrypted assistant message, the two existing audit events, completion and the handoff together. The handoff references the post-append version and the database completion timestamp. The one-job-per-kind constraint already fences duplicates. A handoff insertion conflict signals an unexpected state and rolls back the attempt. An expired lease can be reclaimed under the three-claim review limit.

Require evidence of the opening, and require both the completed reminder and its persisted follow-up message before escalating. A historical decision-only job does not establish delivered browser copy. Limit execution to demo scope and use the existing unassigned human takeover. Automatic scanning and ingestion integration remain separate work.

### Commit 21B · Durable catch-up scanner, bounded background worker and migration 014

Connect eligible pre-ingested demo NDRs to `openDemoConversation()` via a durable catch-up scanner inside `server/demo-automation.ts` rather than pushing directly inside `server/tms/ingestion.ts`. Keeping ingestion unchanged preserves checkpoints, advisory locks, rate-limit waiting, retries, dry-run and replay semantics, and automatically recovers NDRs committed before crashes, later pagination failures, DB outages, restarts, duplicate ingestions and concurrent scanners.

Use one PostgreSQL-only background worker (default off via `DEMO_AUTOMATION_ENABLED=false`, requiring `DEMO_CHAT_ENABLED=true`, independent of `DEMO_TMS_ENABLED=true`, no Redis or external queue). Split job claiming in `server/persistence/jobs.ts` into separate bounded indexed sub-batches (expired leases: max `2` via `jobs_expired`, due pending jobs: max `4` via `jobs_due`, opening catch-up: max `4` via rolling microsecond `(received_at, ndr_id)` keyset cursor wrapping to `NULL` on `< limit` rows) so no single backlog, exhausted lease or failing candidate starves healthy work. Pass optional `credentialFingerprint` through `claimNextJob()` and `completeJob()` so a mismatched or rotated worker never claims, exhausts or cancels another tenant's valid job.

Add additive migration `db/014.sql` (`ndr_events_open_eligible` partial index on `(tenant_id, received_at, ndr_id)` matching the five `openingReasons`) while leaving migrations `001`–`013` immutable. On 30,000 synthetic tenant NDRs (22,000 closed/unidentified/unsupported, 7,900–8,000 open with conversations), `EXPLAIN (ANALYZE, BUFFERS)` showed `ndr_events_open_eligible` eliminated the full-table scan and `top-N heapsort` (10.98–27.73 ms, 788–16,555 buffers before `014.sql`) and reduced cursor-positioned steady-state reads to `0.059 ms` and `19` buffers. Splitting `claimNextJob()` eliminated the `OR` `Seq Scan + Sort` (`0.920 ms`, `68` buffers) in favor of `jobs_due` (`0.040 ms`, `5` buffers) and `jobs_expired` (`0.066 ms`, `4` buffers).

Preserve production `900000 ms` defaults for `REMINDER_DELAY_MS` and `HANDOFF_DELAY_MS`; bound `DEMO_AUTOMATION_INTERVAL_MS` to `1000..300000` (default `15000`); require explicit local-only safety checks for `DEMO_AUTOMATION_SYNTHETIC=true` (reusing `server/persistence/demo-binding.ts`); wire idempotent `SIGINT`/`SIGTERM` shutdown into `server/index.ts` and `scripts/dev.mjs`; and add `scripts/demo-unopened-seed.ts` plus `--case=auto-001..004` in `scripts/customer-demo-grant.ts` so manual demos and `scripts/demo-restart-verify.mjs` exercise real automatic opening and restart recovery without altering the 32-case seed.

### Commit 22A · Case-level metrics · 26 December 2026

Use verified action completion for [desk metrics](ops-metrics.md). The inbox includes payment-pending conversations and synthetic closure labels, while a confirmed dispatch can outlive bot ownership. Keep recovery provisional and exclude unopened cases still inside their first 30 minutes from the outreach rate until observed or due. Revisit when settlement, physical delivery or reliable live cohort evidence becomes available.
