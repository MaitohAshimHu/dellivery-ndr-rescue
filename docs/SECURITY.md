# Safety and release review

The preview accepts only a date and an allowed slot. The following controls must be verified as the pilot expands. Use synthetic evidence and disclose sensitive problems privately.

| Risk | Required evidence |
|---|---|
| Leaked credentials or PII | No raw phone, address, name, AWB, key or message in model inputs, logs, exception pages, analytics, traces or CI uploads. Capture a synthetic sentinel test before enabling a provider. |
| Tenant confusion | Separate demo from evaluator traffic. Check every lookup and write against a tenant. Use opaque conversation IDs, expiring protected key references, a fixed sandbox host and no forwarded credentials across redirects. |
| Untrusted input | Validate body types and size, use parameterized SQL, render chat as text and restrict model output to recognized intents. Require authorization on ops actions and protect browser sessions. |
| Wrong business action | Confirm the latest exact proposal. Apply PIN, IST, ownership, brand and suppression checks in code. Replay duplicate and delayed writes with one saved key. |
| Unwanted contact | Enforce STOP on customer, ops, reminder and delayed reply paths. Cancel queued outreach immediately. |
| Provider or DB failure | Keep remote certificate checks on. Handle deadlines and unknown writes without false success. Escalate if safe processing fails. |
| Dependency risk | Commit the lockfile. Review npm audit and dependency alerts for the versions actually installed. Retest after patches. |
| Public repository | Review the staged patch and full history, including prior secret exposure. Revoke leaked credentials promptly. Never serve the development server publicly. |

Use tests T1–T14 in [PLAN.md](PLAN.md). Keep public reports free of private data and unresolved reproduction details.

## Implemented protections (through Phase 02)

- **Tenant isolation:** tenant-scoped database bindings, keyed continuation lookups, `evaluatorTenant()` scope separation and live two-credential rejection (`404`/`404` observed 24 December 2026).
- **Server-side credential handling:** `IDENTITY_HMAC_KEY`, `DATA_ENCRYPTION_KEY`, `DATABASE_URL` and `TMS_API_KEY` remain server-only with lazy configuration validation and no client-bundle exposure.
- **Encrypted credential and payload persistence:** AES-256-GCM v1 envelopes protect credentials, messages, proposals and immutable action bodies with purpose- and record-bound AAD.
- **Protected customer identity references:** HMAC-SHA256 digests with explicit `+91` 10-digit Indian mobile normalization; missing, masked or ambiguous identifiers block proactive automation.
- **Sanitized structured diagnostics:** fixed HTTP error codes, allowlisted `timeline_events`, and `tms:shipment-inspect` / receipt / shipment diagnostics emit field types, enum classes, counts and match booleans without raw values, AWBs, keys or customer PII.
- **Fixed-origin TMS requests:** reads and writes target the fixed sandbox origin and reject redirects so credentials are never forwarded.
- **Explicit business-action confirmation:** versioned proposals require a fresh matching date and slot after an earlier presentation before creating an action.
- **Idempotent action dispatch:** immutable serialized request bytes and UUID `Idempotency-Key` are committed with a durable dispatch marker before POST; immediate same-key replay deduplication was verified on a fresh sandbox fixture on 24 December 2026.
- **STOP suppression and human ownership:** explicit STOP suppresses outreach atomically across matching shipments under the tenant lock and pauses automation; human takeover pauses automated replies.
- **Separation of synthetic and live paths:** `--synthetic` uses an in-process fixture provider and disposable `rescue_test` schema; live mutations require `--allow-write` and explicit `--trusted-origin` HTTPS approval for non-loopback targets.

Phone-number changes are not currently represented as a supported TMS operation
and remain outside automated write scope unless a provider endpoint is documented.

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
Model privacy controls and the 300-conversation evaluation remain future work.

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
retention scheduling, long-term idempotency-key retention and provider opt-out
endpoint semantics remain pending verification. On 24 December 2026,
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
limit scope. `decodePinResponse()` validates the provider PIN object with a stripping Zod
schema (no `z.any()`, `passthrough()`, coercion or unchecked assertions),
requiring an exact matching string `pincode`, an actual boolean `serviceable`,
and no explicit error or contradictory status flags (`pending: true`,
`ok`/`success`/`accepted`/`updated: false`, non-empty `error`/`errors`, or
negative/pending `status`/`outcome`). Harmless unknown metadata is discarded so
extra provider fields are never stored, forwarded or logged. Operator-run live
PIN discovery verified this shape and the default evaluator uses it with the
conversation's recovered credential and shared quota. The evaluator displays
a checked preview. With no writer, confirmation cannot create an action.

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
`ok: false` and remain discovery findings rather than runtime authorization.

A recognized appointment request supersedes an active address proposal under
the same tenant and conversation lock. Its old confirmation cannot create a
write, and the address reason still forbids a re-attempt. Gemini HTTP 429
cooldown is bounded to one day to keep an extreme header from disabling optional
inference for the process lifetime. The deterministic reply remains available
throughout the cooldown.
