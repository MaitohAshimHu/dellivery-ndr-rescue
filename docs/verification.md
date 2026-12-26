# Verification and acceptance

This document consolidates the local acceptance baseline, historical sandbox evidence, the T1–T14 acceptance matrix, and pending evaluation and release checks. Setup and command usage live in the [README](../README.md#verify-the-evaluator).

## Local acceptance baseline

**GO · 26 December 2026** — Core development through Phase 04 passed independent local acceptance with no remaining P0, P1 or P2 findings. Migrations `001`–`014` remained unchanged.

| Check | Result |
| --- | --- |
| Environment | Node.js 24.24.0 and disposable PostgreSQL 17 |
| `npm run check` | 1,210 unit tests across 25 files, strict TypeScript and production build passed |
| `npm run smoke` and `npm run test:db` | Production smoke and full PostgreSQL integration passed |
| Browser and restart suites | [Customer](../scripts/customer-browser-verify.mjs), [operations](../scripts/ops-browser-verify.mjs) and [restart](../scripts/demo-restart-verify.mjs) verification plus 19 independent Chromium assertions passed |

Scope covered by local acceptance:

- **Customer chat:** Single-use grants, session-bound history and replies, sign-out and STOP enforcement. See [customer API](customer-api.md).
- **Operations console:** AWB search, queue filters, shipment timeline review and lock-safe takeover that pauses automation.
- **Automation and recovery:** Single opening per eligible NDR, silence reminder followed by unassigned handoff, cancellation on reply/STOP/takeover, and restart verification across eight scenarios.
- **Overview metrics:** [All-time demo aggregates](ops-metrics.md) with explicit denominators, sample sizes, stale-snapshot handling and session-change clearing.
- **Responsive layout:** Browser checks covered 320–1920 px viewports. English, Hindi and Tamil transcripts remained accessible at 320 and 390 px with the handoff banner visible. Physical mobile keyboards and hosted behavior still need testing.

## Synthetic reviewer acceptance

**26 December 2026 · local only.** Node 24.24.0 passed 1,215 tests across 26 files, strict TypeScript, production build and smoke. Disposable PostgreSQL 17.12 integration passed, including [reviewer checks](../tests/hosted-reviewer.integration.ts), local demo and evaluator regressions. Both existing Chromium suites and all eight restart checks passed. Those browser suites exercise the existing local interfaces.

The reviewer tests cover concurrent initialization and rollback, binding conflicts, exclusive grant creation, failed-write cleanup, expiry, concurrent redemption, private history, language changes, human takeover, STOP and retirement. With other tenants' remote capabilities configured, the synthetic reviewer produced zero provider calls and zero action rows. Imported control metrics and evaluator records were unchanged. A separate loopback TLS rehearsal ran all four CLI operations and the operator provisioning primitive with restricted column permissions and refused an untrusted certificate. Hosted permissions, SSH transfer, proxy settings and HTTPS behavior remain unverified.

For hosted acceptance, follow the [administrator runbook](customer-api.md#hosted-synthetic-reviewer-access) with authorized synthetic participants only.

1. Record imported desk counts in its own browser profile. Seed twice. Sign in at `/ops/login` as the reviewer operator in a separate profile. Expect eight synthetic cases on a fresh desk and no imported shipments. Check the imported desk excludes reviewer cases.
2. In a separate customer profile exchange case `001` at `/chat`. Check secure HttpOnly cookies and same-origin enforcement without recording values. Switch language, request an eligible date and slot, then confirm. Expect a truthful unavailable reply and no booking. Sign out. A used case must refuse another grant.
3. Exchange `005` before claiming it. In **Unassigned handoffs**, take over, reply from the desk and verify the customer sees the reply. Send a customer turn and check the bot stays silent. Send STOP during human ownership. Confirm further operator replies and reissue are blocked. Repeat seed and verify suppression persists.
4. Use spare dedicated cases to check multilingual scheduling, bot-owned STOP, address and prepaid fallback. Check aggregate monitoring for zero reviewer provider requests, no provider actions and no confirmed outcomes. Compare imported queues and metrics allowing for independent activity and time windows.
5. Leave one unused grant and active sessions for the revocation check. Disable twice, verify exchange and protected requests fail for the reviewer, and verify the imported desk still works. Delete temporary files and close the test profiles.

## Historical sandbox evidence

On 25 December 2026, an operator exercised five workflows with synthetic shipments through the local evaluator against the live sandbox:

- Reattempt, address correction, prepaid initiation and return confirmation each produced one observed shipment change after explicit confirmation.
- Repeating confirmation produced no additional change.
- STOP updated the remote opt-out state.
- Cross-tenant lookups returned HTTP 404 in both directions.
- The sandbox demonstrated immediate same-key deduplication for a reattempt. Long-term idempotency-key retention remains unverified.

These checks predate subsequent evidence-validation hardening and must be repeated against fresh authorized fixtures before release. Payment settlement, physical delivery, physical return completion and refunds remain unverified.

## Acceptance test matrix

| ID | Exercise | Pass condition |
| --- | --- | --- |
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

## Pending evaluation and release checks

### Offline evaluation, cost and brand settings

- Replay all 300 sample conversations through the real conversation service with a fake transport and injectable IST clock, one customer turn at a time. Exclude gold labels and future turns from runtime. Advance the clock for the 21 empty sequences.
- Anchor the base replay to Monday 21 December 2026 in IST. Test weekend and midnight boundaries separately. Use independent PIN serviceability fixtures covering all 11 initial PIN rejections and preservation of other fields.
- Report action accuracy and full correctness out of 300 by language and action (a correct action with the wrong slot fails full correctness). Track unsafe writes and abstentions, and distinguish mocked model runs from real inference.
- Group repeated message arrays when tuning (130 unique sequences across 300 samples). Hold out new paraphrases, mixed scripts, corrections, repeated confirmations and missing preferences.
- Track requests, actual tokens, retry costs, channel spend and allocated hosting. Report INR per distinct provisional rescue with FX date and zero-denominator handling, separating credit-adjusted and normalized costs. Explain any result above ₹10.
- Add two brand profiles plus a default. Enforce allowed actions before execution without weakening policy. Sample dialogs cover five of the ten event brands.
- Record the tested commit, replay command, date, mode, counts and untested cases. Never report a confirmed write as a completed delivery.

### Release and hosting

- Rehearse [local setup](../README.md#run-locally) from a clean clone, verify the lockfile, audit dependencies, review Git history and check public artifacts for sensitive data.
- Publish verified access instructions, deployment URLs, evaluation results and limitations.
- Re-run T1–T14 in their appropriate environments, including weekend and midnight boundaries, repeated confirmations, tenant isolation, takeover and STOP.
- Verify both evaluator endpoints and the operations desk over HTTPS with fresh synthetic fixtures. Validate reverse-proxy log redaction and backup restoration. See [deployment security requirements](SECURITY.md#before-hosting).
- Confirm availability, monitoring, spending limits and retention through 31 January 2027. Retire test access after evaluation.
