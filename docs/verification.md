# Verification and acceptance

This document consolidates the local acceptance baseline, historical sandbox evidence, the T1–T14 acceptance matrix, and pending evaluation and release checks. Setup and command usage live in the [README](../README.md#verify-the-evaluator).

## Current local checks

**Phase 03C and 04D · 27 December 2026.** Node 24.24.0 passed 1,337 tests in 27 files, strict TypeScript, the Vite production build and `git diff --check`. The focused five-file regression passed 475 tests. Simulated Gemini passed all six scheduling topics, conflict and abstention fallback. The offline address, prepaid, RTO and opt-out probes passed. No live provider access or tenant creation was attempted.

A temporary, single-connection PGlite adapter (reported server version 19.0) applied all 15 migrations. The [connected integration](../tests/sandbox-desk.integration.ts) passed with fake TMS credentials and transport. It exercised two six-case allocations, denied foreign requests, repeated identity and cross-key failures, PIN replacement, booking correction, lost receipt, prepaid, RTO, takeover, STOP, one reminder and silence handoff, expiry before dispatch, read-back conflicts, retirement and nine staff cases including linked suppression. The delivery-action suite also completed with this adapter. Separate temporary-schema checks passed for six offline samples, language switching, provider exclusion, dispute, address and STOP. All five synthetic evaluator cases passed with isolation enabled using the same in-process HTTP handlers.

`npm run smoke` could not listen on `127.0.0.1` (EPERM). All smoke assertions passed in-process against the built Hono handler. A temporary Happy DOM run of the production bundle covered selection races, errors, empty timelines, immediate echo, delayed and slow replies, human takeover during typing, STOP and deduplication. Docker socket access and Chromium startup were blocked. PostgreSQL 17, real concurrency, HTTP, Chromium, restart, live TMS and hosted acceptance remain release gates. The conversation and demo parity suites reached multi-connection tests that the in-memory adapter cannot simulate. These supplemental adapters are outside the repository. Use the standard checks below for independent acceptance.

Step 3B/3C acceptance suites have been added and wired without altering runtime business logic: migration `014`→`015` upgrade/rollback preservation in [postgres.integration.ts](../tests/postgres.integration.ts), ten deterministic multi-connection PostgreSQL concurrency scenarios plus restricted `LOGIN`-role preflight and operational validation in [sandbox-desk-concurrency.integration.ts](../tests/sandbox-desk-concurrency.integration.ts), and loopback connected guest plus authenticated staff Chromium verification in [sandbox-desk-browser-verify.mjs](../scripts/sandbox-desk-browser-verify.mjs). The provisioner preflight in [SECURITY.md](SECURITY.md#connected-sandbox-database-preflight-migration-015) was updated to include `suppressions` (`suppression_id`, `created_at`, `ack_reserved_at`) required by `ingestNdrRecords()` / `applySuppression()`, and the runtime `must_deny` row count was corrected from `7` to `8`. These native PostgreSQL 17 and connected Chromium suites were **not executed** in this sandbox (no PostgreSQL server or Docker daemon socket); run them using the commands below.

**Earlier 27 December 2026 build · synthetic only.** Node 24.24.0 in a provider-free working copy passed `npm run check` with 1,279 unit tests in 27 files, strict TypeScript and the Vite build. This includes the Saturday 18:57 IST conversation, weekday corrections, read-only questions, languages, guest tab bindings, disabled access and the automation simulation. The offline Gemini verifier selected the six expected topics with safe abstention and conflict fallback. Offline address, prepaid, RTO and opt-out probes passed. The socket sandbox blocked `npm run smoke` and the operations Chromium harness at loopback listen. The built assets, SPA paths, preview and disabled guest routes passed separate in-process Hono assertions. No Chromium workflow or PostgreSQL-backed result is claimed for this revision.

The [scheduler test](../tests/demo-automation.test.ts) uses the real timer controller and tick, mocked storage, a one-second initial delay and 500 ms of simulated work per tick. At four openings and 15 seconds of pause, 550 eligible arrivals require at least 137 pauses (34 min 15 s). With two-second catch-up after full successful batches, the simulation finished 550 openings plus 275 due reminders and 275 due handoffs in 138 ticks (344 seconds), with zero duplicates, then returned to normal polling. This models scheduling after ingestion. It excludes actual query latency, lock contention, polling time, outages and provider quotas. Check [the hosted backlog](ops-metrics.md#reconciling-imports-and-openings) before drawing SLA conclusions.

Repeat the [local simulation](../README.md#local-simulation) in a clean environment. The [evaluator integration](../tests/conversation.integration.ts) expects zero actions before Monday evening confirmation and one verified fake-provider action after repeats. The [review checks](../tests/public-demo.integration.ts) cover six authorized cases, wrong and stale bindings, two profiles, shared limits, STOP, expiry, retirement, capacity, connection loss and zero external actions. Run the [browser walkthrough](../scripts/public-demo-browser-verify.mjs) after building and repeat [Test logins](../README.md#test-logins) over hosted HTTPS. Check parallel customer tabs, isolation across profiles, mobile layouts, end and restart recovery, redacted logs, TEMP privileges and secure cookies. Fresh sandbox and hosted checks remain pending.

## Phase 03C and 04D runbook

### Disposable local PostgreSQL and offline application

Use Bash from the repository root with Node 24, npm, Docker and Chromium. Use a clean checkout with no local environment files. This command uses a new PostgreSQL 17 container with no persistent volume and only a loopback port. It runs the full local regression sequence and starts the offline desk if all checks pass. Stop with Ctrl+C to remove the disposable container. To run only the offline app, omit the regression lines from `git diff --check` through `node scripts/demo-restart-verify.mjs`, keeping the database and key exports.

```bash
(
  set -eu
  umask 077
  test -f package.json
  test "$(node -p 'process.versions.node.split(".")[0]')" = 24
  test ! -f .env
  name="ndr-disposable-$(node -p 'crypto.randomUUID()')"
  export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
  docker run -d --rm --name "$name" -p 127.0.0.1:55432:5432 \
    -e POSTGRES_PASSWORD -e POSTGRES_DB=rescue_test postgres:17 >/dev/null
  trap 'docker stop "$name" >/dev/null 2>&1 || true' EXIT
  for n in {1..60}; do
    docker exec "$name" pg_isready -U postgres -d rescue_test >/dev/null && break
    sleep 1
  done
  docker exec "$name" pg_isready -U postgres -d rescue_test
  export TEST_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:55432/rescue_test"
  unset POSTGRES_PASSWORD
  env -i HOME="$HOME" PATH="$PATH" TEST_DATABASE_URL="$TEST_DATABASE_URL" \
    CHROMIUM_BIN="${CHROMIUM_BIN:-chromium}" bash --noprofile --norc <<'LOCAL'
set -eu
npm ci --include=dev --no-audit --no-fund
npm run check
npm run smoke
git diff --check
node scripts/gemini-verify.ts --offline
node tests/postgres.integration.ts
for outcome in reattempt address prepaid rto opt-out; do
  node scripts/eval-verify-cli.ts --synthetic --allow-write --case="$outcome" --check-isolation
done
node scripts/customer-browser-verify.mjs
node scripts/ops-browser-verify.mjs
node scripts/public-demo-browser-verify.mjs
node scripts/sandbox-desk-browser-verify.mjs
node scripts/demo-restart-verify.mjs
export DATABASE_URL="$TEST_DATABASE_URL"
export IDENTITY_HMAC_KEY="$(openssl rand -base64 32)"
export DATA_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export HOST=127.0.0.1 PORT=3100 BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100
export BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true PUBLIC_DEMO_ENABLED=true
node scripts/db-init.ts
node server/index.ts
LOCAL
)
```

The connected harness reports separate guest and staff results and returns a nonzero exit status for a failure or blocked prerequisite. Its guest isolation check verifies both workspaces before exercising changes, observes the foreign tab's bound session denial, and confirms both original chats still work. Failure output uses profile and page aliases, route categories, HTTP statuses and counts. The run uses a fresh schema and fake TMS.

In another terminal open `xdg-open http://127.0.0.1:3100/ops/login`. Select **Offline verification → Continue as operator**. Select a case and **Open customer chat**. Repeat in another private browser profile. No reusable password, grant, bearer URL or browser storage entry is needed. Normal `/chat` continues to require the existing single-use grant. Use [local synthetic access](customer-api.md#local-synthetic-access) to test ordinary operator and grant login separately.

### Authorized connected acceptance

These steps require independent review and explicit live authorization. Use a private test origin first. Provisioning creates real sandbox fixtures. Browser confirmations, PIN checks and STOP use the provider. Do not run any of these commands against production or pilot records. Use only known synthetic identities. Confirm that the administrator has a **dedicated**, independently scoped tenant with distinct customer identities. The application never creates a tenant.

Use a protected shell with stable `DATABASE_URL`, `IDENTITY_HMAC_KEY`, `DATA_ENCRYPTION_KEY`, `TMS_API_KEY`, `TMS_DEMO_TENANT_ID` and `SANDBOX_DESK_API_KEY` injected by the administrator. Supply `PG_CA_FILE` when required for verified database TLS. The existing imported key performs only negative NDR lookups during provisioning. Keep the desk key separate from all evaluator and verification keys. Start with an empty desk inventory, no other visitors and no concurrent replenishment. Do not enable `SANDBOX_DESK_ADMIN` on the server.

```bash
set +x
node scripts/db-init.ts &&
SANDBOX_DESK_ADMIN=true node scripts/sandbox-desk.ts status
```

If the ready count is zero and no incomplete earlier request needs investigation, reserve one batch. Keep the non-secret UUID for read-back. Run the following from the same shell and wait for `provisioned`.

```bash
batch="$(node -p 'crypto.randomUUID()')"
printf 'Acceptance batch %s\n' "$batch"
SANDBOX_DESK_ADMIN=true node scripts/sandbox-desk.ts provision --batch="$batch" --allow-write &&
SANDBOX_DESK_ADMIN=true node scripts/sandbox-desk.ts status
```

Stop on any error. A failed batch never becomes assignable. The same UUID cannot repeat a fixture POST. An incomplete result can include an accepted provider request. Preserve the reservation, investigate under administrative control, and request a fresh batch only after resolving the cause. A provider returning the same customer, a mismatched reason, language, attempt time, AWB or NDR, an ambiguous lookup, unsupported baseline or non-isolated credential blocks admission. A 404 alone provides insufficient isolation evidence.

Use the built client. With one ready batch, start this loopback server within ten minutes of reservation. Allow the initial quota window to clear before exercising all the outcomes.

```bash
HOST=127.0.0.1 PORT=3100 BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100 \
BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true PUBLIC_DEMO_ENABLED=false \
SANDBOX_DESK_ENABLED=true SANDBOX_DESK_ADMIN=false SANDBOX_DESK_GEMINI=false \
DEMO_TMS_ENABLED=false DEMO_AUTOMATION_ENABLED=false TMS_POLL_ENABLED=false \
GEMINI_ENABLED=false EVAL_ENABLED=false node server/index.ts
```

In another terminal use `xdg-open http://127.0.0.1:3100/ops/login`. Select **Hackathon evaluation → Continue as operator**. Check the **TMS sandbox** badge, six provider identifiers and six contacts. For each case choose **Open customer chat**. Use the separate tabs and inspect the operator’s timeline after each outcome.

1. For the English unreachable bot ask why delivery failed and request an eligible morning. Change it to evening. Check that a bare “yes” cannot book the corrected proposal. Confirm the exact date and evening slot. Use Monday only if it is in the eligible IST window.
2. For the Hindi address case send `मेरा पता गलत है।`, `House 42, Example Street, Example Nagar`, `Near Example Library`, a known unsupported six-digit test PIN and `Chennai` separately. Require rejection from the provider. Correct the line and landmark with `Line: 12 Synthetic Lane; Landmark: Test Gate`, then send `600010`. If that PIN is serviceable, confirm the exact displayed revision after checking all four fields. If the provider cannot supply this test pair, record the limitation and stop this acceptance.
3. For Tamil COD send `முன்பணமாக மாற்றுங்கள்` and `Please continue in English.`. Ask a status question and confirm the exact prepaid revision. Check for provider initiation of the payment link. Never claim payment has settled.
4. For deferred delivery request an eligible day and slot in Hinglish. Confirm the complete proposed appointment.
5. For refusal send `I never ordered this product.` and `No, nobody in my family ordered it either.`. Check the single household clarification. Confirm the displayed return revision once.
6. On the unassigned handoff use **Take over**, send a policy-safe reply and verify it in chat. Only with explicit opt-out approval send `STOP: no more messages`. Local suppression must persist immediately, even if external confirmation is delayed.

Expect three provisional rescues and one confirmed RTO. End the session, stop the loopback server with Ctrl+C and run this read-only acceptance check from the original shell. The command uses six fresh provider reads. It requires the expected durable action set, exact booking evidence, four address fields, a pending payment link, confirmed return, provider opt-out and a persisted human reply. Investigate any ambiguous result without repeating the write.

```bash
SANDBOX_DESK_ADMIN=true node scripts/sandbox-desk.ts verify --batch="$batch"
node scripts/browser-auth-admin.ts prune
unset batch
```

### Authorized access to every eligible sandbox conversation

Use only with an operator authorized to represent customers for **all** eligible shipments in the explicitly configured synthetic sandbox tenant. This separate signed-in path can use the existing `TMS_API_KEY` and `TMS_DEMO_TENANT_ID`. Never use it for mixed or private data. Check related shipments before STOP. The guest shortcut cannot sign in as this operator.

After validating the server environment above, migrate and import using the standard CLI if the synthetic NDRs have not been ingested. This uses provider reads and writes to the local database. Provision a normal operator only if needed. The CLI prompts privately for a password.

```bash
node scripts/db-init.ts
node scripts/tms-sync.ts --wait
node scripts/browser-auth-admin.ts provision "$TMS_DEMO_TENANT_ID" sandbox.operator
```

Set `SANDBOX_CHAT_OPERATOR_ID` to the authorized account UUID. The command below looks up the enabled `sandbox.operator` in the configured tenant. Substitute the authorized username for an existing account. The UUID alone grants no access. Run the following in the protected shell and use the ordinary **Sign in** form at `http://127.0.0.1:3100/ops/login`. The opening worker picks up eligible NDRs. Select any eligible open case and **Open customer chat**. Verify two independent tabs, sign out and check that further reads and writes fail. Stop with Ctrl+C.

```bash
SANDBOX_CHAT_OPERATOR_ID="$(node --input-type=module - <<'JS'
import { createPool } from './server/db.ts'
import { persistenceConfig } from './server/persistence/protection.ts'
const db = createPool()
try {
  const { rows } = await db.query(
    `SELECT operator_id FROM browser_operators o JOIN tenants t USING (tenant_id,scope)
     WHERE tenant_id=$1 AND o.username=$2 AND o.disabled_at IS NULL AND t.disabled_at IS NULL
       AND t.credential_fingerprint=$3 AND t.scope='demo'`,
    [process.env.TMS_DEMO_TENANT_ID, 'sandbox.operator', persistenceConfig().digest('tenant', process.env.TMS_API_KEY)])
  if (rows.length === 1) process.stdout.write(rows[0].operator_id)
  else process.exitCode = 1
} catch { process.exitCode = 1 }
finally { await db.end() }
JS
)" &&
test -n "$SANDBOX_CHAT_OPERATOR_ID" &&
export SANDBOX_CHAT_OPERATOR_ID &&
HOST=127.0.0.1 PORT=3100 BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100 \
BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true PUBLIC_DEMO_ENABLED=false SANDBOX_DESK_ENABLED=false \
DEMO_CHAT_ENABLED=true DEMO_TMS_ENABLED=true DEMO_AUTOMATION_ENABLED=true \
TMS_POLL_ENABLED=false EVAL_ENABLED=false GEMINI_ENABLED=false node server/index.ts
unset SANDBOX_CHAT_OPERATOR_ID
```

### Stock, deployment and rollback

> **Important feasibility caveat.** The connected inventory strategy (pre-provisioned six-case batches with a 10-minute unassigned shelf life and 30-minute non-recycling assignments) still requires separate live feasibility and unattended availability review before public or continuous evaluation. The five-minute replenishment example below is an illustrative manual/bounded command only and is **not** production-ready or verified against sustained live sandbox traffic.

After live acceptance and separate feasibility review, an administrator may test this bounded job from a trusted scheduler (with an explicit end date and spending limit) — do not schedule it unattended before validating provider support, quotas and fixture budget. It creates at most one batch if no fresh batch remains. Choose a lower cadence or restrict active hours for smaller fixture budgets. Failure or repeated shared identities should stop scheduling and alert an administrator. No scheduler is installed by the application.

```bash
batch="$(node -p 'crypto.randomUUID()')"
SANDBOX_DESK_ADMIN=true node scripts/sandbox-desk.ts replenish --batch="$batch" --allow-write
```

**Reminder lifecycle distinction.**
- **Normal imported NDR workflow:** Unchanged. `openDemoConversation()` / `openLockedDemoConversation()` saves the opening message and immediately schedules the reminder using `REMINDER_DELAY_MS` (default `900000` ms / 15 min), followed by `silence_handoff` using `HANDOFF_DELAY_MS` (default `900000` ms / 15 min) from reminder completion.
- **Connected sandbox initial provisioning:** `provisionDesk()` saves the truthful opening message and its original timestamp **without** starting a reminder countdown. Maintenance skips unassigned live inventory in `claimNextJob()` and releases any legacy unassigned lease back to `pending` in `completeJob()` rather than permanently cancelling it as stale.
- **Connected sandbox workspace assignment:** `start()` schedules reminders atomically inside the assignment transaction relative to the assignment timestamp, using dedicated `SANDBOX_DESK_REMINDER_DELAY_MS` (default `600000` ms / 10 min) and `SANDBOX_DESK_HANDOFF_DELAY_MS` (default `600000` ms / 10 min). Both transitions fit inside the 30-minute assignment with at least 60 seconds of headroom without altering normal imported NDR timing; connected timing validation applies only when connected mode or its admin CLI is enabled. Assignment re-anchors both `pending` and any pre-assignment `leased` reminder rows (clearing stale leases and restoring `attempt_count`); legitimately cancelled, completed, review, suppressed, replied, closed or human-owned rows are never revived. `completeJob()` rechecks active unexpired desk assignment on the final completion write and before handoff/takeover writes. Customer reply, STOP, human takeover, closure, revocation and expired/retired assignments cancel reminders as before.

Inventory is finite. The admission limits are four recent unassigned reservations in ten minutes and 160 reservations per rolling day per dedicated tenant, including failures. At a ten-minute stock lifetime, continuous restocking can consume about 144 batches per day even with little traffic. A full batch normally costs 18 desk-key requests and six existing-key lookups. Background work stops at 24 of 30 requests per key per rolling minute, including retries and competing ingestion. Respect `Retry-After`. Browser refresh and polling read the database. Assignment lasts 30 minutes and never recycles. The sixth case is already queued. Every maintenance pass runs delivery recovery/opt-out dispatch (opt-out first with a reserved recovery sub-budget, sequentially per target), at most one desk retirement and the automation tick **sequentially** with sub-budgets, keeping maintenance peak connection demand at 1 of the browser pool's 4 connections, propagating deadlines through `budgetedTransaction()` (checkout, locks and SQL/transaction timeouts), isolating failed steps, and cancelling cleanly on shutdown. Run bounded `node scripts/browser-auth-admin.ts prune` for expired session rows and monitor database growth and retention separately.

Use the existing Node 24 multi-stage Dockerfile and PostgreSQL 17. Build for the host architecture, including `linux/arm64` on the ARM host. The image contains the CLI and migrations. Keep secrets outside build context, frontend and logs. Apply migration `015` before switching traffic. Run a single server process behind same-origin HTTPS, exact `BROWSER_AUTH_ORIGIN`, no HTTP exception, port 3000 and trusted proxy limits. Review [permissions and read-only preflight SQL](SECURITY.md#connected-sandbox-database-preflight-migration-015). Browser pool maximum is four (connected maintenance peaks at one connection sequentially, leaving three for interactive traffic), shared quota pool two per process, offline mode one dedicated temporary connection, configured demo automation three and ordinary ingestion up to five during a scan. Budget separately for evaluator, administration and monitoring. Do not use transaction pooling for session-dependent operations.

Rollback starts by stopping replenishment and new traffic. Let in-flight requests and committed opt-outs reconcile. Disable both guest flags, clear the operator UUID and optional Gemini flag, restart or restore the prior image, and keep all migrations, stable keys, suppression rows, audit data and reservations. For emergency revocation disable the affected tenant or revoke operator sessions. Check pending actions before restoring access. Never replay uncertain writes, reset identities or drop the database as a rollback. There is no remote fixture deletion contract.

### Independent review before release

Review the immutable migration sequence, assignment trigger and active-session checks first. Test concurrent allocation, stale cookies, cross-visitor search and takeover, a failed provision, an expired session during a provider read and linked suppression. Confirm that all affected synthetic customers are authorized. Verify accelerated reminder settings only in a dedicated environment. Re-run the [offline and connected steps](#phase-03c-and-04d-runbook). Inspect real provider evidence with the verification CLI and keep any unknown outcome in review. Finally check proxy redaction, both narrow and desktop layouts, reduced motion and multi-tab expiry.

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

## Public demo acceptance

**26 December 2026 · historical four-case build, local and synthetic.** Node 24.24.0 passed 1,219 tests across 27 files, strict TypeScript, production build and smoke. Disposable PostgreSQL 17.12 passed the full integration suite. The synthetic address evaluator returned 404 for both cross-tenant checks and recorded one matching change after confirmation and repeat.

Run the [local checks](../README.md#local-simulation) sequentially after building. The [guest integration checks](../tests/public-demo.integration.ts) cover independent visitors, invalid bindings, foreign IDs, simultaneous normal sessions, multilingual corrections, STOP during takeover, write limits, concurrent capacity, retirement, expiry and connection loss. Imported control metrics and the eight supervised cases stayed unchanged. Guest provider attempts, actions and scheduled jobs were zero.

Run `node scripts/public-demo-browser-verify.mjs` with Chromium and a disposable PostgreSQL 17 `TEST_DATABASE_URL` using a numeric loopback host and database `rescue_test`. It uses a fresh schema, the built client, two incognito profiles and shared tabs. A separate loopback run of the built server verified disabled routes, a live maintenance cycle, session invalidation on process restart and successful fresh entry with a restricted database role. Column-only SELECT failed during initialization. See [required permissions](SECURITY.md#public-demo).

The public walkthrough passed at 320 and 390 px for chat and 360 and 1366 px for the desk. It exercised the new-tab link, customer return, confirmation fallback, takeover, human replies, STOP, fresh entry and empty browser storage. The existing customer and operations suites and eight automation restart scenarios also passed.

Those results predate the operations-first workflow and multiple customer tabs. See [current checks](#current-local-checks).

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
