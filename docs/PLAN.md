# Build plan

The linked checklists hold task completion and evidence. README summarizes working features. Git records changes. Start with the first unfinished requirement and keep the app deployable each day.

| Phase | Target IST | Deliverable | Test references |
|---|---|---|---|
| [01 Foundation](phases/01-foundation.md) | 21 Dec | M1, setup, sandbox contract and early deploy | T9, T11 |
| [02 TMS integration](phases/02-tms.md) | 21-22 Dec | M2, M4 and one complete confirmed re-attempt through the exact hooks | T1–4, T9, T12, T14 |
| [03 Conversation agent](phases/03-agent.md) | 22-23 Dec | M3, M6, four languages and both script and PIN bonuses | T3–7, T10–11, T13 |
| [04 Operations console](phases/04-operations.md) | 23 Dec | M4, M5, reminders and human ownership | T7–9, T11 |
| [05 Evaluation and configuration](phases/05-evaluation.md) | 23-24 Dec | G1, G2, cost, correctness and live core verification | T1–14 |
| [06 Hardening and Submission](phases/06-release.md) | 24–26 Dec | Fresh install, incognito checks, documentation, walkthrough and submission | T1–14 on appropriate environments |

For each checked item record the smallest useful proof, such as a test name, sanitized observation or commit. Label local, simulated and hosted results separately. Core features must work at the live URL. Voice is deferred while core work remains.

Commit 10 adds offline evidence for correction and IST scheduling (T3–4),
safe commercial, refusal and opt-out interpretation (parts of T6–7), and
four-language routing (T13). Isolated PostgreSQL 17 passed booking,
suppression and tenant-scope checks (T2, T3, T7, T9, T11, T13), including
20 openings, four receipt languages and zero writes on stale confirmation.
Hosted T14 and the remaining action and model flows are open.

Commit 11 covers local T5 with synthetic transport and PostgreSQL. The
default evaluator checks PIN serviceability and presents the validated address.
Operator-run PIN discovery confirmed an exact string PIN and boolean response
with extra metadata. Two operator-run address probes observed matching
shipment state and left the mutation receipt unconfirmed. Live address
write-back and hosted T14 remain pending. T2, T7, T9 and T11 have additional
local duplicate, STOP, scope and sentinel checks.

Commit 12 implements the local T6 prepaid and refusal flows, and extends
T7 to remote opt-out request and restart handling. Synthetic transport tests
exercise confirmed mutations and ambiguous outcomes through both evaluator
hooks. Operator-run prepaid and opt-out probes left the exact effects
unconfirmed. The RTO probe stopped on baseline HTTP 500 before writing.
Live address mutation confirmation and hosted T14 remain open.

Commit 13 adds an optional Gemini date or slot clarification for a fully
allowlisted scheduling phrase with AQ.-style API key compatibility.
Verification passed 744 automated tests (80 focused Gemini tests), 6/6
offline Gemini cases, 2/2 live synthetic Gemini cases (max latency 1359 ms,
237 total tokens) and independent AGY review (GO). Synthetic coverage
exercises T10–11 and T13, including failure fallback, exact request
inspection and four languages. Prior PostgreSQL regression cases cover state
changes while inference is pending, STOP, deterministic confirmation and
tenant isolation. Real-world customer conversation accuracy, outstanding TMS
mutation evidence and hosted checks remain open.

Commit 14 verifies T3–T7, T10–T11 and T13 locally with offline tests and
synthetic PostgreSQL integration. The address-to-appointment regression
verifies that the old address confirmation creates no action. T7 exercises
local suppression, duplicate STOP, takeover and synthetic remote dispatch.
The ops UI and reminder-scanner portion of T7 still requires Phase 04.
Following independent AGY discovery review (GO FOR SYNTHETIC SANDBOX
DISCOVERY), operator-run synthetic sandbox probes under Node 24.24.0 observed
address transition (`address_updated`, no matching request ID), prepaid link
initiation (`cod` → `prepaid_pending`, `payment_link_sent`, completion
unverified), opt-out boolean transition (`false` → `true`, unrecognized event)
and unrecognized RTO status/event change; all four returned `ok: false`.
These are operator-observed contract findings, not end-to-end evaluator
acceptance. Phase 03 remains open pending runtime address-writer and
delivery-evidence adapters, RTO response semantics and hosted T14 acceptance.
See the [Phase 03 evidence map](phases/03-agent.md#commit-14-acceptance).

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
