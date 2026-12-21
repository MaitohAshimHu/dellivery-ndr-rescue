# 02 · One complete re-attempt

**Outcome** — A customer confirms a specific appointment and the sandbox records one instruction.

- [ ] Build the AWB reader with fetch injected for tests. Decode the observed envelope, verify the returned AWB and reject wrong tenants. Keep all URLs on the fixed origin.
- [ ] Implement the exact two hooks in ARCHITECTURE.md behind EVAL_ENABLED. Share the service with chat. Start with a single unreachable case. Replace the starter’s blanket 404 test with flag-off and real flag-on tests.
- [ ] Add tenant-bound conversations and proposals with monotonically increasing versions. Store an immutable action and key atomically on confirmation. Handle competing confirmations with a unique database constraint.
- [ ] Implement the re-attempt call. Use the saved key and payload on a lost response, timeout or retryable 5xx. Respect Retry-After for 429 and share a 30/minute budget per key across all calls. Stop retrying ordinary 4xx validation failures.
- [ ] Read the remote shipment timeline to reconcile an unknown result. Complete required work before the evaluator response and never return a speculative success. Log safe events.
- [ ] Add paginated background ingestion. Follow next_page to null, protect against a repeated page, reserve time for customer turns and rescan because the open set can change.

**Budget** — Start with a 22-second total turn deadline on Heroku. Allocate from the remaining time for every wait and call. An 8-second model cap and 4-second TMS attempt cap are starting measurements. Jitter and retries must fit the total. If a deadline cannot accommodate Retry-After, expose the unresolved action for recovery instead of retrying early.

**Exit evidence** — T1–4, T9, T12 and T14. Demonstrate one actual sandbox timeline separately from the fake lost-response test.
