# 03 · Multilingual conversation and safety

**Outcome** — Five NDR openings lead to the right action or a safe close.

- [x] Implement five typed opening reasons and four language templates. `offers five distinct openings in all four languages and asks about missing preferences` covers the copy and missing preference offline. All 20 authenticated opening cases passed on isolated PostgreSQL 17.
- [x] Implement deterministic language selection and conservative intent classification. `keeps neutral replies in the persisted language and honors explicit language over mixed evidence` and `interprets a Tamil scheduling request at the IST boundary` passed offline. PostgreSQL restart and localized receipt checks passed in `eval_multilingual_schedule`.
- [x] Align the application and both active SQL re-attempt reason guards. `keeps the two SQL re-attempt predicates in parity and preserves the active guards` passed offline. Migration 007 preserves version-1 actions. Unreachable and future delivery may schedule. COD shortfall may schedule on explicit request with no competing action. Address and refusal cannot schedule re-attempts. Fresh install, 006 upgrade, repeat migration and `eval_sql_authorization` passed.
- [x] Collect and correct encrypted address drafts locally. Local synthetic transport, PIN replacement, revision confirmation, fresh PIN recheck, one write, stale-result fencing and uncertain outcomes passed. Node 24.24.0 PostgreSQL integration and live synthetic evaluator verification passed for the demonstrated address scope.
- [x] Verify sandbox PIN response shape and connect the default evaluator reader. Runtime checks allow up to three transient 5xx/transport/timeout GET attempts under shared quota and the turn deadline, stop on 429, and reject status/outcome contradictions. Live address acceptance passed 25 Dec 2026; hosted verification remains open.
- [x] Implement local prepaid and RTO confirmations, disputes, reconsideration and safe commercial/abuse responses. Live synthetic prepaid evidence established initiation only; live RTO evidence established instruction confirmation only.
- [x] Establish live synthetic opt-out state evidence and local/worker suppression. Live opt-out verification established `false → true` and remote suppression, without naming a provider-specific event.
- [x] Add opt-in Gemini date or slot clarification using allowlisted scheduling categories. Offline 6/6 and live synthetic 2/2 checks passed; real-world accuracy remains open.
- [x] Verify local suppression and dispatch races in PostgreSQL. STOP, takeover, stale confirmation and duplicate fencing passed locally.
- [x] Submit remote STOP with bounded remote dispatch and recover marked prepaid/RTO/opt-out work safely.
- [x] Verify that switching away from an address presentation retires the old confirmation.

### Commit 15 · Final acceptance

**Phase 03 is complete for local implementation and live synthetic sandbox
acceptance.** On 25 December 2026, Node 24.24.0 and PostgreSQL 17.12 passed
1,044 automated tests across 17 files, strict TypeScript, production build,
smoke, isolated PostgreSQL integration, fresh migrations through `010` plus
`009` upgrade and repeat migration, all five synthetic evaluator modes with
bidirectional isolation, four offline action probes, offline Gemini verification,
operator-run 2/2 live synthetic Gemini verification and an independent static
Copilot PIN review.

An operator ran all five action verification modes through the actual local
evaluator HTTP endpoints with fresh synthetic shipments and independent sandbox
credentials. Every mode returned `ok:true`; bidirectional cross-tenant
isolation returned `404`/`404` with independent second-tenant starts. All four
confirmation-based actions verified zero premature shipment updates:

- **Address:** four-field match `false → false → true → true`; matching events
  `0 → 0 → 1 → 1`; proposal, confirmation and repeated confirmation passed.
- **Prepaid:** `COD → COD → prepaid_pending → prepaid_pending`; payment link
  `absent → absent → present → present`; one matching event. Initiation is
  verified; payment settlement is unverified.
- **RTO:** matching events `0 → 0 → 1 → 1`; return instruction confirmed.
  Physical return and refund are unverified.
- **Re-attempt:** schedule events `0 → 0 → 1 → 1`; booking delta `1`, total
  after repeat `1`. The observed provider timeline omitted independent date,
  slot and key fields.
- **Opt-out:** `opted_out` `false → true → true`; STOP returned HTTP 200 and
  the repeated request returned HTTP 404. Remote suppression was verified via
  provider state; no specific provider event name was established.

These five action verification modes do not constitute independent live testing
of every possible NDR conversation.

**Commit 15E follow-up (local synthetic verification only; live check pending):**
Seven review findings were subsequently reproduced failing-first and corrected
in `server/tms/envelope.ts`, `server/tms/sandbox-delivery.ts`,
`server/tms/address.ts`, `server/address-turn.ts` and
`scripts/eval-verify-actions.ts`: opt-out negative-event casing/separator
normalization, cross-envelope payment-link conflict detection, coherent
`already_applied` baseline status handling (blocking duplicate POSTs without
claiming current-action success), universal rejection of HTTP `202` keyed
address receipts (updating the Commit 11 test expectation) and incompatible
POST statuses on keyed read-back, redirected HTTP `429` deferral
classification, extended contradictory PIN status tokens, and acronym splitting
in the independent RTO verifier. The live sandbox results recorded above are
historical evidence prior to Commit 15E.

**Commit 15F follow-up (local synthetic verification only; live check pending):**
Three remaining evidence findings were reproduced failing-first and corrected:
bounded conflict-only normalization (`splitConflictTokenParts()`) and semantic
opt-out conflict detection (blocking `opt_out_failed!`, `RTO_NOT_CONFIRMED`,
`rtoInitiated`, `reSubscribed` and related reversals/lifecycle conflicts
without widening positive matchers), strict actual-boolean enforcement for
present `payment_link_sent` across envelopes, settlement and baselines, and
`un_serviceable` PIN contradiction detection against `serviceable: true` in
both `status` and `outcome`. Verification tooling now requires a distinct
server-side `EVAL_VERIFY_OPTOUT_TMS_API_KEY` for live `--case=opt-out` (while
keeping `EVAL_VERIFY_SECOND_TMS_API_KEY` for isolation and synthetic mode
credential-free). Evaluator start now emits the post-commit allowlisted
diagnostic `{"evaluator":"start","result":"customer_suppressed"}` on verified
suppression while preserving HTTP 404 `{"error":"missing"}`. Added read-only
operator CLI `npm run --silent tms:optout-inspect` (local default; explicit
`--sandbox-get` for bounded fixed-origin GETs, never settling or asserting
causation from `opted_out: true` alone). Added permanent PostgreSQL 17
regressions for the STOP suppression matrix (A–F), suppressed-start
diagnostics including rollback safety, dedicated verifier credentials and
read-only inspector isolation. The 25 December 2026 live results above predate
Commits 15E–15F.

## Remaining cross-phase dependencies

- Customer-facing chat wired to the shared conversation service.
- Operations console and human takeover UI.
- External reminder delivery and handoff scanning.
- Full 300-conversation evaluation and measured accuracy.
- Hosted AWS deployment and HTTPS verification (T14).
- Reverse-proxy access-log redaction (T11).
- Production retention scheduling (`purgeExpired()`) and backups.
- Unverified long-term provider guarantees (payment settlement, physical return
  and refund, named opt-out event, independent scheduling read-back and
  idempotency-key retention).

## Historical discovery context (Commits 10–15D.3)

- **PIN response shape (Commit 11):** Operator-run read-only PIN discovery
  returned matching string `pincode`, boolean `serviceable` and one harmless
  extra field, prompting stripping Zod decoding in `server/tms/address.ts`.
- **Gemini live synthetic check (Commit 13):** Operator-run probe passed 2/2
  invented scheduling cases (`AQ.`-style key compatibility, max 1359 ms, 237
  total tokens) alongside 6/6 offline cases.
- **Sandbox contract discovery (Commit 14 & 15A):** Operator-run synthetic
  probes established 3-of-4 address baselines with `address_updated`, prepaid
  `cod → prepaid_pending` with `payment_link_sent`, opt-out `false → true`, and
  RTO normalized `["rto", "confirmed"]` (`scripts/phase3-rto-evidence.ts`).
  Those discovery findings were promoted into standalone runtime adapters
  (`server/tms/sandbox-delivery.ts`, `server/tms/envelope.ts`) and migration
  `db/010.sql` in Commits 15B–15C.
- **Domestic phone format (Commit 15D.1):** Two earlier address attempts stayed
  unidentified because the trusted `customer.phone` field sent ten domestic
  digits (`india_10_digits`). Shared TMS extraction now qualifies exact ASCII
  `[6-9][0-9]{9}` with `+91`, keeping STOP continuous across formats.
- **Confirmation PIN incident & retries (Commits 15D.2–15D.3):** An earlier live
  address confirmation recorded `pin_unavailable` on revision 2 with zero
  actions; the original upstream failure cause remains unknown. Runtime PIN
  checks now emit bounded failure warnings, allow up to three transient GET
  attempts (stopping immediately on HTTP 429 with shared cooldown; discovery
  remains one attempt per candidate across six candidates) and reject
  contradictory `status`/`outcome` serviceability fields. Regressions in
  `tests/address.test.ts`, `tests/conversation.integration.ts` and
  `tests/sandbox-writeback.integration.ts` cover retry recovery, exhaustion,
  contradictions and STOP/takeover/correction during backoff. See
  [README live sandbox instructions](../../README.md#live-sandbox).

## Phase 03 acceptance matrix

| Acceptance | Verified evidence | Remaining boundary |
|---|---|---|
| T3–T4 | `eval_correction`, `delivery_cross_action`, address-to-appointment switch and IST window tests cover stale confirmations, invalid dates and IST revalidation. | Hosted evaluator verification. |
| T5 | `address_pin_correction`, `address_confirmation_pin_retry`, `address_confirmation_pin_conflict`, `address_confirmation_pin_unavailable`, `address_confirmation_pin_retry_races` and live synthetic address verification (`false → false → true → true`, events `0 → 0 → 1 → 1`). | Original historical live `pin_unavailable` cause unknown; hosted verification open. |
| T6 | `delivery_prepaid_multilingual`, `delivery_refusal_dispute_rto`, `eval_nonexecuting_intents` and live synthetic prepaid/RTO verification. | Payment settlement, physical return/refund and broader live conversations. |
| T7 | `eval_stop`, `delivery_stop_linked_takeover_restart`, `delivery_stop_pending_change_and_marked_recovery` and live synthetic opt-out (`false → true → true`, STOP 200, repeat 404). | Named provider opt-out event; ops UI and reminder scanner (Phase 04). |
| T10–T11 | Gemini allowlist/cooldown/fallback tests (6/6 offline, 2/2 live synthetic), sentinel checks and bidirectional `404`/`404` isolation. | Hosted proxy access-log redaction, hosted isolation and 300-conversation evaluation. |
| T13 | 20 authenticated openings across five reasons and four languages (`en`, `hinglish`, `hi`, `ta`), missing-preference prompts, switching and localized receipts. | Independent live verification across all language/reason variants. |

**Exit evidence** — T3–7, T10–11 and T13. Store synthetic regression cases for a changed date, replaced PIN, code switching and double STOP.
