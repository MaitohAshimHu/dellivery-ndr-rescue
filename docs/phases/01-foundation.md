# 01 · Foundation

**Outcome** — Run a safe local preview, understand the brief, verify a tenant and deploy early.

- [x] Package strict TypeScript, server-side date window, optional DB init, local tests, production smoke and CI definition. See tests/starter.test.ts and scripts/smoke.mjs.
- [ ] Author reviews discovery against the five v1.1 inputs, prints it in two pages or fewer and checks the RTO denominator assumption.
- [x] Reproduce the local checks. The server calculates four IST dates at request time and rejects Sunday independently of the browser. Starter tests cover midnight rollover, strict date/slot validation and rejection without substituting a date.
  - Local verification on 22 Dec (Node 24.24.0) passed 178 focused TMS tests, `npm run check` (189 tests, strict typecheck and production build), and `npm run smoke` on a temporary loopback port. All TMS test responses were synthetic.
  - Commit 6 adds a disposable PostgreSQL 17 service and a separate `npm run test:db` step. The local migration and persistence suite passed against an isolated `rescue_test` schema. Hosted Actions results remain pending.
- [ ] Initialize a fresh public repository after unlock with a reviewed commit and verify CI.
- [ ] Choose cloud hosting (AWS planned) and deploy the preview. Check `/api/health` and `/` from a fresh browser.
  - No cloud resources are provisioned and hosted deployment, HTTPS verification and fresh-browser checks remain pending.
- [ ] Create a private sandbox tenant. Inspect one read, record only response field names, status classes and unverified assumptions. Check T9 and T11.
  - **Operator-run sandbox evidence** — HTTP 200 NDR envelope (`data`, `next_page`, `page`, `total`), live ingestion (23 Dec 2026), contract discovery (HTTP 201 fixture, HTTP 200 re-attempt, `reattempt_scheduled` event) and two-tenant isolation (`404`/`404`, second-tenant start `200` on 24 Dec 2026).
  - **Locally tested** — `npm run --silent tms:inspect` (46 synthetic tests) and `npm run --silent tms:verify` (43 synthetic tests) report allowlisted field shapes, status classes, exact-match flags and validated rate-limit intervals.
  - **Pending hosted verification** — Hosted proxy access-log redaction (T11) and full pagination/AWB-length contract details remain open.

**Exit evidence** — Record commit, live health result, observed envelope shape and any questions. The next task for the read contract is manual schema discovery and reconciliation with the provisional typed AWB reader in Phase 02.
