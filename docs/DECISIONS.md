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
and other guards are preserved. Offline tests assert exact predicate parity and
exercise localized phrases.
The COD competing-action check runs in application code under the tenant lock.
It prevents confirmation while a non-opt-out action on the same NDR is pending,
processing, uncertain or blocked. The isolated PostgreSQL 17 test
`eval_cod_competing_action` verified all four denials and retained the presentation.

### Commit 11 · Exact address claims and receipts

Use a tagged version-0 envelope and separate receipt reference in migration
008. An unfiltered queue claim could lease another shipment. Version 1 carries
scheduling-specific replay and receipt rules. The extra discriminator and
trigger keep legacy actions separate and permit one address marker. A
confirmed action freezes the target and body. A read-only check can settle
a lost reply only with exact action evidence. This trades automatic retries
for operator review when evidence is missing.

Split draft and confirmation processing around the PIN GET. Extra transactions
let STOP and corrections proceed during lookup. The isolated PostgreSQL tests
`address_pin_correction`, `address_delayed_stop`, `address_edit_race` and
`address_exact_claim` passed.

Operator-run live read-only PIN discovery on 24 December 2026 confirmed that
responses returned HTTP 200 with a matching string `pincode`, boolean
`serviceable` and one additional field (`extra_field_count: 1`), including
serviceable candidate `600010` (Chennai). Rejecting all unknown provider
fields prevented PIN validation, so runtime and probe now share
`decodePinResponse()` in `server/tms/address.ts`, using `z.object()` to strip
harmless unknown metadata while still requiring exact string/boolean types and
failing closed on missing, mismatched, wrapped or contradictory/error responses.

Two operator-run synthetic address probes observed the expected AWB and
address in independent shipment GETs after HTTP 200 POST responses. Both reported
`shipment_matches: true`, `receipt_correlated: false` and `ok: false`.
The second identified an unrecognized POST status and no keyed update in the
shipment response. A matching after-state can predate the write. Until the
provider documents a completion signal or supplies mutation-specific evidence,
the evaluator injects only the verified PIN reader. Its checked preview
offers no write and confirmation creates no action without a writer.

Runtime and probe share receipt and snapshot validation. Synthetic write-back
accepts a keyed confirmation or an explicit supported completion signal and
independent matching read-back. HTTP 200 `accepted` remains pending. Unknown
receipts and an observed matching state remain unconfirmed without replay.
A future authenticated before-and-after comparison can help establish a
state change. It cannot attribute that change when another writer can act.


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


#### Commit 12 acceptance corrections

Proposal expiry controls consumption. A separate 15-minute dispatch window
starts at consumption. A marked request can settle under its original lease
after proposal expiry. Required baseline failures defer before marking.
Marked authentication and routing failures remain uncertain. The opt-out
worker skips corrupt grants, gives each target its own deadline, and runs a
separate recovery pass for expired marked actions.

Only the operator ran the live probes. The prepaid and opt-out fixtures
showed matching identity and one additional timeline row with no observed
target state transition. The RTO probe stopped on a baseline HTTP 500 before
dispatch. Keep the three receipt contracts unverified. Report the fixed
payment-mode category, redirect flag and quota data in diagnostics, and skip
read-back during upstream cooldown.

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
existing turn budget. Replicas and restarts have independent limits. Live
synthetic verification passed 2/2 cases (AQ.-style API key compatibility, max
1359 ms, 237 total tokens); revisit coverage and provider coordination when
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

Operator-run synthetic sandbox probes under Node 24.24.0 (following
independent AGY discovery review: GO FOR SYNTHETIC SANDBOX DISCOVERY) observed:
address HTTP 200 with a 3-of-4 baseline (lacking `landmark`), matching
four-field receipt and GET, `ndr` status, one new `address_updated` event,
`observed_address_transition: true` and no matching request identifier;
prepaid `cod` → `prepaid_pending` with one `payment_link_sent` event and
payment-link fields (initiation observed, completion unverified); RTO HTTP 200
baseline/mutation/read-back with status `ndr` → unrecognized and one
unrecognized event (semantics unverified); opt-out `opted_out` `false` → `true`
with one unrecognized event. All four probes returned `ok: false`. Keep the
runtime address writer and delivery-evidence adapters gated and Phase 03 open
until completion semantics (especially RTO) are finalized and evaluator
write-back adapters are explicitly wired and verified.
