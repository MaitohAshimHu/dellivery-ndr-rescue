# Dellivery NDR Rescue

After a failed delivery, the operations desk has a short window to learn what the customer wants before a shipment starts its return. Dellivery NDR Rescue turns a non-delivery report (NDR) into a multilingual web conversation, checks the customer’s choice and records the confirmed instruction in the transport management system (TMS).

The [local acceptance baseline](docs/verification.md#local-acceptance-baseline) covers the web interfaces, durable reminders, human takeover, operational metrics and restart recovery.

[Test logins](#test-logins) · [Run locally](#run-locally) · [Verify the evaluator](#verify-the-evaluator) · [Architecture](ARCHITECTURE.md) · [Scope and boundaries](#scope-and-boundaries) · [AI usage](#ai-usage-log)

## Recovery workflow

The [field brief](docs/discovery.md) reports roughly 35% phone reach and ₹150–₹200 in return freight per shipment. The desk aims to reach eligible customers within 30 minutes. Actual delivery and cost outcomes require follow-up measurement.

```mermaid
flowchart TD
  N["Eligible demo NDR"] --> C["Open web chat and schedule reminder"]
  C --> R{"Customer response"}
  R -->|Reply| P["Validate details and present proposal"]
  R -->|STOP| S["Suppress outreach and cancel jobs"]
  R -->|Silence| M["Save one reminder"]
  M -->|Still silent| H["Queue for human takeover"]
  M -->|Reply| R
  P -->|Correction| P
  P -->|Explicit confirmation| A["Recheck policy and save one action"]
  A -->|Authorized| W["Send TMS instruction and check evidence"]
  W -->|Verified| O["Record confirmed outcome"]
  W -->|Uncertain| Q["Reconcile or flag for review"]
```

STOP takes priority throughout the conversation, including during human ownership. The diagram shows the demo path with automation and remote writes enabled. See the prerequisites in [configuration and retention](ARCHITECTURE.md#configuration-and-retention).

## Implemented capabilities

Customer chat supports English, Hinglish, Hindi and Tamil. Customers can ask about the failed attempt, choose a weekday in the IST window, switch languages, correct a proposal, reply to an operator or stop contact. Live courier tracking and arrival estimates are outside scope.

| NDR reason | Customer path | Before the TMS changes |
| --- | --- | --- |
| `CUSTOMER_NOT_REACHABLE` | Choose another delivery slot | Confirm an eligible date and slot in India Standard Time (IST). |
| `FUTURE_DELIVERY_REQUESTED` | Request a later delivery | Check today through day three, exclude Sundays and confirm the current choice. |
| `ADDRESS_ISSUE` | Correct house and street, landmark, city and PIN | Check serviceability, show the four fields and recheck the PIN on confirmation. |
| `COD_NOT_READY` | Request a prepaid link or another attempt | Confirm the selected action. The TMS handles the payment link. |
| `CUSTOMER_REFUSED` | Clarify a disputed order once or request a return to origin (RTO) | Require an explicit return confirmation for the current proposal. |

Operators can search and filter queues, inspect shipment history and action evidence, take over conversations, return waiting handoffs to the bot, trigger bounded reconciliation or sync, and send reviewed templates or policy-checked replies. **Overview** shows [all-time demo metrics](docs/ops-metrics.md) with explicit rate denominators, category breakdowns and median sample size.

**Stack** · Node.js 24, TypeScript, Hono, PostgreSQL 17, Zod, React, Vite and Vitest. Optional Gemini interpretation uses only predefined scheduling and intent categories, keeping customer text and PII out of prompts. Local policy guards every action, immutable action records protect idempotent write-backs, and PostgreSQL coordinates the 30/min TMS rate limit. Automated customer, authorized staff and evaluator chat share a quota. The connected guest desk needs separate opt-in. Offline and supervised reviewer cases exclude providers.

## Run locally

The loopback addresses below work only on the machine running the corresponding server.

Run commands from the public repository root (the directory containing `package.json`, called `repo/` in the surrounding workspace). Use Node.js 24 and npm. Start with a clean checkout and no provider settings. Several npm scripts load a local `.env` if present.

### Preview without a database

```bash
npm ci
npm run check
npm run smoke
npm run dev
```

Open the landing page at `http://127.0.0.1:5173/` or the scheduling preview at `http://127.0.0.1:5173/preview`. Vite proxies API requests to port 3000 by default. `GET /api/health` exposes non-secret configuration flags (database, browser auth, evaluator, webhook, polling, demo chat/TMS and Gemini readiness). Preview mode is the default without a database. Stop the dev server before reusing its ports.

### Test logins

**Hackathon reviewers** open **Operations console** at `/ops/login`. Sign in as the assigned evaluation-only user, `review.operator1` or `review.operator2`, with the password supplied privately by the organizer. If you need credentials, contact the organizer. Use separate browser profiles for simultaneous review. Use fictional details only.

1. Open **Overview**, then select an eligible open conversation and choose **Open customer chat**. Keep the desk tab open to compare messages and timeline. No access code is needed.
2. Ask about the failed attempt. On a bot-owned case, try a delivery date and slot. Confirm only authorized sandbox changes. Both reviewers share the same history. Taking over reserves human replies for that operator. STOP suppresses contact across the customer’s shipments, so use it last on an approved test customer.
3. Sign out of the console and sign back in to resume. Sign-in uses no guest inventory. The [administrator runbook](docs/verification.md#authorized-access-to-every-eligible-sandbox-conversation) covers setup, polling and acceptance.

#### Optional guest exercises

The primary hosted setup disables both guest modes. For separate guest testing, the configured server determines which secondary option appears.

1. Under **Hackathon evaluation**, choose **Continue as operator**. A **TMS sandbox** badge identifies a 30-minute desk with six exclusive shipments. Admission checks the provider before opening the chats. If busy, wait at least a minute. Stock is finite and single-use per assignment.
2. Select a case and choose **Open customer chat**. Keep the operations tab open. Ask why delivery failed, switch languages with “Please continue in English”, or choose a delivery day and slot. Change morning to evening before confirming the complete updated appointment.
3. Try address correction in Hindi, payment in Tamil, future delivery in Hinglish and a disputed order in English. Switch languages in chat if the provider preference differs. Supply each requested field. Follow the exact confirmation shown. A payment link leaves payment pending. Use the unassigned case to **Take over**, send a human reply and test **STOP**. A real sandbox opt-out can affect related shipments.
4. Inspect the messages, timeline and **Overview**. **End review** ends access in every tab. Re-entry during an active session resumes it. Ended and expired shipments never return to the pool.

**Offline verification** uses the same controls for six isolated `SAMPLE` cases with provider access disabled. PIN serviceability, booking, payment, returns and remote opt-out are unavailable. Local STOP and human takeover work. Restart or connection loss discards these samples.

**Regular access** uses a provisioned operator account or a trusted single-use customer code at `/chat`. Each explicitly allowlisted sandbox operator can also open a customer tab for **every eligible conversation in their configured sandbox tenant**, including shipments outside the six-case pool. The [supervised synthetic desk](docs/customer-api.md#hosted-synthetic-reviewer-access) and [automated evaluator](#verify-the-evaluator) retain their own access controls.

**Administrator setup** requires [browser authentication](#set-up-browser-authentication) and migrations through `016`. Follow the [local and connected runbook](docs/verification.md#phase-03c-and-04d-runbook). Set either `PUBLIC_DEMO_ENABLED=true` for offline testing or `SANDBOX_DESK_ENABLED=true` with separately provisioned stock for anonymous connected access. Both default off. Enabling both hides the shortcut. The existing imported credential alone cannot enable anonymous access.

The [administrator diagnostic and acceptance walk](docs/verification.md#authorized-connected-acceptance) support explicitly authorized provider-preseeded synthetic NDRs. Fresh fixtures remain a separate option. New unassigned stock lasts up to 45 days. Each verified six-case batch supports one session and never recycles. [Capacity and replenishment](docs/verification.md#stock-deployment-and-rollback) depend on independent customers, provider eligibility and quota. Historical attempts retain their original SLA clock.

### Demonstrate both browser roles

Follow [Local synthetic access](docs/customer-api.md#local-synthetic-access) for a disposable PostgreSQL 17 cluster, synthetic cases and private one-time access codes. To include the operator desk, insert this command **after seeding and before starting the server** inside that Bash block, using the same environment.

```bash
node scripts/browser-auth-admin.ts provision demo-ops-local demo.operator
```

Enter a unique 16–128 character password at the hidden prompts. Use two windows on the same local origin.

1. Open operator sign-in at `http://127.0.0.1:3100/ops/login`, inspect **Overview**, then open **Unassigned handoffs**.
2. Request case `005` in the terminal. Enter its code in customer chat at `http://127.0.0.1:3100/chat` within five minutes. Keep codes out of URLs, screenshots and logs.
3. Take over the conversation and reply from the desk. Observe the ownership change and reply in chat. Use case `001` for a bot-led conversation. The synthetic setup keeps remote writes off.

### Supervised hosted synthetic reviewer access

The [administrator runbook](docs/customer-api.md#hosted-synthetic-reviewer-access) covers eight isolated cases, private grant transfer, operator takeover and retirement. The CLI requires per-invocation opt-in and verified database TLS. It uses the existing browser login and customer exchange. The reviewer desk contains synthetic data only. Its cases cannot reach providers or contribute to the imported sandbox tenant’s metrics.

Use the [local demo](#demonstrate-both-browser-roles) for disposable practice and the [evaluator](#verify-the-evaluator) for API verification. Imported sandbox work stays with its configured operators. Web chat models customer outreach without claiming external WhatsApp/SMS delivery receipts.

### Set up browser authentication

For an existing installation, supply `DATABASE_URL`, `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` in the server environment. Use separate stable 32-byte random keys in padded Base64. Verify the database target before running `node scripts/db-init.ts` through migration `016`.

- Set `BROWSER_AUTH_ORIGIN` to one exact HTTPS origin without a trailing slash. For local Vite, use `BROWSER_AUTH_ORIGIN=http://127.0.0.1:5173`, `BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true` and `HOST=127.0.0.1`. Match the built server’s port when using `npm start`.
- Provision an enabled, credential-bound demo tenant’s operator with `node scripts/browser-auth-admin.ts provision DEMO_TENANT OPERATOR_NAME`. Replace both identifiers. Names are ASCII, case-insensitive and unique across the installation. Use `node scripts/browser-auth-admin.ts prune` for bounded cleanup.
- `DEMO_CHAT_ENABLED=true` enables bot turns. `DEMO_AUTOMATION_ENABLED=true` additionally enables opening, reminders and silence handoff for a configured tenant. `REMINDER_DELAY_MS` and `HANDOFF_DELAY_MS` each default to `900000`. See [worker settings](ARCHITECTURE.md#configuration-and-retention) for synthetic mode. Remote demo writes require `DEMO_TMS_ENABLED=true`, `TMS_DEMO_TENANT_ID` and a matching `TMS_API_KEY`.

## Desk controls

In **Unassigned handoffs**, choose **Return to bot** directly. The bot can answer the next customer turn with automated chat enabled. Completed reminders stay completed. An operator who owns a case can also **Release to queue** for another operator. Pending and review states cannot be handed back to the bot.

**Re-check TMS status** requests shipment evidence only. **Sync TMS** requests up to two pages with a one-minute cooldown. Optional `POST /api/webhooks/tms` accepts signed single-NDR events when enabled. See [configuration and limits](ARCHITECTURE.md#configuration-and-retention) and [pilot brand settings](server/brand-config.ts) (all four core actions enabled by default, with optional `BRAND_ACTION_OVERRIDES`).

## Verify the evaluator

| Route | JSON request | Successful response |
| --- | --- | --- |
| `POST /api/eval/conversations` | `awb`, `tms_api_key` | `conversation_id`, `messages` |
| `POST /api/eval/conversations/{id}/messages` | `text` | `messages` |

Both routes default to disabled. Each message is an object with a `text` field. An empty array can mean intentional silence. Treat the continuation ID as a credential. See the [request lifecycle](ARCHITECTURE.md#implemented-evaluator-lifecycle) and [security controls](docs/SECURITY.md).

### Local simulation

Use a separate disposable PostgreSQL 17 database named `rescue_test`. Export `TEST_DATABASE_URL` in the shell with a numeric loopback host, database user and no query or fragment. Allow schema creation and grant the disposable test role `CREATEDB` for the restart harness. Run these checks sequentially after `npm run check`. Browser checks require installed Chromium (or set `CHROMIUM_BIN`).

```bash
npm run test:db
npm run --silent eval:verify -- --synthetic --allow-write --case=address --check-isolation
node scripts/customer-browser-verify.mjs
node scripts/ops-browser-verify.mjs
node scripts/public-demo-browser-verify.mjs
node scripts/demo-restart-verify.mjs
```

The synthetic verifier starts a temporary local server and simulates the TMS. It checks the proposal, confirmation, repeated request and tenant isolation. Omit `--case=address` for a re-attempt, or use `--case=prepaid`, `--case=rto` or `--case=opt-out`.

### Live sandbox

<details>
<summary>Authorized operators only · creates synthetic shipments and sends real sandbox writes</summary>

Use the [example settings](.env.example) as a reference. Supply the database and server keys above, plus `PG_CA_FILE` where required. Keep secrets out of command arguments.

- Use `TMS_API_KEY` for ordinary cases, a distinct `EVAL_VERIFY_SECOND_TMS_API_KEY` for isolation and a third distinct `EVAL_VERIFY_OPTOUT_TMS_API_KEY` exclusively for live opt-out verification. The public start route always uses the supplied `tms_api_key`.
- Run STOP last. Fresh fixtures can share a customer within a tenant. Suppression can cause subsequent starts to return 404. Verify that each tenant is suitable for a fresh run. The opt-out verifier has no fallback key.

Apply migrations on the verified target and start the server.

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

Check `ok`, `tenant_isolation_verified` and the [action-specific evidence](ARCHITECTURE.md#what-counts-as-a-successful-change). Hosted checks require HTTPS and matching `--origin` and `--trusted-origin` for a deployment you control.

Inspect uncertain opt-outs with `npm run --silent tms:optout-inspect` for the tenant derived from `TMS_API_KEY`. Add `-- --sandbox-get` for bounded read-only provider checks. Current suppression alone cannot establish which historical request caused it.

</details>

## Verification and evidence

Automated CI ([check.yml](.github/workflows/check.yml)) runs `npm run check`, `npm run test:db` against **native PostgreSQL 17**, and `npm run smoke` on every push and pull request. See [current verification](docs/verification.md#current-local-checks) for local Node.js 24, PostgreSQL 17, Chromium and restart results.

Latest verified suite and offline replay (27 December 2026): **1,382/1,382** tests passed. On the 300-sample offline evaluation harness (local PGlite replay with a fake TMS; native PostgreSQL 17 runs in CI), **Monday** scored **300/300** and **Saturday** scored **253/300** (47 expected Sunday abstentions), with **0 unsafe writes**, **15/15 opt-outs** and **11/11 PIN rejections**. See [evaluation details](docs/verification.md#offline-evaluation-cost-and-brand-settings).

Independent local acceptance on Node 24.24.0 and disposable PostgreSQL 17 passed 1,210 unit tests across 25 files, strict TypeScript, production build, smoke, database integration, both browser suites, restart verification and 19 independent Chromium assertions.

The [25 December sandbox checks](docs/verification.md#historical-sandbox-evidence) exercised five actions and two-way tenant isolation before later hardening. See [verification and acceptance](docs/verification.md) for local evidence, T1–T14 and release checks.

## Documentation map

Live deployment: [https://rescue-dellivery.ashim.dev](https://rescue-dellivery.ashim.dev)

| Document | Covers |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System boundaries, evaluator and dispatch lifecycles, PostgreSQL persistence, webhook ingestion, Gemini guardrails and operator tools |
| [docs/discovery.md](docs/discovery.md) | Pilot brief, users, recovery workflow, target metrics, scope/non-scope and risks |
| [docs/ops-metrics.md](docs/ops-metrics.md) | Operations Overview metric definitions, denominators, evidence rules and import reconciliation |
| [docs/customer-api.md](docs/customer-api.md) | Customer session binding, history pagination, STOP behavior, UI controls and reviewer access runbooks |
| [docs/SECURITY.md](docs/SECURITY.md) | Browser auth, tenant isolation, PII-masked inference, input validation, role preflights and hosting controls |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Key engineering trade-offs behind recovery, confirmation, isolation, handoffs and offline evaluation |
| [docs/verification.md](docs/verification.md) | Latest test and eval harness results, T1–T14 acceptance matrix, sandbox evidence and operational runbooks |

## Scope and boundaries

- **External messaging:** Web chat models customer outreach and records persisted chat openings; external WhatsApp/SMS transport, delivery receipts and read acknowledgements are outside scope.
- **Upstream TMS execution:** Payment links leave payment settlement with the TMS, confirmed bookings or address corrections count as provisional rescues (physical delivery stays unknown), and confirmed RTO resolves the case without verifying physical return or refund.
- **Anonymous sandbox capacity:** Connected guest desks require a dedicated isolated synthetic key and finite single-use six-case batches; authenticated reviewer accounts provide persistent access across eligible synthetic tenant conversations.
- **Metrics and costs:** Demo metrics include historical seed imports unless scoped to a fresh workspace. Estimated cost per rescue uses configured `ESTIMATED_COST_PER_CONTACT_INR`; real RTO reduction and unit-cost outcomes require production follow-up measurement.
- **Deployment operations:** Hosted HTTPS termination, reverse-proxy log redaction, scheduled retention cleanup and backup restoration belong to the deployment environment.

## AI Usage Log

Primary tools by day in India Standard Time (IST).

| Date | Primary AI tools | Contribution |
| --- | --- | --- |
| 21 Dec 2026 | ChatGPT, Codex | Assisted with planning, initial implementation and local aggregate profiling. |
| 22 Dec 2026 | Codex | Assisted with tenant-scoped shipment lookup, response validation and regression testing. |
| 23 Dec 2026 | Codex, Antigravity | Assisted with quota handling, ingestion, encrypted persistence, evaluator routes, testing and review. |
| 24 Dec 2026 | ChatGPT, Codex, Antigravity | Assisted with multilingual reattempt and address workflows, migrations, diagnostics, review and documentation. |
| 25 Dec 2026 | ChatGPT, Codex, Antigravity | Assisted with delivery workflows, multilingual chat, operations tooling, security and acceptance testing. |
| 26 Dec 2026 | ChatGPT, Codex, Antigravity | Assisted with automation, metrics, UI refinement, supervised reviewer access, passwordless synthetic exercises, documentation and local verification. |
| 27 Dec 2026 | Codex, Antigravity | Assisted with multilingual intent and scheduling, STOP, worker limits, chat timing, sandbox inventory and revalidation, persistent evaluator access, Gemini integration, desk controls, metrics, ingestion, pilot policies, offline evaluation, native testing, Chromium checks, and documentation polish and link verification. |
