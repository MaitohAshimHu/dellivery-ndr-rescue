# 03 · Multilingual conversation and safety

**Outcome** — Five NDR openings lead to the right action or a safe close.

- [x] Implement five typed opening reasons and four language templates. `offers five distinct openings in all four languages and asks about missing preferences` covers the copy and missing preference offline. All 20 authenticated opening cases passed on isolated PostgreSQL 17.
- [x] Implement deterministic language selection and conservative intent classification. `keeps neutral replies in the persisted language and honors explicit language over mixed evidence` and `interprets a Tamil scheduling request at the IST boundary` passed offline. PostgreSQL restart and localized receipt checks passed in `eval_multilingual_schedule`.
- [x] Align the application and both active SQL re-attempt reason guards. `keeps the two SQL re-attempt predicates in parity and preserves the active guards` passed offline. Migration 007 preserves version-1 actions. Unreachable and future delivery may schedule. COD shortfall may schedule on explicit request with no competing action. Address and refusal remain non-executing. Fresh install, 006 upgrade, repeat migration and `eval_sql_authorization` passed.
- [ ] Keep raw addresses local. Collect line/house, landmark, city and PIN. Check serviceability with the sandbox. A failed lookup must not be treated as an invalid PIN. Retain valid fields on corrections.
- [ ] Confirm every delivery change, including prepaid and RTO. Clarify disputed orders once. The TMS sends the payment link. Avoid refund, discount or free-delivery promises. End abuse politely and redirect off-topic questions.
- [ ] Use a masked, schema-validated model call for ambiguous intents if it improves measured results. Check the exact outbound prompt. If safe preprocessing or intent fails, clarify or hand over.
- [x] Verify local suppression and dispatch races in PostgreSQL (`eval_stop`, `reattempt_marked_correction`, `reattempt_marked_STOP`). The offline `classifies %s without authorizing a shipment action` cases cover multilingual withdrawal, mixed instructions and frustration. The evaluator preserves its silent response policy. Remote opt-out remains outstanding.

**Commit 10 local evidence** — 69 focused tests and 455 offline tests passed on
Node 24.24.0, with strict typecheck, build and loopback smoke. The
`reattempt_lost_response` scenario now exercises identified future delivery
through both evaluator hooks and fake transport. Future delivery produced one
verified booking per case and zero writes for stale confirmations.
`eval_multilingual_schedule` verified stored receipts in all four languages.
`eval_nonexecuting_intents`, `eval_cod_competing_action` (four states) and both
CLI subprocess modes passed. Synthetic isolation returned 404 in both directions
and one booking after repeat. Live and hosted checks for this expansion remain open.

**Commit 6 persistence evidence** — `tests/persistence.integration.ts` verifies corrected PIN field retention, stale and ambiguous confirmation rejection, and IST eligibility across midnight at confirmation and dispatch. Concurrent STOPs across two shipments reserve at most one acknowledgment. Transient PIN outages allow revalidation. An unserviceable PIN requires a corrected presentation. Local suppression survives provider rejection and preserves acknowledgment evidence when promoted. A second suppressed evaluator shipment uses an existing grant without starting a chat. Live PIN validation, actual delivery, address writes, prepaid, RTO and runtime AI remain open.

**Exit evidence** — T3–7, T10–11 and T13. Store synthetic regression cases for a changed date, replaced PIN, code switching and double STOP.
