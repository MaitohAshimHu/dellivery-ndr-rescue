# 02 · One complete re-attempt

**Outcome** — A customer confirms a specific appointment and the sandbox records one instruction.

- [ ] Build the AWB reader with fetch injected for tests. Decode the observed envelope, verify the returned AWB and reject wrong tenants. Keep all URLs on the fixed origin.
  - **Implemented and locally tested** — `server/tms/client.ts` uses an injectable `fetch` to simulate responses, failures, deadlines and credentials without making live calls. The reader validates external JSON at runtime with Zod because TypeScript types alone cannot validate provider responses. It projects the required fields, requires an exact string AWB match (including leading zeroes), and reports ambiguous results when multiple records or incomplete pagination appear.
  - **Local evidence** — All 82 reader tests pass, including malformed responses, redirects, privacy-safe errors, per-request credentials in concurrent synthetic calls and the four-second maximum deadline. HTTP 429 reports a validated retry interval where available. The reader makes a single GET and schedules no retries or additional page requests.
  - **Developer-reported sandbox evidence** — HTTP 200 with envelope field names `data`, `next_page`, `page`, `total`. Required record fields, AWB representation and maximum length, pagination semantics, multiple-NDR semantics and actual tenant isolation remain unverified. The typed schema remains provisional. Manual schema discovery precedes typed integration verification.
- [ ] Implement the exact two hooks in ARCHITECTURE.md behind EVAL_ENABLED. Share the service with chat. Start with a single unreachable case. Replace the starter’s blanket 404 test with flag-off and real flag-on tests.
- [ ] Add tenant-bound conversations and proposals with monotonically increasing versions. Store an immutable action and key atomically on confirmation. Handle competing confirmations with a unique database constraint.
- [ ] Implement the re-attempt call. Use the saved key and payload on a lost response, timeout or retryable 5xx. Respect Retry-After for 429 and share a 30/minute budget per key across all calls. Stop retrying ordinary 4xx validation failures.
- [ ] Read the remote shipment timeline to reconcile an unknown result. Complete required work before the evaluator response and never return a speculative success. Log safe events.
- [ ] Add paginated background ingestion. Follow next_page to null, protect against a repeated page, reserve time for customer turns and rescan because the open set can change.

**Planned turn budget** — Start with a 22-second total turn deadline on Heroku, subject to hosting verification. Allocate from the remaining time for every wait and call. The read-only client already enforces a four-second maximum lookup deadline. An eight-second model cap, retry scheduling and reconciliation are planned. If a deadline cannot accommodate Retry-After, expose the unresolved action for recovery instead of retrying early.

**Exit evidence** — T1–4, T9, T12 and T14. Demonstrate one actual sandbox timeline separately from the fake lost-response test.
