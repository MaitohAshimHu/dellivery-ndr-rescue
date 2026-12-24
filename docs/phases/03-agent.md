# 03 · Multilingual conversation and safety

**Outcome** — Five NDR openings lead to the right action or a safe close.

- [x] Implement five typed opening reasons and four language templates. `offers five distinct openings in all four languages and asks about missing preferences` covers the copy and missing preference offline. All 20 authenticated opening cases passed on isolated PostgreSQL 17.
- [x] Implement deterministic language selection and conservative intent classification. `keeps neutral replies in the persisted language and honors explicit language over mixed evidence` and `interprets a Tamil scheduling request at the IST boundary` passed offline. PostgreSQL restart and localized receipt checks passed in `eval_multilingual_schedule`.
- [x] Align the application and both active SQL re-attempt reason guards. `keeps the two SQL re-attempt predicates in parity and preserves the active guards` passed offline. Migration 007 preserves version-1 actions. Unreachable and future delivery may schedule. COD shortfall may schedule on explicit request with no competing action. Address and refusal cannot schedule re-attempts. Fresh install, 006 upgrade, repeat migration and `eval_sql_authorization` passed.
- [x] Collect and correct encrypted address drafts locally. Isolated PostgreSQL with synthetic transport passed `address_pin_correction`, `address_delayed_stop`, `address_edit_race`, `address_lost`, `address_quota` and `address_exact_claim`. They cover PIN replacement, revision confirmation, one write, restart, stale results and uncertain outcomes.
- [x] Verify sandbox PIN response shape and connect the default evaluator reader. Operator-run discovery verified HTTP 200, a matching string PIN, boolean true and extra metadata. `address_pin_only_evaluator` verifies correction and preview without queuing a write.
- [ ] Verify the live address mutation receipt and hosted flow. Earlier Commit 11 probes received HTTP 200 and matching GET address with `receipt_correlated: false` and `ok: false`. The Commit 14 operator-run synthetic probe (Node 24.24.0) verified PIN serviceability, a 3-of-4 baseline lacking `landmark`, HTTP 200 mutation, matching four-field receipt and GET, `ndr` lifecycle status, one new `address_updated` event, `observed_address_transition: true` and no matching request identifier (`ok: false`). Contract findings are not end-to-end evaluator acceptance; runtime address-writer wiring and hosted verification remain pending.
- [x] Implement local T6 with prepaid and return confirmations, one-time dispute clarification, refusal reconsideration and safe commercial and abuse responses. The TMS handles payment links.
- [ ] Establish exact provider completion evidence for prepaid, RTO and opt-out. Earlier Commit 12 probes observed timeline growth without exact transitions and stopped before RTO on baseline HTTP 500. Commit 14 operator-run synthetic probes (Node 24.24.0) observed prepaid `cod` → `prepaid_pending` with one `payment_link_sent` event and payment-link fields (completion unverified), RTO HTTP 200 baseline/mutation/read-back changing `ndr` to an unrecognized status with one unrecognized event (semantics unverified), and opt-out `opted_out` `false` → `true` with one unrecognized event (`ok: false` for all). Runtime delivery-evidence adapters remain pending; the evaluator retains unfamiliar outcomes for review.
- [x] Add opt-in Gemini date or slot clarification using allowlisted scheduling categories. Offline regressions inspect the exact outbound request and cover contextual validation, provider failures and privacy sentinels.
- [x] Verify the operator's Gemini project with the synthetic live command (2/2 live synthetic cases, AQ.-style key compatibility, max 1359 ms, 237 total tokens).
- [ ] Measure real-world customer conversation accuracy before enabling broader use.
- [x] Verify local suppression and dispatch races in PostgreSQL (`eval_stop`, `reattempt_marked_correction`, `reattempt_marked_STOP`). The offline `classifies %s without authorizing a shipment action` cases cover multilingual withdrawal, mixed instructions and frustration. The evaluator preserves its silent response policy.
- [x] Submit remote STOP with a bounded post-commit attempt and an evaluator opt-out-only dispatch scan. Recover expired marked prepaid, RTO and opt-outs into review without network traffic.
- [x] Verify that switching away from an address presentation retires the old confirmation. `address_switch_to_scheduling` covers both an appointment request and a confirmation naming an appointment. Neither can authorize work under an address NDR.

## Commit 14 acceptance

| Acceptance | Offline and synthetic integration evidence | Open boundary |
|---|---|---|
| T3–T4 | `eval_correction`, `delivery_cross_action` and the table-driven window tests cover stale confirmations, switching between prepaid and scheduling, invalid dates and IST revalidation. The evaluator needs the exact date and slot on a corrected proposal. | Hosted evaluator verification. |
| T5 | `address_pin_correction`, `address_switch_to_scheduling` and the address race stages cover field retention, stale approvals, takeover, one confirmed synthetic write and uncertainty fencing. `address_pin_only_evaluator` verifies the default checked preview and no address action. | Live synchronous positive or keyed receipt for the exact AWB and address, or an authoritative keyed update on read-back. Earlier address probes only establish the observed matching address and PIN serviceability. |
| T6 | `delivery_prepaid_multilingual`, `delivery_refusal_dispute_rto` and `eval_nonexecuting_intents` cover action-specific consent, refusal reconsideration, one dispute clarification, and seller or delivery guidance for commercial and off-topic requests. Abuse closes without a shipment change. | A verified COD-to-prepaid completion signal attributable to the request, and a successful RTO baseline plus an attributable return receipt or state transition. |
| T7 | `eval_stop`, `delivery_stop_linked_takeover_restart`, `delivery_stop_pending_change_and_marked_recovery` and marked re-attempt races verify immediate local suppression, duplicate fencing, STOP priority and synthetic dispatch/recovery. | An authoritative remote opt-out effect tied to the shipment and request. Ops and reminder end-to-end acceptance is Phase 04. |
| T10–T11 | Gemini tests cover bounded inference, contextual topic validation, extreme-cooldown recovery and fallback. The PostgreSQL suite covers correction, takeover, STOP and midnight while inference is pending. Probe sentinel tests exercise status, key, event and address redaction. The standalone synthetic evaluator verifier checks unchanged envelopes and bidirectional isolation. | Hosted proxy logs, hosted tenant isolation and representative customer data accuracy. |
| T13 | The opening matrix covers five reasons and four languages. `eval_multilingual_schedule`, missing-preference cases, language switching and localized receipt tests cover English, Hinglish, Devanagari Hindi and Tamil script. | Live verification of the expanded routes across languages. |

On Node 24.24.0, 364 focused tests, 750 offline tests in 14 files, strict
typecheck, production build, loopback smoke and isolated PostgreSQL 17.12
passed. The database suite verified fresh, 008-to-009 and repeat migrations.
The standalone synthetic evaluator verifier returned 404 in both isolation
directions, a successful second-tenant start and one booking after repeat.
All four offline TMS probes and 6/6 offline Gemini cases passed. No new
live provider evidence was collected. The operator's Phase 02 re-attempt and
Phase 03 Gemini results remain separate from local evidence.

A follow-up Commit 14 sandbox contract discovery pass added separate 3-of-4 /
4-of-4 baseline address validation (`describeBaselineAddress()`), a bounded
finite-vocabulary `contract_discovery` projection (`diagnostic_only: true`)
covering status vs outcome, payment mode before/receipt/after, new timeline
events and discriminator types, opt-out/suppression booleans, return/payment/
address categories and matching request identifier flags, and bounded
transient GET retries (`maxAttempts: 3, deferRateLimit: true, stopOn429: true`)
in `scripts/phase3-probe.ts` while keeping fixture/mutation POSTs
single-attempt and runtime completion unchanged. That initial discovery pass
ran 781 offline tests across 15 files, strict typecheck, production build, all
four offline mutation probes and `git diff --check`. A subsequent
discovery-attribution hardening pass diffed `payment_statuses`,
`return_statuses`, `payment_mode: 'payment_link_pending'`, typed non-empty
`payment_link_fields` (`payment_link` non-empty string or `true`; URL fields
non-empty string only) and `payment_link_sent === true` against baseline,
separated receipt-only `payment_mode`/status conversion claims from
after/new-event-corroborated `conversion_observed`, preserved unknown diff
counts and empty `baseline_recognized_events` when the baseline timeline is
unavailable, switched recognized-event category attribution to two-pass
canonical event-signature multiset diffing so metadata-only edits do not flip
`*_observed` flags, excluded baseline envelope and timeline identifiers from
opaque receipt-ID matching while separating exact `requestKey`, same-field
opaque ID and cross-field opaque ID matches, aligned `projectProbeEvidence()`
with all recognized timeline containers and discriminator fields while blocking
`rto_initiated` across all four probe kinds, checked nested
`data`/`result`/`shipment` AWB mismatches in the address probe before
discovery comparison, reported mixed `payment_mode` primitive types as
`'mixed'` and removed the unused `'payment_failure'` event category.
That pass verified 800 offline tests across 15 files on Node 26.12.0
(including 28 tests in `tests/phase3-evidence.test.ts`), strict typecheck,
production build, all four offline mutation probes with a minimal environment
and `git diff --check f3086c4`. No live provider requests were run.

### Independent review and final verification (Node 24.24.0)

Distinct from the earlier Node 26.12.0 attribution-hardening pass above,
independent AGY (Helium XHigh) discovery review returned **GO FOR SYNTHETIC
SANDBOX DISCOVERY**. Independent Node 24.24.0 verification confirmed **800
tests passed across 15 files** and all four offline probes passed. Subsequent
final Node 24.24.0 gates passed with no implementation or test changes:

- `npm run smoke`: passed on loopback port `39987`.
- `npm run test:db`: passed on isolated PostgreSQL 17.12 (`rescue_test`,
  migrations `001`–`009`).
- `npm run --silent eval:verify -- --synthetic --allow-write --check-isolation`:
  passed (`ok: true`, `isolation_a: 404`, `isolation_b: 404`,
  `isolation_start: 200`, `booking_delta: 1`, `bookings_after_repeat: 1`).
- `git diff --check`: clean.

### Operator-run synthetic sandbox probe findings (Node 24.24.0)

These are sanitized operator-observed sandbox contract findings. They are
**not** end-to-end evaluator acceptance. All four probes returned `ok: false`
because current runtime completion adapters remain incomplete or unverified.

- **Address:** PIN serviceability verified. Existing baseline contained
  `line1`, `city` and `pincode` (lacking `landmark`) and differed from the
  requested address. Mutation returned HTTP 200 with matching shipment
  identity. Receipt and independent GET matched all four requested address
  fields. Shipment lifecycle status remained `ndr`. Exactly one new
  `address_updated` timeline event appeared. `observed_address_transition: true`.
  No matching request identifier was observed.
- **Prepaid:** Matching synthetic fixture and COD baseline. Mutation and
  read-back returned HTTP 200. `payment_mode` changed from `cod` to
  `prepaid_pending`. Exactly one new `payment_link_sent` event appeared.
  Payment-link field was present in receipt and read-back. Payment initiation
  observed; payment completion unverified.
- **RTO:** Matching synthetic fixture. Baseline, mutation and read-back
  returned HTTP 200. Shipment status changed from `ndr` to an unrecognized
  status. One new unrecognized event appeared. Exact return semantics remain
  unverified.
- **Opt-out:** Matching synthetic fixture. Baseline `opted_out` was boolean
  `false`. Receipt and independent read-back `opted_out` were boolean `true`.
  Mutation and read-back returned HTTP 200. Remote suppression state observed.
  One new unrecognized timeline event appeared.

Phase 03 remains **OPEN**. Runtime address-writer and delivery-evidence
adapters, RTO response semantics, real-world interpretation quality and hosted
acceptance remain pending. The current operator probes measure an eligible
baseline, the intended state and candidate action events with separate
exact-key counts; those outputs remain discovery evidence until completion
adapters are wired and verified end-to-end.

**Commit 13 verification evidence (25 Dec 2026)** — 744 automated tests
passed across 14 files, including 80 focused Gemini tests, strict typecheck,
production build and `git diff --check`. The offline Gemini probe passed 6/6
evaluation cases across four languages, skipped eight ineligible messages and
fell back on a conflicting suggestion and an abstention. The live synthetic
Gemini probe passed 2/2 cases (maximum live request latency 1359 ms, total
live token usage 237), confirming AQ.-style API key compatibility.
Independent AGY review: GO. Prior Commit 13 local checks on Node 24.24.0
also passed loopback smoke, isolated PostgreSQL 17.12 (narrowing four
simulated Gemini cases to slot questions, preserving both date questions,
creating zero actions from suggestions, and verifying fresh deterministic
confirmation, concurrent correction, takeover, STOP, IST midnight and tenant
isolation) and the synthetic evaluator verifier (two 404s and one booking
after repeat). Real-world customer conversation accuracy, live address
mutation confirmation, authoritative prepaid/RTO/remote opt-out evidence,
and hosted acceptance remain open.

**Commit 12 acceptance evidence (25 Dec 2026)** — Node 24.24.0 passed 310
focused tests and 664 offline tests across 13 files, strict typecheck, build
and loopback smoke. Isolated PostgreSQL 17.12 verified fresh installation
through 009, upgrade from 008, repeat migration and preservation of legacy
prepaid, RTO, opt-out and address rows. The runner covered fresh refusal
reconsideration, one-time dispute clarification, proposal expiry before
dispatch and in-flight settlement, invalid baselines, SQL guards, corrupted
grant fallback, revoked and expired sessions, and background recovery of
expired marked writes. Synthetic evaluator isolation returned two cross-tenant
404s and one booking after repeat. All four offline probes passed.

**Commit 11 local evidence** — 250 focused (148 address, 70 conversation, 32
re-attempt) and 604 offline tests across 12 files passed, along with strict
typecheck, build, loopback smoke and the offline address probe. Isolated
PostgreSQL 17 on Node 24.24.0 passed fresh, upgrade and repeat migration
through 008, preserving an existing scheduling action and rejecting a legacy
address presentation. The stages `address_normalization`,
`address_direct_confirmation`, `address_stale_version`,
`address_closed_status`, `address_marker_deadline`, `address_quota`,
`address_reject` and `address_beforeRead` passed with synthetic transport. They
cover preserved presentations, concurrent confirmation, stale turns, stored
receipts, marker cutoffs, bounded deferrals, cleared authorization and a failed
evidence read. Synthetic scheduling isolation passed with one booking after
repeat. Offline address regressions cover the observed flat shape, exact AWB
and 4-field address matching, missing/extra fields, explicit failure, pending,
unknown/empty/invalid status, contradictions, matching/mismatching read-back,
read-back-alone rejection, unkeyed HTTP 202 rejection, duplicate confirmation,
no extra POST after uncertainty and privacy sentinels. `address_observed` verifies review and fenced duplicate confirmation after matching shipment read-back. Live address `status`
classification and hosted AWS acceptance remain pending.

**Commit 10 local evidence** — 69 focused tests and 455 offline tests passed on
Node 24.24.0, with strict typecheck, build and loopback smoke. The
`reattempt_lost_response` scenario now exercises identified future delivery
through both evaluator hooks and fake transport. Future delivery produced one
verified booking per case and zero writes for stale confirmations.
`eval_multilingual_schedule` verified stored receipts in all four languages.
`eval_nonexecuting_intents`, `eval_cod_competing_action` (four states) and both
CLI subprocess modes passed. Synthetic isolation returned 404 in both directions
and one booking after repeat. Live and hosted checks for this expansion remain open.

**Commit 6 persistence evidence** — `tests/persistence.integration.ts` verifies corrected PIN field retention, stale and ambiguous confirmation rejection, and IST eligibility across midnight at confirmation and dispatch. Concurrent STOPs across two shipments reserve at most one acknowledgment. Transient PIN outages allow revalidation. An unserviceable PIN requires a corrected presentation. Local suppression survives provider rejection and preserves acknowledgment evidence when promoted. A second suppressed evaluator shipment uses an existing grant without starting a chat.

**Exit evidence** — T3–7, T10–11 and T13. Store synthetic regression cases for a changed date, replaced PIN, code switching and double STOP.
