# 04 · Operations and handover

**Outcome** — The desk sees each shipment’s progress and can take control safely.

- [x] Commit 16 saves an eligible pre-ingested demo NDR’s conversation, encrypted localized opening, `conversation_started` and `message_saved` events, and pending reminder in one transaction. The reminder uses the version after the opening message and the configured delay. Concurrent starts create one opening, and replay preserves the original reminder due time.
- [x] Commit 17 adds operator provisioning and sign-in, session lookup and logout, and customer grant exchange for one demo conversation. The restricted customer session can record STOP through the shared persistence policy. The chat and desk UI remain open.
- [ ] Replace the preview with usable customer chat and an authenticated demo desk. Support filters for brand, state, reason, owner and language. Show chronological chat and a separate shipment timeline.
- [ ] Poll your own indexed database while visible. Start at 3 seconds and slow down when idle. Browser refreshes must never trigger TMS scans.
- [ ] Claim durable due jobs in a short transaction, for example with FOR UPDATE SKIP LOCKED and a lease. Release the transaction before external calls. On silence send one reminder, then hand off. Make delays configurable and label accelerated demo timing.
- [ ] On takeover increment the owner/version, cancel future bot output and recheck before sending. Reconcile actions already in flight. Keep STOP active for every owner.
- [ ] Show distinct contacted and resolved counts, provisional rescue percentage, median resolution time and pending cases. Give the denominator beside each rate. Count RTO as resolved and never as rescued.

**Commit 6 persistence evidence** — Disposable PostgreSQL 17 tests in `tests/persistence.integration.ts` verify one reminder claim, expired lease recovery, stale completion rejection, cancellation on reply or STOP, handoff timing from reminder completion and takeover racing a bot reply. After three expired claims a job requires review. Undispatched actions retain the immutable key and payload when blocked. Dispatch uncertainty requires reconciliation. The tests record local scheduling decisions. Scanner integration, message delivery and browser acceptance remain open.

**Commit 16 verification** — With Node 24.24.0 and disposable PostgreSQL 17.12, `npm run test:db`, `npm run check` and `npm run smoke` passed. `tests/demo-opening.integration.ts` exercises all 20 reason and language combinations, the language-choice prompt, two-client starts, replay, the configured delay and reminder version, tenant and credential checks, suppression, existing conversation states, STOP winning the tenant lock, and rollback when reminder insertion saves no row. The checks use synthetic fixtures and guard against provider requests. Integration with ingestion and reminder delivery remains open.

**Commit 17 verification** — Seven browser HTTP tests passed as part of the 1,065-test `npm run check`. The disposable PostgreSQL 17.12 integration suite passed operator and customer session checks, concurrent one-winner grant exchange, rollback after failed session insertion, logout winning a STOP race, bounded cleanup, and fresh, upgrade and repeat migration checks through `011`. `npm run smoke` and all five synthetic evaluator isolation modes passed. Hosted browser acceptance remains open.

**Verification baseline** — The earlier Phase 03 result was 1,044 tests across 17 files. GitHub Verify run 15 passed 1,058 tests across 18 files at `c6aef01` after 15G. Fresh live sandbox verification after 15E–15G is pending. AWS deployment is deferred.

**Exit evidence** — T7–9 and T11 in two browser sessions, with a restart during the reminder wait. Record an ownership change and a suppressed late reply.
