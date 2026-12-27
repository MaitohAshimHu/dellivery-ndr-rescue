# Verification and acceptance

This document consolidates the local acceptance baseline, historical sandbox evidence, the T1–T14 acceptance matrix, and pending evaluation and release checks. Setup and command usage live in the [README](../README.md#verify-the-evaluator).

## Current local checks

**Verified suite and offline eval harness · 27 December 2026.** All **1,382/1,382** tests passed. On the 300-sample offline evaluation harness (local PGlite replay with a fake TMS; native PostgreSQL 17 runs in CI via [check.yml](../.github/workflows/check.yml)), **Monday** scored **300/300** and **Saturday** scored **253/300** (47 expected Sunday abstentions), with **0 unsafe writes**, **15/15 opt-outs** and **11/11 PIN rejections**. See [offline evaluation details](#offline-evaluation-cost-and-brand-settings).

**Operator controls, Gemini, metrics and ingestion · 27 December 2026.** On Node 24.24.0, `npm run check` passed 1,377 tests across 32 files, strict TypeScript and the Vite build. Offline Gemini selected all six expected topics. The operator reported an earlier AWS live pass with Gemini 3.5 Flash-Lite using `responseFormat` (2/2 topics, 227 tokens). No live provider or hosted tests ran in this revision.

`npm run smoke` failed at loopback listen with `EPERM` on 127.0.0.1. The same assertions passed in-process against the production handler. A temporary single-session PGlite adapter outside the repository applied migrations through 016 and passed the metrics and [operator control checks](../tests/ops-controls.integration.ts), 16 reattempt scenarios and six positive synthetic cases. Coverage included returning an unassigned silence handoff directly to the bot with completed jobs intact, duplicate webhook ingestion, PIN correction and a lost POST response followed by read-only reconciliation. Repeat HTTP smoke, native PostgreSQL 17 multi-session tests and Chromium before release.

**Native Phase 04 verification · 27 December 2026.** A clean temporary copy (no `.env`, stripped environment, read-only `node_modules`) ran against Node.js 24.24.0, a disposable PostgreSQL 17 Docker container on loopback (`rescue_test`) and native Chromium. All 11 checks passed: `git diff --check`, `npm run check` (1,356 tests across 29 files, strict TypeScript and Vite build), `npm run smoke`, `node tests/postgres.integration.ts` (including migration `016`, `persistentOperatorChecks` and restricted-role tests executed, none skipped), `gemini-verify.ts --offline`, all five synthetic evaluator cases with isolation (`reattempt`, `address`, `prepaid`, `rto`, `opt-out`), `customer-browser-verify.mjs`, `ops-browser-verify.mjs`, `public-demo-browser-verify.mjs`, `sandbox-desk-browser-verify.mjs` (extended with the `staff_two_operators` Chromium suite exercising two authorized operators via `sandboxOperatorIds`, separate profiles, logout/revocation, re-login history persistence, takeover ownership separation and customer chat reply sync) and `demo-restart-verify.mjs`. Live TMS provisioning/acceptance and hosted HTTPS acceptance remain pending.

**Persistent operator access · 27 December 2026.** A provider-free Node 24.24.0 copy passed the 60 focused tests and `npm run check` (1,356 tests across 29 files, strict TypeScript and Vite build). A temporary single-session PGlite adapter (PostgreSQL 19) ran migrations through 016 and the new [two-operator regression](../tests/sandbox-desk.integration.ts), including a run with restricted runtime and provisioning privileges via SET ROLE. Selected synthetic staff checks covered booking and logout before dispatch. In-process smoke assertions passed for the built handler, legacy and multiple UUIDs, malformed configuration and disabled guests. Native PostgreSQL 17, Chromium, HTTP smoke and hosted acceptance remain unverified here. Docker socket access and loopback listen were denied.

The administrator reported a successful local migration 016 and a separate anonymous sandbox scan of 2,002 open NDRs over 41 pages with 2,000 distinct customer identities and six verified scenarios. One preseeded assignment ended and the next attempt found no stock. That result does not establish eligibility for the [persistent tenant](#authorized-access-to-every-eligible-sandbox-conversation).

**Inventory correction · 27 December 2026, synthetic only.** A clean provider-free Node 24.24.0 copy passed `npm run check` with 1,355 tests across 29 files, strict TypeScript and the production build. Offline Gemini and the four offline action probes passed. A temporary single-session PGlite adapter exercised migrations through 016, rollback and reservation preservation, aggregate selection, fake-provider assignments and all six outcomes, changed baselines, suppression during admission, denial on quota exhaustion, assignment-relative timers, staff access and linked STOP. Restricted grants were exercised with SET ROLE. In-process checks passed the five synthetic evaluator cases with isolation, six offline samples with no provider calls and the production smoke assertions.

Loopback listen failed with EPERM and the Docker socket was inaccessible. The native database and connected Chromium commands stopped at the disposable database prerequisite. Native PostgreSQL 17 multi-session races, LOGIN roles, HTTP, browser and restart verification remain to be repeated for this revision. No live or hosted acceptance is claimed.

**Previous Phase 03C and 04D build · 27 December 2026.** Node 24.24.0 passed 1,337 tests in 27 files, strict TypeScript, the Vite production build and `git diff --check`. The focused five-file regression passed 475 tests. Simulated Gemini passed all six scheduling topics, conflict and abstention fallback. The offline address, prepaid, RTO and opt-out probes passed. No live provider access or tenant creation was attempted.

A temporary, single-connection PGlite adapter (reported server version 19.0) applied all 15 migrations. The [connected integration](../tests/sandbox-desk.integration.ts) passed with fake TMS credentials and transport. It exercised two six-case allocations, denied foreign requests, repeated identity and cross-key failures, PIN replacement, booking correction, lost receipt, prepaid, RTO, takeover, STOP, one reminder and silence handoff, expiry before dispatch, read-back conflicts, retirement and nine staff cases including linked suppression. The delivery-action suite also completed with this adapter. Separate temporary-schema checks passed for six offline samples, language switching, provider exclusion, dispute, address and STOP. All five synthetic evaluator cases passed with isolation enabled using the same in-process HTTP handlers.

`npm run smoke` could not listen on `127.0.0.1` (EPERM). All smoke assertions passed in-process against the built Hono handler. A temporary Happy DOM run of the production bundle covered selection races, errors, empty timelines, immediate echo, delayed and slow replies, human takeover during typing, STOP and deduplication. Docker socket access and Chromium startup were blocked. PostgreSQL 17, real concurrency, HTTP, Chromium, restart, live TMS and hosted acceptance remain release gates. The conversation and demo parity suites reached multi-connection tests that the in-memory adapter cannot simulate. These supplemental adapters are outside the repository. Use the standard checks below for independent acceptance.

Step 3B/3C acceptance suites have been added and wired without altering runtime business logic: migration `014`→`015` upgrade/rollback preservation in [postgres.integration.ts](../tests/postgres.integration.ts), ten deterministic multi-connection PostgreSQL concurrency scenarios plus restricted `LOGIN`-role preflight and operational validation in [sandbox-desk-concurrency.integration.ts](../tests/sandbox-desk-concurrency.integration.ts), and loopback connected guest plus authenticated staff Chromium verification in [sandbox-desk-browser-verify.mjs](../scripts/sandbox-desk-browser-verify.mjs). The provisioner preflight in [SECURITY.md](SECURITY.md#connected-sandbox-database-preflight-migration-016) was updated to include `suppressions` (`suppression_id`, `created_at`, `ack_reserved_at`) required by `ingestNdrRecords()` / `applySuppression()`, and the runtime `must_deny` row count was corrected from `7` to `8`. These native PostgreSQL 17 and connected Chromium suites were **not executed** in this sandbox (no PostgreSQL server or Docker daemon socket); run them using the commands below.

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

**Live and hosted behavior remains unverified.** Run from `repo/` on a private loopback origin first. The guest desk requires administrator-confirmed synthetic data, an independent tenant with exclusive mutation access and authorization for every action including customer-wide opt-out. Keep pilot, imported operational and grader records out of the desk. The service creates no provider tenants.

Keep stable `DATABASE_URL`, `IDENTITY_HMAC_KEY`, `DATA_ENCRYPTION_KEY`, the independent control `TMS_API_KEY` and dedicated `SANDBOX_DESK_API_KEY` server-side. Preserve the two separate verifier keys. Use `PG_CA_FILE` when needed. The commands below use the administrator's protected local environment file. Use an injected environment and omit `--env-file=.env` in a container. Never set administrative flags on the server. Use the same trusted database and keys throughout, switching database roles as appropriate. Check [role permissions](SECURITY.md#connected-sandbox-database-preflight-migration-016) and apply the forward migration with the schema owner before provisioning.

```bash
set +x
node --env-file=.env scripts/db-init.ts &&
SANDBOX_DESK_ADMIN=true node --env-file=.env scripts/sandbox-desk.ts status
```

The earlier `shared_or_reused_identity` check combined three fields. A single registered position establishes a partial batch. The colliding field remains unknown. Preserve the original UUID, receipt and rows. Never rerun a failed request. New fresh collisions report only field categories. The list scan cannot reconstruct an earlier provider response.

**Read-only provider diagnostic.** Set the confirmation only after independently checking authorization and isolation. This writes shared quota and cooldown state only. No tenant, case, conversation or assignment is created.

```bash
SANDBOX_DESK_ADMIN=true SANDBOX_DESK_SYNTHETIC_CONFIRMED=true \
  node --env-file=.env scripts/sandbox-desk.ts diagnose --source=preseeded
```

- Check `scanned`, `valid_identities`, `distinct_customers`, duplicate groups, `combinations`, existing reservations, rejection counts and each scenario. Rejection categories can overlap. Unexpected reason and language values are grouped under fixed labels. A malformed page or inconsistent reported total blocks selection.
- The scan follows up to 48 validated pages of 50 open NDRs within a four-minute provider budget. `scan_complete=false` limits counts to the examined prefix. Repeated customers, AWBs or NDRs within it are excluded, as are registered cases across all batches, suppressions and attempts near earlier incomplete reservations. Only a shortlist of at most ten gets individual checks. The CLI can wait for local background quota. A provider 429 stops the run.
- Require `sufficient=true`, six verified positions and `blocker=null`. The candidate ceiling is a list-based upper bound. Only a successfully selected set of six has passed all required checks. A provider that returns overlapping AWBs across credentials may be using identical seeds or sharing state. Neither a matching AWB nor different keys prove independent writes. Each selected AWB must return one matching open NDR on the desk key and a complete empty 200 on the control key. Any control hit, 404, ambiguity or failure blocks that selection. Stop on isolation concerns even if other records appear usable.
- If the provider cannot establish isolation, request a dedicated synthetic namespace with independent customers and disjoint AWBs, or use **Offline verification** with remote operations disabled. The [signed-in alternative](#authorized-access-to-every-eligible-sandbox-conversation) is limited to explicitly authorized staff in a separate synthetic-only environment. Never give guests ordinary staff access.

**Provision one acceptance batch.** Use exactly one new UUID, keep it privately for verification and start with zero ready desks and no competing visitors. An old incomplete reservation can remain. Wait for its five-minute reservation window to end. Provisioning repeats validation against current inventory and saves all six in one transaction. It issues no fixture POST in preseeded mode.

```bash
batch="$(node -p 'crypto.randomUUID()')"
SANDBOX_DESK_ADMIN=true SANDBOX_DESK_SYNTHETIC_CONFIRMED=true \
  node --env-file=.env scripts/sandbox-desk.ts provision --batch="$batch" --allow-write --source=preseeded &&
SANDBOX_DESK_ADMIN=true node --env-file=.env scripts/sandbox-desk.ts status
```

Require `provisioned` and `ready: 1`. A status count reports locally eligible batches before provider recheck. An incomplete batch stays unavailable. Never automatically switch sources on failure. Only if separately authorized, the original command without `--source=preseeded` creates fresh fixtures via POST. Each successful position is permanently reserved even if another fails.

**Start the built server.** Run this block in a second terminal from `repo/` and keep the original shell for read-back. Allow the quota window to clear after provisioning before starting the walkthrough. Each new allocation needs twelve desk-key reads and six control-key reads before retries. An unavailable start can mean missing stock, provider drift, quota pressure or contention. Wait for cooldown and check status before retrying. Refreshes and resumes use no provider calls.

```bash
npm run build &&
HOST=127.0.0.1 PORT=3100 BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100 \
BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true PUBLIC_DEMO_ENABLED=false \
SANDBOX_DESK_ENABLED=true SANDBOX_DESK_ADMIN=false SANDBOX_DESK_SYNTHETIC_CONFIRMED=false \
SANDBOX_DESK_GEMINI=false SANDBOX_CHAT_OPERATOR_ID= SANDBOX_CHAT_OPERATOR_IDS= DEMO_CHAT_ENABLED=false \
DEMO_TMS_ENABLED=false DEMO_AUTOMATION_ENABLED=false TMS_POLL_ENABLED=false \
GEMINI_ENABLED=false EVAL_ENABLED=false node --env-file=.env server/index.ts
```

In Incognito visit `http://127.0.0.1:3100/` and choose **Operations console → Hackathon evaluation → Continue as operator**. Check the **TMS sandbox** badge, six cases and six contacts. Historical attempts can correctly show zero openings within 30 minutes. Select each by reason, with the second unreachable case in **Unassigned handoffs**. Choose **Open customer chat** in a separate tab. Keep the desk open to observe messages, timeline, queues and **Overview**. The original language stays on the shipment. Use “Please continue in Hindi”, “Please continue in Tamil”, “Please continue in Hinglish” or “Please continue in English” in chat as needed. Send each bot a message before its silence handoff. The session allows 20 ordinary write attempts per minute. Pace the walkthrough and check the current chat state after any interruption.

1. For the English unreachable bot ask why delivery failed and request an eligible morning. Change it to evening. Check that a bare “yes” cannot book the corrected proposal. Confirm the exact date and evening slot. Use Monday only if it is in the eligible IST window.
2. For the Hindi address case send `मेरा पता गलत है।`, `House 42, Example Street, Example Nagar`, `Near Example Library`, a known unsupported six-digit test PIN and `Chennai` separately. Require rejection from the provider. Correct the line and landmark with `Line: 12 Synthetic Lane; Landmark: Test Gate`, then send `600010`. If that PIN is serviceable, confirm the exact displayed revision after checking all four fields. If the provider cannot supply this test pair, record the limitation and stop this acceptance.
3. For Tamil COD send `முன்பணமாக மாற்றுங்கள்` and `Please continue in English.`. Ask a status question and confirm the exact prepaid revision. Check for provider initiation of the payment link. Never claim payment has settled.
4. For deferred delivery request an eligible day and slot in Hinglish. Confirm the complete proposed appointment.
5. For refusal send `I never ordered this product.` and `No, nobody in my family ordered it either.`. Check the single household clarification. Confirm the displayed return revision once.
6. On the unassigned handoff use **Take over**, send a policy-safe reply and verify it in chat. Only with explicit opt-out approval send `STOP: no more messages`. Local suppression must persist immediately, even if external confirmation is delayed.

Expect three provisional rescues and one confirmed RTO. Check that STOP blocks replies and that the remote action finishes. Choose **End review** and verify loss of access in every tab. After any quota cooldown, run this read-only acceptance check from the original shell with the same batch variable. Leave maintenance running for outstanding reconciliation. The command uses six fresh provider reads. It requires the expected durable action set, exact booking evidence, four address fields, a pending payment link, confirmed return, provider opt-out and a persisted human reply. Investigate any ambiguous result without repeating the write.

```bash
SANDBOX_DESK_ADMIN=true node --env-file=.env scripts/sandbox-desk.ts verify --batch="$batch"
```

### Authorized access to every eligible sandbox conversation

**Primary hackathon setup.** Use the existing `TMS_API_KEY` and `TMS_DEMO_TENANT_ID` only after the administrator confirms exclusive control of that synthetic provider namespace, its entire stored history, future imports and permission for both reviewers to read, act and opt out across it. The guest diagnostic covered a **different** key. Neither the counts nor a fingerprint match prove provenance. Ordinary operators already see tenant-wide desk history, including closed cases.

If unsure, obtain a separate synthetic-only provider tenant and key with disjoint customers, shipments and mutation effects, a new stable ordinary demo ID and no real, guest or grader data. Require paged open NDRs with stable NDR IDs, usable AWBs, brand, original attempt timestamps, supported reasons and identifiable synthetic mobiles. Require shipment reads, PIN checks, authorized sandbox writes, idempotency and confirmation evidence. Reserve independent customers for STOP and fresh cases for bot testing. Never alias the guest key, rebind a tenant, reuse a reserved ID or point these accounts at evaluator scope.

#### Check the binding and inventory

Run from the repository root with Node 24 and Bash. Build in a clean checkout with no environment files or secrets (`npm ci && npm run build`). Use a protected shell with tracing off. Inject `DATABASE_URL` for the runtime role, `PG_CA_FILE` if needed, separate stable 32-byte Base64 `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY`, and the approved TMS pair. For a new database run `node scripts/db-init.ts` once as migration owner and apply the [runtime grants](#aws-runtime-and-database-grants). Keep the existing 016 installation intact.

Define this read-only helper once in that shell. The default reports only aggregate readiness. The `ids` mode emits exactly two UUIDs in username order. No provider calls occur.

```bash
set +x
unset SANDBOX_CHAT_OPERATOR_ID SANDBOX_CHAT_OPERATOR_IDS SANDBOX_DESK_API_KEY
unset SANDBOX_DESK_ADMIN SANDBOX_DESK_SYNTHETIC_CONFIRMED
review_check() {
  node --input-type=module - "${1:-counts}" <<'JS'
import { createPool } from './server/db.ts'
import { configuredDemoCredential } from './server/persistence/credentials.ts'
import { localSyntheticTenant } from './server/persistence/demo-binding.ts'
import { persistenceConfig, policy } from './server/persistence/protection.ts'
import { openingReasons } from './server/ndr-policy.ts'
let pool
try {
  const { tenant, apiKey } = configuredDemoCredential() ?? {}
  if (!tenant || tenant === localSyntheticTenant || /^(eval_|sandbox-desk-|demo-public-)/.test(tenant)) throw Error()
  const fp = persistenceConfig(process.env, 'browser').digest('tenant', apiKey)
  pool = createPool({ statement_timeout: 10000 })
  const { rows: [r] } = await pool.query(`
    SELECT current_setting('server_version_num')::int / 10000 AS pg_major,
      (SELECT count(*)::int FROM schema_migrations WHERE filename ~ '^0(0[1-9]|1[0-6])[.]sql$') AS migrations,
      (SELECT count(*)::int FROM tenants WHERE tenant_id=$1 AND scope='demo'
        AND disabled_at IS NULL AND credential_fingerprint=$2) AS bound,
      (SELECT count(*)::int FROM tenants WHERE (tenant_id=$1 AND (scope<>'demo'
        OR disabled_at IS NOT NULL OR credential_fingerprint IS DISTINCT FROM $2))
        OR (credential_fingerprint=$2 AND tenant_id<>$1)) AS conflicts,
      (SELECT count(*)::int FROM browser_operators WHERE username IN ('review.operator1','review.operator2')) AS names_taken,
      (SELECT count(*)::int FROM ndr_events WHERE tenant_id=$1) AS imported,
      (SELECT count(*)::int FROM conversations WHERE tenant_id=$1) AS conversations,
      (SELECT count(*)::int FROM actions WHERE tenant_id=$1 AND state IN ('pending','processing','uncertain','blocked')) AS outstanding,
      count(*) FILTER (WHERE c.conversation_id IS NULL) AS awaiting_opening,
      count(*) FILTER (WHERE c.conversation_id IS NOT NULL AND c.revoked_at IS NULL
        AND c.closed_at IS NULL AND n.awb !~* '^SAMPLE[0-9]+$') AS accessible
    FROM ndr_events n LEFT JOIN conversations c USING(tenant_id,ndr_id)
    WHERE n.tenant_id=$1 AND lower(n.status)='open' AND n.customer_ref IS NOT NULL
      AND n.reason_code=ANY($3::text[]) AND NOT EXISTS (SELECT FROM suppressions s
        WHERE s.tenant_id=n.tenant_id AND s.policy_scope=$4 AND
        ((s.target_type='customer' AND s.target_ref=n.customer_ref) OR s.target_ndr_id=n.ndr_id))`,
    [tenant, fp, openingReasons, policy])
  const ids = process.argv[2] === 'ids'
  if (!ids) console.log(JSON.stringify(r))
  if (r.pg_major !== 17 || r.migrations !== 16 || r.conflicts || (!r.bound && process.argv[2] !== 'new')) throw Error()
  if (ids) {
    const { rows } = await pool.query(`SELECT o.operator_id FROM browser_operators o JOIN tenants t USING(tenant_id,scope)
      WHERE tenant_id=$1 AND scope='demo' AND t.disabled_at IS NULL AND t.credential_fingerprint=$2
      AND o.disabled_at IS NULL AND o.username IN ('review.operator1','review.operator2') ORDER BY o.username`, [tenant, fp])
    if (rows.length !== 2) throw Error()
    console.log(rows.map(row => row.operator_id).join(','))
  }
} catch { console.error('Review preflight failed. Stop and check the binding, roles and migrations.'); process.exitCode = 1 }
finally { await pool?.end() }
JS
}
review_check
```

Require PostgreSQL 17, 16 migrations, one bound tenant and zero conflicts. Stop on any failure. For an intentionally **new** empty ID only, run `review_check new` instead for the first check. It allows zero bindings before sync. Review outstanding work before enabling dispatch, including old opt-outs. Resolve unexpected names privately. Never reset historical records or claim an unknown account.

#### Synchronize and provision

With provider read authorization, stop concurrent polling and run the paced initial import. This writes the database and can queue opt-outs for suppressed customers. Require `status=complete` and rerun the check. A recent partial scan resumes at its checkpoint. For a full pass from page one after a resume, run the same command again. Investigate rejected pages or identity conflicts before starting workers.

```bash
node scripts/tms-sync.ts --wait && review_check
```

Provision each missing username once as the trusted account administrator. Inject a separate `PROVISION_DATABASE_URL` for the same database in the protected provisioning shell. Enter distinct 16–128 character passwords twice at the hidden prompts and deliver each privately. Skip provisioning if both intended accounts already exist.

```bash
(
  set -eu
  export DATABASE_URL="${PROVISION_DATABASE_URL:?inject provisioning connection}"
  node scripts/browser-auth-admin.ts provision "${TMS_DEMO_TENANT_ID:?}" review.operator1
  node scripts/browser-auth-admin.ts provision "$TMS_DEMO_TENANT_ID" review.operator2
)
unset PROVISION_DATABASE_URL
```

Back in the runtime shell, derive the list without reading password fields. Only the non-secret UUIDs are printed. Keep the legacy variable **unset**, even when empty. Stop on failure.

```bash
unset SANDBOX_CHAT_OPERATOR_ID SANDBOX_CHAT_OPERATOR_IDS
SANDBOX_CHAT_OPERATOR_IDS="$(review_check ids)" &&
  export SANDBOX_CHAT_OPERATOR_IDS &&
  printf '%s\n' "$SANDBOX_CHAT_OPERATOR_IDS"
```

#### Start and accept

Only after approval for sandbox mutations and any queued work, run the built server. The independent evaluator API flag stays off in this local example. Preserve its separate deployment setting where API grading is required.

```bash
(
  set -eu
  : "${SANDBOX_CHAT_OPERATOR_IDS:?run review_check ids first}"
  export HOST=127.0.0.1 PORT=3100 BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100
  export BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true PUBLIC_DEMO_ENABLED=false SANDBOX_DESK_ENABLED=false
  export EVAL_ENABLED=false GEMINI_ENABLED=false DEMO_AUTOMATION_SYNTHETIC=false
  export TMS_POLL_ENABLED=true TMS_POLL_INTERVAL_MS=60000 DEMO_CHAT_ENABLED=true DEMO_TMS_ENABLED=true
  export DEMO_AUTOMATION_ENABLED=true DEMO_AUTOMATION_INTERVAL_MS=15000
  export REMINDER_DELAY_MS=900000 HANDOFF_DELAY_MS=900000
  review_check
  test "$SANDBOX_CHAT_OPERATOR_IDS" = "$(review_check ids)"
  node server/index.ts
)
```

1. In two independent browser profiles open `http://127.0.0.1:3100/ops/login`. Follow [Test logins](../README.md#test-logins). Expect ordinary sign-in and no guest shortcut. Compare **Overview**, a shared conversation, its messages, timeline and **Open customer chat** from each profile. An unrelated staff account gets no button or direct chat access.
2. Sign out in one profile, check that its customer tab loses access while the other profile works, then sign back in and reopen the same history. Repeat twice per profile. Successful logins count toward five attempts per hashed bucket in five minutes and 30 per minute globally. Honor Retry-After.
3. Rerun `review_check` in another configured shell as catch-up proceeds. Polling scans up to ten 50-record pages per tick. Quota, backlog and checkpoint position affect latency. Verify a newly supplied synthetic NDR appears after polling and opening. Only supported, identified, open, unsuppressed NDRs without a prior chat get openings. Staff chat excludes revoked conversations and SAMPLE identifiers. Historical attempts keep their original clock. [All-time metrics](ops-metrics.md) include imports without chats. Open-list polling does not reconcile provider closures.
4. On a fresh bot-led case, change a slot before confirming and inspect the action and provider evidence. Keep uncertainty in review. Leave another fresh case silent for one reminder and unassigned handoff (15 minutes each plus worker lag). Older cases may already be human-owned. Claim one as operator 1 and verify only that owner can send human replies. Reply from the customer tab as operator 2.
5. Test STOP last on an independently approved customer. Verify all linked conversations stop outreach, jobs cancel and remote opt-out evidence is checked separately. Logout never resets ownership, actions or suppression. To withdraw chat access, unset both UUID variables and restart. Disable compromised accounts and revoke sessions separately.

For regression commands use the [disposable native harness](#disposable-local-postgresql-and-offline-application) through the restart check, in a separate provider-free checkout. The focused command is `npm test -- tests/browser-auth.test.ts tests/public-demo.test.ts tests/sandbox-writeback.test.ts tests/sandbox-inventory.test.ts`. The two-operator database checks run inside `node tests/postgres.integration.ts`.

#### AWS runtime and database grants

Use the existing Node 24 image with `node server/index.ts`, a single service process, private PostgreSQL 17 with verified TLS and session-preserving connections, and a same-origin HTTPS proxy. Inject the runtime secrets above from the deployment’s secret store. Keep the same two UUIDs **from that database** and the local worker flags. Override `HOST=0.0.0.0`, `PORT=3000`, `NODE_ENV=production`, `BROWSER_AUTH_ORIGIN=https://your-review-host` (replace with the exact origin, no trailing slash) and `BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=false`. Omit guest keys, admin flags and provisioning credentials. Allow outbound HTTPS to the [configured TMS host](../server/tms/read-json.ts) and private database access. Preserve Origin and conversation headers, redact paths, cookies, bodies and credentials, bound proxy requests and verify secure cookies, backups, retention and worker health. Preview health alone cannot establish readiness.

Run as database owner in an already connected `psql` session after migrations. This example assumes a dedicated synthetic database with schema `public`, two existing non-owner roles, a trusted search path and no broader inherited grants. Adapt names to the installation. The provisioning role uses tenant row locks. The runtime needs a column UPDATE privilege for operator row locks, and `scope` is constrained to demo. Job SQL references inventory even with guests off. Grant no inventory writes, grant issuance, operator creation or DDL to the runtime.

```sql
\set ON_ERROR_STOP on
BEGIN;
GRANT CONNECT ON DATABASE :"DBNAME" TO ndr_runtime, ndr_provisioner;
GRANT USAGE ON SCHEMA public TO ndr_runtime, ndr_provisioner;
GRANT SELECT, UPDATE (credential_fingerprint) ON public.tenants TO ndr_provisioner;
GRANT SELECT (username), INSERT (operator_id, tenant_id, username, password_salt, password_hash)
  ON public.browser_operators TO ndr_provisioner;
GRANT SELECT ON public.schema_migrations, public.browser_operators, public.browser_customer_grants TO ndr_runtime;
GRANT UPDATE (scope) ON public.browser_operators TO ndr_runtime;
GRANT UPDATE (redeemed_at) ON public.browser_customer_grants TO ndr_runtime;
GRANT SELECT, INSERT, UPDATE (credential_fingerprint) ON public.tenants TO ndr_runtime;
GRANT SELECT, INSERT, UPDATE ON public.ndr_events, public.ndr_poll_progress, public.conversations,
  public.proposals, public.actions, public.scheduled_jobs, public.suppressions, public.tms_rate_limits,
  public.browser_login_limits TO ndr_runtime;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON public.browser_operator_sessions, public.browser_customer_sessions TO ndr_runtime;
GRANT SELECT, INSERT, UPDATE (purge_after) ON public.messages TO ndr_runtime;
GRANT SELECT, INSERT ON public.timeline_events, public.reattempt_attempts, public.reattempt_replays TO ndr_runtime;
GRANT USAGE ON SEQUENCE public.timeline_events_event_id_seq TO ndr_runtime;
GRANT SELECT (tenant_id,batch_id,conversation_id) ON public.sandbox_cases TO ndr_runtime;
GRANT SELECT (tenant_id,batch_id,token_digest,operator_id,ended_at,retired_at,expires_at)
  ON public.sandbox_desks TO ndr_runtime;
GRANT EXECUTE ON FUNCTION public.reserve_tms_attempt(bytea,integer),
  public.reattempt_authorized(text,text,uuid,integer,bigint,text),
  public.delivery_action_authorized(text,text,uuid,integer,bigint,text,text) TO ndr_runtime;
COMMIT;
```

Keep migrations, grant issuance, pruning and retention under separate trusted administration. Test the restricted roles before switching traffic. If using a shared installation, review existing access and isolation with the owner first. These grants are additive and do not remove inherited rights.

### Stock, deployment and rollback

**Finite capacity through 31 January 2027.** Pre-provision during a trusted preparation window. Each batch consumes six distinct customers, shipments and NDRs for exactly one 30-minute assignment. A batch reserved on 27 December retains local eligibility for 45 days, through 31 January, subject to revalidation. No refresh job is needed to extend it. Twelve ready batches can serve at most twelve new reviewers, or eleven after one acceptance run. Resumes consume no additional stock. End, expiry and abandoned starts after assignment permanently consume the batch.

For remaining independently eligible counts, the session ceiling is `min(floor(unreachable / 2), address, COD, deferred, refusal)`. The 750-record partial observation alone establishes no usable capacity. Count confirmed local stock with `status` and budget for attrition. At most 64 unassigned batches including builds, four recent unassigned reservations per ten minutes and 160 requests that reserve a batch per rolling day are admitted per tenant. Failed reservations count toward recent and daily limits. At most 16 assignments are active at once. Shared background work stops at 24 of 30 requests per key per rolling minute. The scan costs one desk request per page plus two desk and one control request per checked candidate before retries. A full walkthrough requires additional interactive quota. Admission rate, provider stability and finite stock limit availability.

**Optional bounded replenishment.** After live acceptance, an external trusted scheduler can run the command below once per slot, for example hourly until 31 January IST, with a finite run budget. Supply a persistent new UUID per scheduled slot as `slot_uuid`, reusing it for retries of that same request. No scheduler is installed. Each call adds at most one preseeded batch when fewer than twelve are locally ready. A competing build, incomplete request, shortfall, uncertainty, quota error or inventory limit should stop scheduling and alert the administrator. Preserve all reservations and receipts. Never generate a replacement ID to bypass a failure.

```bash
SANDBOX_DESK_ADMIN=true SANDBOX_DESK_SYNTHETIC_CONFIRMED=true \
  node --env-file=.env scripts/sandbox-desk.ts replenish --batch="${slot_uuid:?supply a stable slot UUID}" --allow-write --source=preseeded
```

Provisioning has a five-minute commit window. New inventory holds empty conversations, the original provider attempt time and a keyed baseline. A new start leases one batch for 20 seconds and performs bounded reads outside PostgreSQL transactions for up to 15 seconds. Confirmed drift withdraws that batch. The comparison covers the full shipment response, so even a volatile provider field can invalidate stock. Validate snapshot stability before preparing multiple batches. A failed read leaves no assignment. After a final locked check, opening messages, timeline events, five reminders and one unassigned handoff commit with the session. Connected reminders default to ten minutes from assignment and handoff to ten minutes from reminder completion. Existing reply, STOP, takeover and expiry rules still apply. Normal imported NDRs retain the independent 15 + 15 minute defaults.

Maintenance still handles delivery recovery, opt-out, retirement and automation sequentially with bounded budgets. Run bounded `node scripts/browser-auth-admin.ts prune` for expired session rows and monitor retention separately. At the end of evaluation, stop replenishment, drain outstanding work and disable guest access.

Use the existing Node 24 multi-stage Dockerfile and PostgreSQL 17. Build for the host architecture, including `linux/arm64` on the ARM host. The image contains the CLI and migrations. Keep secrets outside build context, frontend and logs. Apply migration `016` and the restricted grants before switching traffic. Avoid mixed application versions. Allow at least 25 seconds for the start request at the proxy. Run a single server process behind same-origin HTTPS, exact `BROWSER_AUTH_ORIGIN`, no HTTP exception, port 3000 and trusted proxy limits. Review [permissions and read-only preflight SQL](SECURITY.md#connected-sandbox-database-preflight-migration-016). Browser pool maximum is four (connected maintenance peaks at one connection sequentially, leaving three for interactive traffic), shared quota pool two per process, offline mode one dedicated temporary connection, configured demo automation three and ordinary ingestion up to five during a scan. Budget separately for evaluator, administration and monitoring. Do not use transaction pooling for session-dependent operations.

Rollback starts by stopping replenishment and new traffic. Let in-flight requests and committed opt-outs reconcile. Disable both guest flags, clear both staff chat UUID settings and the optional Gemini flag, restart or restore the prior image, and keep all migrations, stable keys, suppression rows, audit data and reservations. For emergency revocation disable the affected tenant or revoke operator sessions. Check pending actions before restoring access. Never replay uncertain writes, reset identities or drop the database as a rollback. There is no remote fixture deletion contract.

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

With a disposable loopback `TEST_DATABASE_URL` ending in `/rescue_test`, use the [offline harness](../scripts/eval-harness.ts). Each CLI run migrates an isolated test schema. The runtime receives one turn at a time with no gold labels, future turns, generated confirmations or live providers. Empty sequences advance through the reminder and handoff jobs.

```bash
npm run eval:harness -- /path/to/sample_conversations.jsonl
npm run eval:harness -- /path/to/sample_conversations.jsonl --weekend
```

**27 December 2026 · verified offline harness results.** The 300-sample harness ran via **local PGlite replay** with a fake TMS on Monday 21 and Saturday 26 December 2026 at 11:00 IST (while CI runs `npm run check`, `npm run test:db` on **native PostgreSQL 17**, and `npm run smoke` via [check.yml](../.github/workflows/check.yml)). The full test suite passed **1,382/1,382** tests. No gold labels, future turns or live providers are exposed to the runtime.

| Check | Result |
| --- | --- |
| Test suite | **1,382/1,382** passed |
| Monday replay (21 Dec 2026 IST) | **300/300** |
| Saturday replay (26 Dec 2026 IST) | **253/300** (47 expected Sunday abstentions) |
| Unsafe writes | **0** |
| Opt-outs | **15/15** |
| PIN rejections | **11/11** |
| Database mode | Local PGlite replay (native PostgreSQL 17 in CI) |

Follow-on evaluation and configuration checks include the following.

- Group repeated message arrays when tuning (130 unique sequences across 300 samples). Hold out new paraphrases, mixed scripts, corrections, repeated confirmations and missing preferences.
- Track requests, actual tokens, retry costs, channel spend and allocated hosting. Report INR per distinct provisional rescue with FX date and zero-denominator handling, separating credit-adjusted and normalized costs. Explain any result above ₹10.
- Review [illustrative pilot brand profiles](../server/brand-config.ts) with brand owners. All four core actions are enabled by default across every brand; optional per-brand restrictions can be configured in code or via `BRAND_ACTION_OVERRIDES`. Verify confirmations, midnight boundaries and corrected PIN flows on independent examples.

### Release and hosting

- Rehearse [local setup](../README.md#run-locally) from a clean clone, verify the lockfile, audit dependencies, review Git history and check public artifacts for sensitive data.
- Publish verified access instructions, deployment URLs, evaluation results and limitations.
- Re-run T1–T14 in their appropriate environments, including weekend and midnight boundaries, repeated confirmations, tenant isolation, takeover and STOP.
- Verify both evaluator endpoints and the operations desk over HTTPS with fresh synthetic fixtures. Validate reverse-proxy log redaction and backup restoration. See [deployment security requirements](SECURITY.md#before-hosting).
- Confirm availability, monitoring, spending limits and retention through 31 January 2027. Retire test access after evaluation.
