# 03 · Multilingual conversation and safety

**Outcome** — Five NDR openings lead to the right action or a safe close.

- [x] Implement five typed opening reasons and four language templates. `offers five distinct openings in all four languages and asks about missing preferences` covers the copy and missing preference offline. All 20 authenticated opening cases passed on isolated PostgreSQL 17.
- [x] Implement deterministic language selection and conservative intent classification. `keeps neutral replies in the persisted language and honors explicit language over mixed evidence` and `interprets a Tamil scheduling request at the IST boundary` passed offline. PostgreSQL restart and localized receipt checks passed in `eval_multilingual_schedule`.
- [x] Align the application and both active SQL re-attempt reason guards. `keeps the two SQL re-attempt predicates in parity and preserves the active guards` passed offline. Migration 007 preserves version-1 actions. Unreachable and future delivery may schedule. COD shortfall may schedule on explicit request with no competing action. Address and refusal cannot schedule re-attempts. Fresh install, 006 upgrade, repeat migration and `eval_sql_authorization` passed.
- [x] Collect and correct encrypted address drafts locally. Isolated PostgreSQL with synthetic transport passed `address_pin_correction`, `address_delayed_stop`, `address_edit_race`, `address_lost`, `address_quota` and `address_exact_claim`. They cover PIN replacement, revision confirmation, one write, restart, stale results and uncertain outcomes.
- [x] Verify sandbox PIN response shape and connect the default evaluator reader. Operator-run discovery verified HTTP 200, a matching string PIN, boolean true and extra metadata. `address_pin_only_evaluator` verifies correction and preview without queuing a write.
- [ ] Verify the live address mutation receipt and hosted flow. Two operator-run synthetic probes received HTTP 200 for the POST and GET and observed the expected shipment address in the GET. Both reported `shipment_matches: true`, `receipt_correlated: false` and `ok: false`. The second classified the POST status as unrecognized and found no keyed update on the shipment. Live write-back awaits provider completion evidence.
- [x] Implement local T6 with prepaid and return confirmations, one-time dispute clarification, refusal reconsideration and safe commercial and abuse responses. The TMS handles payment links.
- [ ] Establish exact provider completion evidence for prepaid, RTO and opt-out. Operator-run prepaid and opt-out probes reported matching AWBs, HTTP 200 and timeline growth from one to two. Neither showed the intended state transition. RTO stopped before the POST on baseline HTTP 500. The evaluator retains unfamiliar outcomes for review.
- [x] Add opt-in Gemini date or slot clarification using allowlisted scheduling categories. Offline regressions inspect the exact outbound request and cover contextual validation, provider failures and privacy sentinels.
- [x] Verify the operator's Gemini project with the synthetic live command (2/2 live synthetic cases, AQ.-style key compatibility, max 1359 ms, 237 total tokens).
- [ ] Measure real-world customer conversation accuracy before enabling broader use.
- [x] Verify local suppression and dispatch races in PostgreSQL (`eval_stop`, `reattempt_marked_correction`, `reattempt_marked_STOP`). The offline `classifies %s without authorizing a shipment action` cases cover multilingual withdrawal, mixed instructions and frustration. The evaluator preserves its silent response policy.
- [x] Submit remote STOP with a bounded post-commit attempt and an evaluator opt-out-only dispatch scan. Recover expired marked prepaid, RTO and opt-outs into review without network traffic.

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
