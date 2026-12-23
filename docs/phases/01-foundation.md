# 01 · Foundation

**Outcome** — Run a safe local preview, understand the brief, verify a tenant and deploy early.

- [x] Package strict TypeScript, server-side date window, optional DB init, local tests, production smoke and CI definition. See tests/starter.test.ts and scripts/smoke.mjs.
- [ ] Author reviews discovery against the five v1.1 inputs, prints it in two pages or fewer and checks the RTO denominator assumption.
- [x] Reproduce the local checks. The server calculates four IST dates at request time and rejects Sunday independently of the browser. Starter tests cover midnight rollover, strict date/slot validation and rejection without substituting a date.
  - Local verification on 22 Dec (Node 24.24.0) passed 178 focused TMS tests, `npm run check` (189 tests, strict typecheck and production build), and `npm run smoke` on a temporary loopback port. All TMS test responses were synthetic.
  - Commit 6 adds a disposable PostgreSQL 17 service and a separate `npm run test:db` step. The local migration and persistence suite passed against an isolated `rescue_test` schema. Hosted Actions results remain pending.
- [ ] Initialize a fresh public repository after unlock with a reviewed commit and verify CI.
- [ ] Choose hosting after checking actual credit eligibility and expiry. Deploy the preview. Check /api/health and / from a fresh browser.
  - Heroku eligibility, credit activation and expiry, deployment and fresh-browser checks remain pending.
- [ ] Create a private sandbox tenant. Inspect one read, record only response field names, status classes and unverified assumptions. Check T9 and T11.
  - **Developer-reported sandbox evidence** — HTTP 200, top-level fields `data`, `next_page`, `page`, `total`. Field types, nested records and filtered lookup behaviour remain unverified.
  - **Locally tested** — `npm run --silent tms:inspect` is ready for manual schema discovery (46 synthetic tests including probe coverage). It reports allowlisted field names and types, HTTP status, AWB presence and typed match flags, and validated rate-limit intervals.
  - **Locally tested** — `npm run --silent tms:verify` exercises the typed reader (43 synthetic tests) and reports safe result statuses, exact-match and validation flags, and rate-limit intervals. Run it manually after confirming the observed contract against the typed schema.
  - **Pending sandbox acceptance** — Confirm live nested and filtered schemas, exact AWB matches and tenant isolation. T9/T11 remain open.

**Exit evidence** — Record commit, live health result, observed envelope shape and any questions. The next task for the read contract is manual schema discovery and reconciliation with the provisional typed AWB reader in Phase 02.
