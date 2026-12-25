# Dellivery NDR Rescue

When a delivery fails, the customer may want another slot, a corrected address or a way to pay online. Dellivery NDR Rescue records that choice in the transport management system (TMS) so the courier gets one clear instruction for the next run.

**Phase 04 · Operations console and customer chat** — Demo operators can search tenant-scoped NDR cases, read protected history and timelines, take over conversations, and send localized replies. Customers can open their assigned conversation at `/chat` with a one-time access code, read retained history (including verified receipts after ordinary closure), send messages during automated or human support, stop further contact, and sign out safely across tabs. Deterministic automated turns (`DEMO_CHAT_ENABLED=true`), remote demo TMS dispatch (`DEMO_TMS_ENABLED=true`) and durable automatic demo opening, reminder persistence and silence handoff scanning (`DEMO_AUTOMATION_ENABLED=true` with `DEMO_CHAT_ENABLED=true`; PostgreSQL-only, zero TMS/Gemini calls) remain independently opt-in with production defaults preserved (`900000 ms` delays). Job scheduling, transcript persistence and customer acknowledgement are distinct. External notification transport, live demo provider acceptance, hosted browser acceptance, desk KPIs and the 300-conversation evaluation remain pending. The [customer API and local synthetic access guide](docs/customer-api.md) covers local browser testing. AWS deployment, hosted HTTPS, proxy log redaction, retention scheduling and backups remain open.

[Run locally](#run-locally) · [Verify the evaluator](#verify-the-evaluator) · [Architecture](ARCHITECTURE.md) · [Pilot brief and metrics](docs/discovery.md) · [AI usage log](#ai-usage-log)

**Stack** · TypeScript, Node.js 24, Hono, PostgreSQL 17, Zod, React, Vite and Vitest. Gemini is optional.

## The field problem

Dellivery’s 40-person desk reaches about 35% of customers by phone after a failed delivery. By the time someone answers, the courier may already have started the return. Each return costs the brand ₹150–₹200 in freight.

The desk wants to reach eligible customers within 30 minutes. The TMS team also reported a previous duplicate booking after a retry. I prioritized a verifiable handoff to the courier. A customer can correct a proposal, and a repeated confirmation must leave a single instruction on the shipment.

The four-week targets are an RTO rate below 24%, re-attempt success above 70% and median resolution under two hours. Measuring them requires follow-up delivery outcomes and an agreed shipment cohort. The sandbox results below measure the software’s behavior.

## What happens in a conversation

A non-delivery report (NDR) supplies the reason for the failed attempt. The service supports English, Hinglish, Hindi in Devanagari and Tamil in Tamil script. It follows language changes and offers identified customers a choice when their preference is missing.

| NDR reason | Customer path | Before the TMS changes |
| --- | --- | --- |
| `CUSTOMER_NOT_REACHABLE` | Choose another delivery slot | Confirm an eligible date and slot in India Standard Time (IST). |
| `FUTURE_DELIVERY_REQUESTED` | Request a later delivery | Check today through day three, exclude Sundays and confirm the current choice. |
| `ADDRESS_ISSUE` | Correct house and street, landmark, city and PIN | Check serviceability, show the four fields and recheck the PIN on confirmation. |
| `COD_NOT_READY` | Request a prepaid link or another attempt | Confirm the selected action. The TMS handles the payment link. |
| `CUSTOMER_REFUSED` | Clarify a disputed order once or request a return to origin (RTO) | Require an explicit return confirmation for the current proposal. |

A customer can ask “Can you deliver my parcel tomorrow evening?” The service checks the date in IST and asks for confirmation before booking. If tomorrow is Sunday, it asks for another date without moving the request to Monday.

**STOP takes priority.** The service suppresses local outreach before contacting the provider and stays silent. Abuse ends the exchange politely. The bot cannot promise discounts, refunds or free delivery.

## What the sandbox verified

On 25 December 2026, operator-run checks exercised the two evaluator endpoints locally against fresh synthetic shipments with two independent sandbox credentials. Every case rejected cross-tenant access in both directions with HTTP 404 and started an independent second-tenant session. The four actions requiring confirmation left the shipment unchanged until confirmation. These results predate the 15E–15G hardening. Fresh live sandbox verification is pending.

| Action | After confirmation or STOP | After repeating the request |
| --- | --- | --- |
| Correct address | Four-field match `false → false → true → true`; matching events `0 → 0 → 1 → 1` | Same four fields, one event total |
| Initiate prepaid payment | `COD → COD → prepaid_pending → prepaid_pending`; payment link `absent → absent → present → present`; one matching event | Still pending, one event total |
| Request RTO | Return instruction confirmed; matching events `0 → 0 → 1 → 1` | One matching event total |
| Book a re-attempt | Schedule events `0 → 0 → 1 → 1`; booking delta `1` | One schedule event total |
| Opt out | STOP returned HTTP 200; `opted_out` changed `false → true → true` | HTTP 404; still suppressed |

The schedule event omitted independent date, slot and request-key fields, so those fields could not be verified on read-back. Prepaid and RTO checks stop at link initiation and return instruction; payment settlement, physical return and refund remain unverified. Remote opt-out established suppression via provider state without naming a specific provider event. These five action checks do not equate to live testing of every possible NDR conversation.

### A failure the local tests missed

The first address check returned HTTP 200 but produced no preview. The conversation had a customer message, no recorded customer reference and zero actions. A diagnostic that reported only the phone format showed that the sandbox used ten domestic digits. The test fixtures had used `+91`.

The fix normalizes the trusted TMS phone field before computing the existing tenant-specific reference. Both formats now share STOP protection. A phone number supplied in chat cannot authorize an address change.

A later run reached the preview but recorded `pin_unavailable` at confirmation. The system kept the proposal and created no action. Runtime PIN reads now allow up to three bounded GET attempts for transient failures, stop immediately on HTTP 429 with shared cooldown coordination, and reject contradictory serviceability fields; discovery stays at one attempt per candidate. The original upstream failure remains unknown. Re-attempts allow one bounded same-turn replay with the same key and body, while uncertain address, prepaid, RTO and opt-out mutations are fenced with no automatic replay. The final sandbox run showed one address update across two confirmations.

## Run locally

Use Node.js 24 and npm. Run commands from the repository root. The preview and offline checks require no provider credentials or pilot files.

```bash
npm ci
npm run check
npm run smoke
npm run dev
```

Open [the preview](http://127.0.0.1:5173). The API defaults to port 3000. The health endpoint reports preview mode even when the evaluator is enabled. Stop the development server before starting a second server on that port.

**Earlier Phase 03 verification** used Node 24.24.0 and PostgreSQL 17.12. It passed 1,044 automated tests across 17 files, strict TypeScript, production build, smoke, isolated PostgreSQL integration, fresh migrations through `010` plus `009` upgrade and repeat migration, all five synthetic evaluator modes with bidirectional isolation, four offline action probes and offline Gemini verification. The operator separately verified 2/2 live synthetic Gemini cases, and Copilot provided a static PIN review.

**GitHub Verify run 15** passed 1,058 tests across 18 files at `c6aef01` after the 15G changes. Commit 16 passed the same 1,058 tests, strict type checking, the production build and smoke locally. Its new integration checks passed on disposable PostgreSQL 17. See the [Phase 04 checklist](docs/phases/04-operations.md).

**Commit 17 local verification** passed 1,065 tests across 19 files, strict type checking, the production build and smoke. Disposable PostgreSQL 17.12 covered the browser authentication lifecycle, concurrent grant redemption, migration `010` to `011`, and the existing atomic demo opening. All five synthetic evaluator CLI modes verified tenant isolation with HTTP 404 in both directions.

**Commit 18 local verification** passed 1,077 unit tests across 20 files, strict type checking, production build and smoke (including explicit SPA route allowlist and private-path 404 checks). Disposable PostgreSQL 17 covered migrations through `012.sql`, all five synthetic evaluator CLI isolation modes, operations console isolation/filters/pagination/takeover/reply/STOP/lock-race checks, and headless Chromium CDP verification across two independent operator sessions against 32 synthetic demo cases. See the [Phase 04 checklist](docs/phases/04-operations.md).

**Commit 19A local verification** (Node 24.24.0, environment-free isolated copy, disposable PostgreSQL `17-bookworm`) passed 1,087 unit tests across 21 files (following the two T4 P2 repairs for per-scope worker fairness and `do not contact`/`do not disturb` reversal tokens), strict TypeScript, production build, smoke, bundle secret scan, migrations `001`–`012`, all five synthetic evaluator CLI isolation modes, `demoAuthStopChecks`, and `demoWorkerFairnessChecks`.

**Commit 19B local verification** (Node 24.24.0, environment-free isolated copy, disposable PostgreSQL `17-bookworm`) passed 1,089 unit tests across 21 files, strict TypeScript, production build, smoke, bundle secret scan, migrations `001`–`013` (fresh, upgrade from `012.sql`, forced mid-file rollback of `013.sql`, repeat and concurrent), all five synthetic evaluator CLI isolation modes, `demoAuthStopChecks`, `demoWorkerFairnessChecks`, `opsChecks`, and `demoParityChecks` (28 acceptance scenarios across reattempt, address/PIN hardening, prepaid, RTO, tenant/AWB/credential isolation, session revocation on lock/PIN/baseline, credential rotation, expired/stale/duplicate/concurrent confirmation, takeover and STOP races, capability-disabled honesty, timeout/ambiguous/restart recovery, SQL trigger rejection and `listReattemptRecovery()` fairness). Live demo provider acceptance and full customer chat UI/browser acceptance have not been run.

**Commit 20A local verification** used Node 24.24.0 and disposable PostgreSQL 17.12. It covered authenticated history, allowlisted attribution, retention, indexed pagination, empty polls during ownership changes, terminal receipts, STOP, cross-tab replacement and local synthetic grant issuance. The [Phase 04 checklist](docs/phases/04-operations.md) records test and query-plan evidence.

**Commit 20B local verification** (Node `24.24.0`, environment-free copy, disposable `postgres:17-bookworm`, headless Chromium CDP) passed 1,102 unit tests across 22 files (including failing-first bound customer logout, `humanConflictNotice` and customer state/API tests), strict TypeScript, production build, smoke (`/chat` 200, `/chat/unknown` and `/chat/:uuid` 404), bundle secret scan, full PostgreSQL 17 integration through `013` (including atomic bound logout mismatch/concurrency regression), and 18 Chromium acceptance scenarios plus P2/P3 regressions (`429` visible/hidden recovery, `STOP 503` recovery and follow-up `401`, `0.36 px` concurrent `before_seq` anchor drift, `409 human_ownership_required`, closed manual `Refresh`) across 7 responsive viewports (`320×568`–`1920×1080`) with zero horizontal or vertical document overflow, zero XSS execution and empty persistent browser storage. Live demo provider acceptance and hosted browser acceptance remain pending.

**Commit 20C local verification** (prior pass on Node `v26.12.0`, disposable `postgres:17-bookworm` / PostgreSQL `17.12`, headless Chromium CDP) passed 1,149 unit tests across 22 files, strict TypeScript, production build, smoke, production bundle secret scan (no secrets, storage APIs, or external URLs outside React/Zod internals), full PostgreSQL 17 integration through `013` (including `customer_20c_evaluator_scheduling`, `customer_20c_browser_scheduling`, `demo_19b_capability_disabled`, `customer_20a_ownership_polling_stop` with unassigned-to-assigned polling and disabled-automation `204`, and `customer_20c_address_fixture` on a fresh `ops-demo-seed.ts` run validating `AWBDEMO003` with `parseAddress`), and headless Chromium CDP verification including `natural_delivery_question` (`"Can you deliver my parcel tomorrow evening?"` at Friday 25 Dec 2026 21:22 IST → Saturday 26 Dec evening confirmation prompt, zero actions) and `unassigned_to_assigned_poll` (`Waiting for support` → `Support executive` with zero new messages and zero operator identity exposure) across all 7 responsive viewports (`320×568`–`1920×1080`). A follow-up P2 scheduling hardening pass (Node `v24.24.0` via `mise`, environment-free isolated copy, disposable `postgres:17-bookworm`, headless Chromium CDP) rejected bare negation before delivery (`no`/`nahi`/`नहीं`/`இல்லை` + delivery) and statement-wrapper trailing `?` false positives while preserving genuine questions, comma-separated corrections, STOP/refusal precedence, and untouched pending proposals; it passed **1,161 unit tests across 22 files**, strict TypeScript, production build, smoke, `npm run test:db` through `013`, and all Chromium scenarios across 7 viewports (`0.36 px` anchor drift, zero overflow). Live demo provider acceptance and hosted browser acceptance remain pending.

**Commit 21A local verification** passed 1,166 tests across 22 files, strict TypeScript, the production build, smoke, full disposable PostgreSQL 17.12 integration through `013`, and the existing customer Chromium suite. The job tests manually execute reminders and handoffs through PostgreSQL and verify both authenticated histories. See the [Phase 04 checklist](docs/phases/04-operations.md).

**Commit 21B local verification** (Node `24.24.0`, environment-free isolated copy, disposable `postgres:17-bookworm` / PostgreSQL `17.12`, headless Chromium CDP) passed **1,177 tests across 23 files**, strict TypeScript, production build, smoke, production bundle hygiene scan, full PostgreSQL 17 integration through additive migration `014.sql` (`ndr_events_open_eligible` partial index, including upgrade/rollback/repeat/concurrent checks, all 5 synthetic evaluator modes, `reminderJobChecks` and `demoAutomationChecks`), the existing 20A–20C Chromium suite across 7 viewports (`0.36 px` anchor drift, zero overflow, empty storage), and `scripts/demo-restart-verify.mjs` (run from `repo/`) against a real loopback `server/index.ts` process (automatic opening, reminder polling, `SIGTERM` restart without duplicates, silence handoff, operator claim without username leakage, early reply, STOP, early takeover and zero TMS/Gemini calls). External notification transport, live demo provider acceptance and hosted browser acceptance remain pending.

## Set up browser authentication

1. Supply `DATABASE_URL`, `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` through the trusted server environment. Use the intended application database and apply migrations through `014` with `node scripts/db-init.ts`. A demo tenant must already exist, be enabled and have its normal credential fingerprint bound.
2. Set `BROWSER_AUTH_ORIGIN` to one exact HTTPS public origin without a trailing slash. For local Vite testing only, use `BROWSER_AUTH_ORIGIN=http://127.0.0.1:5173`, `BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true` and `HOST=127.0.0.1`. To test a local built server, use its port in the origin. Keep the loopback HTTP option off for hosted environments. With an empty origin or incomplete server settings the browser auth routes are disabled.
3. In a trusted interactive terminal with the target database configured, run `node scripts/browser-auth-admin.ts provision DEMO_TENANT OPERATOR_NAME`, replacing the two public identifiers. Enter a unique password from a password manager at the hidden prompts. Use 16–128 characters. Sign-in names are ASCII, case-insensitive and unique across the installation. Each provisioned UUID is stable. There is no public registration. Run `node scripts/browser-auth-admin.ts prune` for a bounded cleanup pass on the verified database.

The browser API expects same-origin JSON on POSTs and sets independent HttpOnly cookies. Provisioning and the internal customer grant function are server-only. Customers open `/chat` and exchange a privately delivered one-time access code in JSON; bound logout validates `X-Customer-Conversation` atomically so a stale tab cannot revoke or clear a replacement session. The future delivery channel must verify the recipient and hand over the grant privately for JSON exchange. The browser STOP endpoint records local suppression through the shared persistence policy. Automated deterministic turns on `POST /api/customer/messages` default off (`DEMO_CHAT_ENABLED=false`, preserving `204` for human-owned inbound and `409 human_ownership_required` for bot-owned turns); when `DEMO_CHAT_ENABLED=true`, `POST /api/customer/messages` returns `200 { messages }` without Gemini inference, while remote TMS mutations remain off unless `DEMO_TMS_ENABLED=true` with matching `TMS_DEMO_TENANT_ID` and `TMS_API_KEY`. See the [browser security and revocation notes](docs/SECURITY.md#browser-authentication--phase-04) and the [customer API and synthetic access guide](docs/customer-api.md).

## Verify the evaluator

### Local simulation

Use a local PostgreSQL 17 database named `rescue_test`. Set `TEST_DATABASE_URL` in your server environment or local `.env` to a loopback connection with a database user and no URL query or fragment. The user must be able to create disposable schemas.

```bash
npm run test:db
npm run --silent eval:verify -- --synthetic --allow-write --case=address --check-isolation
```

The synthetic verifier starts a temporary local server and simulates the TMS. It checks the proposal, confirmation, repeated request and tenant isolation. Omit `--case=address` for a re-attempt, or use `--case=prepaid`, `--case=rto` or `--case=opt-out`.

### Live sandbox

<details>
<summary>Operator instructions · creates fresh sandbox shipments and sends real sandbox writes</summary>

Use an authorized sandbox account. Keep settings server-side. Copy missing settings from [the example environment](.env.example) without overwriting existing secrets.

- Set `DATABASE_URL` for the intended application database. Use `PG_CA_FILE` where required.
- Set `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` to independent, stable 32-byte random values in padded Base64. Keep them consistent across processes.
- Set `TMS_API_KEY` for ordinary live verification, a distinct `EVAL_VERIFY_SECOND_TMS_API_KEY` for tenant isolation, and a third distinct `EVAL_VERIFY_OPTOUT_TMS_API_KEY` required exclusively for live `--case=opt-out`. Never pass keys as CLI arguments. This separation exists only in verification tooling; the public evaluator API continues to use the `tms_api_key` supplied in each start request.

STOP suppresses matching customers across the tenant, and newly created sandbox fixtures under one tenant can share a customer identity. After STOP, subsequent matching starts correctly return HTTP 404 (emitting only the allowlisted server diagnostic `{"evaluator":"start","result":"customer_suppressed"}`). Run the four non-STOP cases before `--case=opt-out`. Live `--case=opt-out` fails closed before fixture creation or network traffic if `EVAL_VERIFY_OPTOUT_TMS_API_KEY` is missing, malformed or equal to either other key, with no fallback to `TMS_API_KEY`. A dedicated opt-out tenant can itself become suppressed, so subsequent opt-out runs may need a fresh authorized synthetic tenant. Replace any already suppressed ordinary verification tenant with a fresh authorized test tenant for independent evaluation, and do not assume the existing secondary tenant is unsuppressed.

To inspect uncertain `opt_out` actions in the tenant derived from `TMS_API_KEY` without changing state or sending mutation POSTs, run `npm run --silent tms:optout-inspect` (local read-only by default) or add `-- --sandbox-get` for bounded read-only sandbox GETs under shared quota. Observed `opted_out: true` alone never proves that a historical uncertain action caused suppression and never settles the action.

After checking the database target, apply migrations through `014` and start the local server. Run the build first if you skipped the earlier checks.

```bash
npm run db:init
npm run build
HOST=127.0.0.1 PORT=3000 EVAL_ENABLED=true TMS_POLL_ENABLED=false GEMINI_ENABLED=false npm start
```

In a second terminal, run one chosen case at a time. Each invocation provisions fresh fixtures. Respect any provider cooldown. An inconclusive result can follow a successful write, so inspect the recorded action before retrying.

```bash
npm run --silent eval:verify -- --allow-write --case=address --check-isolation
npm run --silent eval:verify -- --allow-write --case=prepaid --check-isolation
npm run --silent eval:verify -- --allow-write --case=rto --check-isolation
npm run --silent eval:verify -- --allow-write --check-isolation
npm run --silent eval:verify -- --allow-write --case=opt-out --check-isolation
```

Check `ok`, `tenant_isolation_verified` and the action-specific observations in the results table above. A future hosted check requires HTTPS and matching `--origin` and `--trusted-origin` values for a deployment you control.

</details>

## API and privacy

| Route | JSON request | Successful response |
| --- | --- | --- |
| `POST /api/eval/conversations` | `awb`, `tms_api_key` | `conversation_id`, `messages` |
| `POST /api/eval/conversations/{id}/messages` | `text` | `messages` |

Both routes default to disabled. Each message is an object with a `text` field. An empty array can mean intentional silence. Treat the continuation ID as a credential. See the [request lifecycle](ARCHITECTURE.md#implemented-evaluator-lifecycle) and [security controls](docs/SECURITY.md).

**Runtime AI is optional.** Gemini can suggest whether to ask about a date or a slot. It receives fixed scheduling categories and relative day offsets. Customer text, names, phone numbers, addresses, PINs and TMS credentials stay out of the request. Local code validates every suggestion and never lets Gemini authorize a shipment mutation. Separate operator-run Gemini verification passed 6/6 offline and 2/2 live synthetic cases.

**Pilot evaluation is pending.** The [local profiler](scripts/profile-pilot.mjs) produces aggregate counts locally. The pilot pack had 613 missing language preferences across 2,000 NDRs, which informed the language-choice prompt. Scoring the 300 supplied conversations against expected outcomes is separate work. No raw pilot conversations, phone numbers or addresses are sent to external AI providers, and private records are excluded from this repository.

## Engineering references

- [Architecture and recovery](ARCHITECTURE.md) · [Engineering decisions](docs/DECISIONS.md) · [Security](docs/SECURITY.md)
- [Build plan](docs/PLAN.md) · [Phase 03 evidence](docs/phases/03-agent.md) · [Operator tools](ARCHITECTURE.md#operator-tools)

## AI Usage Log


| Date | Primary AI tools | Contribution |
| --- | --- | --- |
| 21 Dec 2026 | ChatGPT, Codex | Interpretation, planning, scaffolding, implementation and local aggregate profiling utility. |
| 22 Dec 2026 | Codex | Tenant-scoped TMS AWB reader, bounded JSON parsing, response validation hardening and regression tests. |
| 23 Dec 2026 | Codex, Antigravity | Shared quota, paginated ingestion, migrations `001`–`004`, encrypted persistence, evaluator routes, tests and independent reviews. |
| 24 Dec 2026 | ChatGPT, Codex, Antigravity | Re-attempt integration, migrations `005`–`008`, multilingual routing, address and PIN workflow, diagnostics, reviews and docs. |
| 25 Dec 2026 | ChatGPT, Codex, Antigravity | Delivery workflows, operations console, multilingual customer chat, security hardening and acceptance testing. |
| 26 Dec 2026 | ChatGPT, Codex, Antigravity | Durable reminders, automatic conversation opening, human escalation and restart verification. |

Commits 20A, 20B and 20C used synthetic fixtures, mocked providers, disposable PostgreSQL 17 and local headless Chromium. The operator ran the earlier live TMS sandbox evaluator and Gemini probes separately.
