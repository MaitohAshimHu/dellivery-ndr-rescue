# 04 · Operations and handover

**Outcome** — The desk sees each shipment’s progress and can take control safely.

- [ ] Replace the preview with usable customer chat and an authenticated demo desk. Support filters for brand, state, reason, owner and language. Show chronological chat and a separate shipment timeline.
- [ ] Poll your own indexed database while visible. Start at 3 seconds and slow down when idle. Browser refreshes must never trigger TMS scans.
- [ ] Claim durable due jobs in a short transaction, for example with FOR UPDATE SKIP LOCKED and a lease. Release the transaction before external calls. On silence send one reminder, then hand off. Make delays configurable and label accelerated demo timing.
- [ ] On takeover increment the owner/version, cancel future bot output and recheck before sending. Reconcile actions already in flight. Keep STOP active for every owner.
- [ ] Show distinct contacted and resolved counts, provisional rescue percentage, median resolution time and pending cases. Give the denominator beside each rate. Count RTO as resolved and never as rescued.

**Commit 6 persistence evidence** — Disposable PostgreSQL 17 tests in `tests/persistence.integration.ts` verify one reminder claim, expired lease recovery, stale completion rejection, cancellation on reply or STOP, handoff timing from reminder completion and takeover racing a bot reply. After three expired claims a job requires review. Undispatched actions retain the immutable key and payload when blocked. Dispatch uncertainty requires reconciliation. The tests record local scheduling decisions. Scanner integration, message delivery and browser acceptance remain open.

**Exit evidence** — T7–9 and T11 in two browser sessions, with a restart during the reminder wait. Record an ownership change and a suppressed late reply.
