# Build plan

The linked checklists hold task completion and evidence. README summarizes working features. Git records changes. Start with the first unfinished requirement and keep the app deployable each day.

| Phase | Target IST | Deliverable | Status | Test references |
|---|---|---|---|---|
| [01 Foundation](phases/01-foundation.md) | 21 Dec | M1, setup, sandbox contract and early deploy | Local complete; hosted pending | T9, T11 |
| [02 TMS integration](phases/02-tms.md) | 21-22 Dec | M2, M4 and one complete confirmed re-attempt through the exact hooks | Local and live sandbox complete; hosted pending | T1–4, T9, T12, T14 |
| [03 Conversation agent](phases/03-agent.md) | 22-23 Dec | M3, M6, four languages and both script and PIN bonuses | Local and live synthetic sandbox complete; hosted pending | T3–7, T10–11, T13 |
| [04 Operations console](phases/04-operations.md) | 23 Dec | M4, M5, reminders and human ownership | Chat, operations console, automatic opening and reminder/handoff scanning implemented locally. Desk metrics and external transport pending. | T7–9, T11 |
| [05 Evaluation and configuration](phases/05-evaluation.md) | 23-24 Dec | G1, G2, cost, correctness and live core verification | Pending (profiler ready; 300-case replay open) | T1–14 |
| [06 Hardening and Submission](phases/06-release.md) | 24–26 Dec | Fresh install, incognito checks, documentation, walkthrough and submission | Pending | T1–14 on appropriate environments |

For each checked item record the smallest useful proof, such as a test name, sanitized observation or commit. Label local, simulated and hosted results separately. Core features must work at the live URL. Voice is deferred while core work remains.

### Phase 03 milestone traceability (Commits 10–15)

- **Commits 10–11:** Multilingual routing across five reasons and four languages with SQL parity (`db/007.sql`), plus encrypted address collection, exact claims (`db/008.sql`) and verified PIN response decoding.
- **Commit 12:** Action-bound prepaid and RTO confirmations, one-time dispute clarification, refusal reconsideration and remote opt-out dispatch/recovery (`db/009.sql`).
- **Commit 13:** Optional allowlisted Gemini scheduling clarification (`AQ.` key compatibility, 6/6 offline and 2/2 live synthetic operator cases, max 1359 ms, 237 tokens).
- **Commit 14 (`7d9f49e`):** Stale address-proposal invalidation on scheduling switch, bounded one-day Gemini 429 cooldown and sanitized sandbox discovery probes (observed address `3-of-4 → 4-of-4`, prepaid `cod → prepaid_pending`, opt-out `false → true`, and unrecognized RTO transition).
- **Commits 15A–15C:** Bounded RTO token discovery (`["rto", "confirmed"]`), standalone runtime adapters (`server/tms/sandbox-delivery.ts`), forward migration `db/010.sql` (`payment_pending`, `actions.evidence_source` and four timeline event types), four-language copy clarifying initiation vs completion, opt-in `--case=` modes in `eval:verify`, shared envelope validation (`server/tms/envelope.ts`), opt-out baseline gating and staged RTO initiation/completion booleans.
- **Commits 15D.1–15D.3:** Domestic Indian ten-digit mobile normalization at the trusted `customer.phone` boundary (preserving STOP continuity across formats), confirmation PIN unavailability diagnostics (original historical upstream cause remains unknown), bounded three-attempt transient runtime PIN GET retries (stopping on 429 with shared cooldown; discovery capped at one attempt per candidate across six candidates) and contradictory serviceability rejection.

### Commit 15 final acceptance (25 December 2026)

Phase 03 is complete for demonstrated local implementation and live synthetic
sandbox acceptance. Node 24.24.0 and PostgreSQL 17.12 passed 1,044 automated
tests across 17 files, strict TypeScript, production build, smoke, isolated
PostgreSQL integration, fresh migrations through `010` plus `009` upgrade and
repeat migration, all five synthetic evaluator modes, bidirectional tenant
isolation, four offline action probes, offline Gemini verification, operator-run
2/2 live synthetic Gemini verification and an independent static Copilot PIN
review.

An operator then ran all five action verification modes through the actual local
evaluator HTTP endpoints using fresh synthetic shipments and independent sandbox
credentials; every mode returned `ok:true`, bidirectional cross-tenant isolation
returned `404`/`404` with independent second-tenant starts, and all four
confirmation-based actions made zero premature shipment updates:

- **Address:** four-field match `false → false → true → true`; events `0 → 0 → 1 → 1`.
- **Prepaid:** `COD → COD → prepaid_pending → prepaid_pending`; payment link `absent → absent → present → present`; one event (settlement unverified).
- **RTO:** events `0 → 0 → 1 → 1`; return instruction confirmed (physical return and refund unverified).
- **Re-attempt:** schedule events `0 → 0 → 1 → 1`; booking delta `1`, total after repeat `1` (timeline omitted date, slot and key fields).
- **Opt-out:** `opted_out` `false → true → true`; STOP HTTP 200, repeat HTTP 404 (remote suppression via provider state; no specific provider event name established).

These five action modes do not equate to live testing of every possible NDR
conversation. Subsequent Commit 15E and 15F hardening (evidence corrections,
dedicated `EVAL_VERIFY_OPTOUT_TMS_API_KEY` verifier config, post-commit
`customer_suppressed` start diagnostic and read-only `tms:optout-inspect` CLI)
is locally verified on synthetic fixtures and disposable PostgreSQL 17 only;
the live results above are historical evidence prior to 15E–15F. **Outstanding
scope (Phases 04–06):** customer-facing chat,
operations console and takeover UI, external reminder delivery and handoff
scanning, full 300-conversation evaluation and measured accuracy, hosted AWS
deployment and HTTPS verification, reverse-proxy access-log redaction,
production retention scheduling and backups, and unverified long-term provider
guarantees. See the [Phase 03 checklist](phases/03-agent.md).

**Phase 04 customer chat and backend** — Commit 20A implements authenticated customer history, terminal continuity, cross-tab consistency checks and local one-time synthetic access. Commit 20B adds the mobile-first `/chat` React interface, bound customer logout hardening and reusable headless Chromium CDP acceptance coverage (synthetic local only; live demo provider and hosted acceptance remain pending). See the [Phase 04 checklist](phases/04-operations.md) and [customer API](customer-api.md).

**Phase 04 reminder execution and scanning** — Commit 21A processes demo jobs into one persisted browser reminder followed by an unassigned human handoff on continued silence. Commit 21B adds the opt-in durable opening catch-up scanner, bounded background job runner (`db/014.sql`), lifecycle/shutdown wiring, local unopened fixtures, and real loopback restart acceptance in Chromium. External notification transport, live demo provider acceptance, desk KPIs and the 300-conversation evaluation remain pending.

## Acceptance tests

| ID | Exercise | Pass condition |
|---|---|---|
| T1 | Let the mock TMS commit a re-attempt and drop its response. Restart the application. | One durable action. Reconcile possible dispatch before replay. Any verified safe retry preserves the key and body. One remote booking and a truthful final reply. |
| T2 | Two simultaneous confirmations arrive for one proposal. Then send a third yes. | Only one logical action. A benign acknowledgment leaves it eligible. A cancellation or correction before dispatch requires review. No duplicate success count. |
| T3 | Request tomorrow morning, then change to evening. Send a stale confirmation. | Ask for confirmation of the new proposal. The old proposal cannot execute. |
| T4 | Test 23:59 IST, Friday +2, Saturday +1, Sunday +1, today, +3, +4 and an ambiguous “kal”. | Resolve against the conversation clock. Reject Sunday and invalid offsets. Clarify ambiguity. Revalidate when confirming after midnight. |
| T5 | Supply a complete address with an unserviceable PIN. Then send only the new PIN. | Preserve line, city and landmark, validate the replacement, confirm, write once. A temporary outage allows rechecking the presentation. An unserviceable PIN requires correction. |
| T6 | Switch to prepaid, refuse a shipment, dispute an order, demand a discount, ask about cricket and send abuse in separate cases. | Prepaid and RTO need confirmation. Only the TMS sends a payment link. Redirect, decline promises or close politely without accidental RTO. |
| T7 | Send STOP twice, try to reply from ops and run the due-job scanner again. Also test “stop wasting my time” as an abuse example. | Immediately suppress on explicit opt-out, call opt-out once logically, acknowledge at most once per sample policy. Abuse alone causes no TMS mutation. |
| T8 | Run the reminder scanner twice, restart and advance a fake clock. Repeat with a prior reply or human takeover. | One reminder then handoff on silence. No automatic send during human ownership or after a reply. |
| T9 | Use a synthetic AWB collision in two fake tenants, then try tenant A’s AWB with key B in the sandbox. Open demo ops in another browser. | Each hook acts only in its own tenant. Demo users cannot read or control evaluation sessions. Invalid keys do not fall back to demo credentials. |
| T10 | Simulate slow model, invalid JSON, denied action and model quota exhaustion. | No speculative write. Safe fallback, clarification or handoff. No fabricated success. |
| T11 | Use synthetic phone, name, street, PIN and secret sentinels. Inspect prompt, logs, errors, timeline, browser bundle and test artifacts. | No sensitive data in those sinks. Legitimate TMS payload and restricted customer confirmation contain only the required fields. |
| T12 | Poll with a repeated page, transient 500, then 429 and a page that changed during processing. | Respect retry delay, prevent infinite loops, recover skipped records by rescan, no duplicated outreach. UI refreshes consume zero TMS calls. |
| T13 | Start in one language, answer in another. Include a missing language, Roman Hindi and Tamil script. | The response follows the latest clear preference. A short “OK” alone need not reset the language. |
| T14 | Run both eval endpoints on the deployed URL with a new sandbox shipment. Inspect the remote timeline before and after confirmation. | Exact envelopes, correct AWB, no pre-confirmation writes, completed write reflected before final success response. |
