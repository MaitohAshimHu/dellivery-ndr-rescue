# Customer conversation API and chat UI

The browser backend and mobile-first React interface at `/chat` serve one demo conversation. They enforce atomic bound logout, handle natural-language scheduling phrases in the shared deterministic parser, distinguish unassigned (`waiting`) from assigned (`human`) handoffs without exposing operator identity, and support headless Chromium verification via `scripts/customer-browser-verify.mjs`. Provider execution and deployment checks follow the [acceptance runbooks](verification.md#phase-03c-and-04d-runbook).

## Session and history

Exchange a privately delivered grant with same-origin `POST /api/customer/auth/exchange` and JSON `{"grant":"<one-time grant>"}`. Success is HTTP 200 with `{"conversation_id":"<uuid>"}` and the HttpOnly customer cookie. A grant expires after five minutes and can be exchanged once. The cookie session lasts up to two hours. `GET /api/customer/auth/session` still checks for an active conversation. `POST /api/customer/auth/logout` accepts `{}`, revokes the cookie session, and returns HTTP 204. When the client supplies `X-Customer-Conversation: <uuid>`, logout validates the header identically to history and turn routes, checks and revokes atomically with `FOR UPDATE OF s` on `browser_customer_sessions`, returns HTTP 409 `{"error":"conversation_changed"}` without revoking or clearing the cookie if the cookie belongs to a different live session (including ordinarily closed or suppressed sessions), and preserves legacy unbound behavior when the header is omitted.

`GET /api/customer/messages` uses only the customer cookie to select the tenant and demo conversation. For an empty client, use a recent-page request without a binding to restore the view after reload, including after ordinary closure. After exchange or bootstrap, pin the returned UUID in memory. Send `X-Customer-Conversation: <uuid>` with every subsequent history, message, and STOP request. The header is a consistency check against the resolved conversation. A valid session for a different conversation yields HTTP 409 `{"error":"conversation_changed"}` without shipment or message data. The same conversation keeps the same UUID when re-exchanged. The old cookie is revoked when exchanged as the previous session.

| History request | Page selected |
| --- | --- |
| `GET /api/customer/messages?limit=50` | Most recent visible messages, returned oldest to newest. |
| `GET /api/customer/messages?before_seq=10&limit=25` | Nearest visible messages strictly before sequence 10, returned oldest to newest. |
| `GET /api/customer/messages?after_seq=9&limit=25` | Next visible messages strictly after sequence 9, returned oldest to newest. |

Limits are 1–100, default 50. Every cursor requires the binding header. Cursors accept decimal positive PostgreSQL bigint strings up to `9223372036854775807`. Conflicting cursors, duplicate or unknown query keys, malformed values, and invalid bindings return HTTP 400 `{"error":"invalid_input"}`. The visible sequence can have gaps. Use decimal strings or `BigInt` to compare or order them. Reserve `oldest_seq` for the older-page cursor and `newest_seq` for the incremental cursor. In recent and older pages, `has_older` reports more rows in the older direction and `has_more` is false. On incremental pages, `has_more` reports more newer rows and `has_older` is false. Both cursor fields are null on an empty page. An empty poll keeps the previously observed newest sequence.

Synthetic HTTP 200 example:

```json
{
  "conversation_id": "11111111-1111-4111-8111-111111111111",
  "shipment": { "awb": "AWBDEMO001" },
  "language": "en",
  "state": "awaiting_confirmation",
  "support": "automated",
  "can_send": true,
  "messages": [
    {
      "sequence": "9",
      "sender": "customer",
      "created_at": "2026-12-25T12:00:00.000Z",
      "text": null,
      "retention": "expired"
    },
    {
      "sequence": "10",
      "sender": "assistant",
      "created_at": "2026-12-25T12:00:01.000Z",
      "text": "Please confirm 26 December morning (IST).",
      "retention": "available"
    }
  ],
  "has_older": true,
  "has_more": false,
  "oldest_seq": "9",
  "newest_seq": "10"
}
```

- `shipment` contains only `awb`. `language` uses current then preferred language (`en`, `hinglish`, `hi`, `ta`, or null).
- `state` is `open`, `awaiting_confirmation`, `processing` (including review), or `closed`. Use the stored receipt text for the outcome. `closed` alone conveys no successful booking.
- `support` is `automated` for bot ownership with deterministic chat enabled, `waiting` for an unassigned human handoff (`owner='human'`, unassigned), `human` for an assigned human operator (`owner='human'`, assigned, without exposing operator identity), `unavailable` for bot ownership with chat disabled, or null after closure. `can_send` describes ordinary message eligibility at read time. A later write rechecks eligibility and a successful turn can be silent.
- `sender` is `customer`, `assistant`, or `human`. Render `text` as plain text. A purged or expired item keeps its sequence, sender and UTC timestamp with `text: null, retention: "expired"`. Unreadable stored content uses `"unavailable"`. Confirmation text can contain the customer's own submitted details.
- Empty polls still report current state and ownership. History excludes system entries, internal notes and operator identities, shipment contact/address fields, proposal/action IDs, provider evidence, credential fields and encryption metadata. It only reads the database and decrypts the selected visible page.
- A persisted browser reminder appears once as an `assistant` message with an ordinary sequence and is available through `after_seq`. A queued reminder produces no history entry. Reading a page does not record customer acknowledgement. A silence handoff updates `support` to `waiting` even on an empty page. When enabled, an opt-in PostgreSQL-only worker executes opening catch-up, reminders and handoffs automatically (`DEMO_AUTOMATION_ENABLED=true` with `DEMO_CHAT_ENABLED=true`; defaults remain `900000 ms` each, while accelerated local demos typically use `30000 ms` and `DEMO_AUTOMATION_INTERVAL_MS=2000`). External WhatsApp/SMS transport is outside scope.

A valid, identified session can read a closed conversation's retained transcript, including the receipt persisted by verified settlement. Missing, expired, logged-out or revoked sessions, disabled or unbound tenants, revoked conversations, and suppressed customers or shipments receive HTTP 401 `{"error":"unauthorized"}`. STOP remains available to an otherwise valid session after ordinary closure and during human takeover. A successful STOP returns 204 and history becomes unavailable. Repeated STOP keeps the existing 204 behavior. Browser API responses carry `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Database failures surface as HTTP 503 `{"error":"unavailable"}`.

## Send and reconcile

Use `POST /api/customer/messages` with `{"text":"Tomorrow morning"}` or `POST /api/customer/stop` with `{"text":"STOP"}`. Include the binding header, the customer cookie, exact configured Origin, and `Content-Type: application/json`. Older write clients can omit the header. A bound ordinary write against a closed conversation returns 401. Older automated clients can still retrieve supported duplicate receipts through POST. Business action replay and evidence checks remain in the shared conversation service.

| Response | How the client should reconcile |
| --- | --- |
| `200 {"messages":[{"text":"…"}]}` or `200 {"messages":[]}` | Poll with the pinned binding to obtain canonical message sequences and current state. A silent turn can still have saved the incoming message. |
| `204` | Poll after an ordinary human-owned send. After explicit STOP, clear the cached transcript and draft and show local opt-out confirmation. |
| `401 unauthorized` or `409 conversation_changed` | Abort in-flight work and clear the active view. Start an explicit fresh session view. Never carry a draft into a replacement conversation. |
| `403 origin_denied` | Check the client origin configuration. |
| `409 human_ownership_required` or `409 conflict` | Reconcile using bound history and present the current conversation before any further send. |
| `429 rate_limit` | Honor `Retry-After` when present. Back off reads and reconcile before any manual resend. |
| `502 provider`, `503 unavailable`, `504 timeout`, or lost response | Mark delivery uncertain and reconcile with bound history. A message or action may already have been persisted. |

Send one request at a time per view. Record the pre-send newest sequence, fetch newer history after the attempt, and use the visible customer entries and current conversation state to resolve uncertainty where possible. A matching text is only a hint when repeated messages are possible. Always require a deliberate resend after fresh reconciliation. Identical text sent twice can create two incoming messages. A future exact-once submission contract would need a per-submission key and atomic deduplication with the inbound append.

Poll the database-backed route while visible, with backoff and at most one poll per view in flight. Drain `has_more` before waiting for the next interval. Keep separate in-memory state for older and incremental requests. Discard responses from superseded view generations or with a different conversation binding. Refresh the recent page on closure, clear sensitive state on 401, mismatch and logout, and keep all grants and transcripts out of persistent browser storage. A blank view may fetch an unbound recent page after explicit reset.

## Independent reviewer access

Follow [Test logins](../README.md#test-logins) for the operations-first review. Each **Open customer chat** link opens a separately bound customer tab at `/demo/chat/:uuid`. Refresh preserves that case within its workspace. The tab uses `/api/demo/customer/messages` and `/api/demo/customer/stop` with the [guest cookie and case checks](SECURITY.md#public-demo). The UUID cannot authorize a request. A stopped case loses chat access. Other cases remain available. End review or expiry invalidates every view. Normal grant exchange and operator login remain separate.

A customer can ask why an attempt failed or where the shipment is. The reply explains the recorded reason and the limits on tracking. To request a human, type `agent` during automated browser chat. When eligible, this queues the conversation and retires any outstanding proposal. It does not guarantee an operator response time.

The login page labels preprovisioned connected access **Hackathon evaluation**. **Offline verification** keeps samples isolated from providers. A guest start never accepts shipment or tenant input. A `503` can indicate missing or exhausted stock. See [provisioning and acceptance](verification.md#phase-03c-and-04d-runbook).

An authorized regular sandbox operator opens `/ops/sandbox-chat/:uuid`. The tab sends `X-Customer-Conversation` with the selected UUID to `GET /api/ops/sandbox-chat/messages`, `POST /api/ops/sandbox-chat/messages` and `POST /api/ops/sandbox-chat/stop`. The API requires the original operator cookie, explicit operator authorization, the enabled configured tenant, its exact credential fingerprint and an identified supported open NDR. The normal customer cookie and the guest cookie have no authority there. History can show the receipt after ordinary closure. Signing out revokes access. A new tab neither sets the normal customer cookie nor opens a new conversation.

The customer UI echoes an outbound message immediately and holds the matching assistant reply until 2.4 seconds from send. Authoritative history and cursors advance through polls and the POST refresh. Slow responses display when available. STOP, errors, takeover and human replies clear the delay. History, openings and API processing have no typing delay.

## Local synthetic access

Use Node 24 and PostgreSQL 17 tools on `PATH`. Run from the root of a checkout without local environment files, in a Bash terminal. Start with an empty, disposable cluster. The commands use ports 55432 (database) and 3100 (HTTP).

```bash
(
  set -e
  umask 077
  demo_pg=$(mktemp -d /tmp/ndr-db-XXXXXXXX)
  grant_files=()
  demo_server=
  cleanup_demo() {
    if [ -n "$demo_server" ]; then
      kill "$demo_server" 2>/dev/null || true
      wait "$demo_server" 2>/dev/null || true
    fi
    for grant_file in "${grant_files[@]}"; do
      rm -f -- "$grant_file"
      rmdir -- "$(dirname -- "$grant_file")" 2>/dev/null || true
    done
    pg_ctl -D "$demo_pg/data" -m fast stop >/dev/null 2>&1 || true
    rm -rf -- "$demo_pg"
  }
  trap cleanup_demo EXIT
  trap 'exit 130' INT
  initdb -D "$demo_pg/data" -U ndr_demo --auth=trust --locale=C --encoding=UTF8
  pg_ctl -D "$demo_pg/data" -l "$demo_pg/postgres.log" \
    -o "-h 127.0.0.1 -p 55432 -k $demo_pg -c timezone=UTC" -w start
  createdb -h 127.0.0.1 -p 55432 -U ndr_demo rescue_demo_20a

  unset PG_CA_FILE PGOPTIONS TMS_API_KEY TMS_DEMO_TENANT_ID GEMINI_API_KEY
  export DATABASE_URL=postgresql://ndr_demo@127.0.0.1:55432/rescue_demo_20a
  export IDENTITY_HMAC_KEY="$(node -p 'require("node:crypto").randomBytes(32).toString("base64")')"
  export DATA_ENCRYPTION_KEY="$(node -p 'require("node:crypto").randomBytes(32).toString("base64")')"
  export NODE_ENV=development HOST=127.0.0.1 PORT=3100
  export BROWSER_AUTH_ORIGIN=http://127.0.0.1:3100 BROWSER_AUTH_ALLOW_LOOPBACK_HTTP=true
  export DEMO_SEED_ALLOW_SYNTHETIC=true DEMO_CHAT_ENABLED=true
  export DEMO_TMS_ENABLED=false EVAL_ENABLED=false TMS_POLL_ENABLED=false

  npm ci --include=dev
  node scripts/db-init.ts
  node scripts/ops-demo-seed.ts --allow-local-demo
  npm run build
  node server/index.ts &
  demo_server=$!
  while read -r -p 'Synthetic case (001 or 005, blank to stop): ' demo_case && [ -n "$demo_case" ]; do
    if grant_file=$(node scripts/customer-demo-grant.ts --allow-local-demo "--case=$demo_case"); then
      grant_files+=("$grant_file")
      printf 'Private grant file: %s\n' "$grant_file"
    fi
  done
)
```

The seeder reports 32 synthetic cases on a fresh database. Case `001` is an open bot-owned conversation, and `005` is a human handoff. The CLI verifies the default seed tenant's fingerprint and the fixture's NDR, AWB and customer reference under the existing grant transaction locks. It requires local HTTP browser configuration, a numeric loopback database in the `rescue_demo*` or `rescue_test*` family, and explicit synthetic opt-in. It refuses production/evaluator/remote-demo settings, unverifiable fixtures, disabled or unbound tenants, and closed, revoked or suppressed conversations. It writes the grant to a 0600 file in a 0700 temporary directory and outputs the path alone.

Open `http://127.0.0.1:3100/chat` (or `http://127.0.0.1:5173/chat` under `npm run dev` with `BROWSER_AUTH_ORIGIN=http://127.0.0.1:5173`). Use a private local editor to read the designated file and paste its single line into the customer access code form within five minutes. The input clears immediately upon submit; delete the file after exchange. Keep the value out of URLs, terminal transcripts, browser storage and diagnostic reports. Enter the case number again if the grant is lost or expires. Enter a blank line or press Ctrl-C to stop the server and delete this disposable cluster and the grant files. Production delivery still requires verified recipients and a trusted private delivery channel.

## Hosted synthetic reviewer access

Use this procedure only for a supervised synthetic demonstration. The [local scripts](#local-synthetic-access) remain restricted to disposable databases. The reviewer account never selects imported sandbox or evaluator shipments. A grant gives access to a web chat only. There is no external delivery channel, provider lookup, booking, payment, return or real customer contact.

### Prepare the desk

Use a reviewed application image containing `scripts/hosted-reviewer.ts` and `scripts/hosted-reviewer-store.ts`, with migrations through `016`. Check [database permissions](SECURITY.md#reviewer-database-preflight) first. The service name `app`, SSH alias `review-host` and directory `/path/to/compose-project` below are placeholders for your approved deployment. Run administration from the application working directory as the container's normal non-root user.

| Setting | Requirement |
| --- | --- |
| `HOSTED_REVIEWER_ADMIN_ENABLED` | Unset by default. Set to `true` only for the CLI process. Each operation also requires `--allow-hosted-reviewer`. |
| `DATABASE_URL`, `PG_CA_FILE` | Use the application's verified TLS database connection. The CA file must be readable if configured. Otherwise the system trust chain must validate the certificate. Plain local connections are refused. |
| `IDENTITY_HMAC_KEY`, `DATA_ENCRYPTION_KEY` | Use the same stable, independent 32-byte keys in padded Base64 as the application. Never put their values in commands. |
| `BROWSER_AUTH_ORIGIN` | One exact HTTPS origin without a trailing slash. Leave `BROWSER_AUTH_ALLOW_LOOPBACK_HTTP` off. |
| `DEMO_CHAT_ENABLED` | Defaults off. The running browser service needs `true` for deterministic bot turns. Human-owned chat and STOP remain available independently. |
| `TMS_DEMO_TENANT_ID`, `TMS_API_KEY` | Unneeded for reviewers. Never configure the reserved name as the TMS tenant. Keep any imported tenant's own settings separate. |
| `DEMO_TMS_ENABLED`, `DEMO_AUTOMATION_ENABLED`, `TMS_POLL_ENABLED`, `EVAL_ENABLED`, `GEMINI_ENABLED` | Default off. No changes are needed for this demonstration. Keep local-only seed and synthetic automation options off. |

From the authorized host's Compose project, run the following once. Confirm `enabled` before provisioning. Use the two hidden prompts for a unique 16–128 character password. Keep the operator account with the demonstrator.

```bash
docker compose exec -T -e HOSTED_REVIEWER_ADMIN_ENABLED=true app node scripts/hosted-reviewer.ts seed --allow-hosted-reviewer
docker compose exec -T -e HOSTED_REVIEWER_ADMIN_ENABLED=true app node scripts/hosted-reviewer.ts status --allow-hosted-reviewer
docker compose exec app node scripts/browser-auth-admin.ts provision demo-reviewer-synthetic reviewer.operator
```

Seed creates the tenant, eight synthetic NDRs, encrypted openings and timeline events in one transaction. Retrying validates the existing set without changing messages, ownership, closure or STOP. If a command is interrupted, check status and retry seed only on the intended database. If provisioning alone failed, verify the account name and retry provisioning only. An existing incomplete or conflicting set is refused. Stop and have the owner verify the target, key continuity and provenance. Never fix a conflict by rebinding, resetting, deleting or importing into this tenant.

| Case | Exercise |
| --- | --- |
| `001`–`004` | Scheduling in English, Hinglish, Hindi and Tamil respectively |
| `005` | Waiting for an operator to take over |
| `006` | STOP and permanent local suppression |
| `007` | Address correction request with changes unavailable |
| `008` | COD and prepaid discussion without a payment link |

### Transfer one code privately

Assign each case to one verified reviewer for the demonstration. Keep the assignment outside the application. Never recycle a used case. Only an unassigned, untouched original opening with no active grant or session is eligible. Granting does not require a restart. An unredeemed lost grant expires after five minutes. Retry only for the same person if the conversation is still untouched. A customer session lasts up to two hours.

Use the following **on the trusted local workstation** with Bash, an authenticated SSH alias and a previously verified host key. Use an unrecorded channel, disable tracing, clipboard history and screen sharing, and exclude request bodies and cookies from logs. The remote `grant` operation writes a new 0600 file under a private 0700 directory and prints only the path. SSH carries the contents directly into an exclusive local file. Replace the placeholders and choose one case before running the complete block. Never run the streaming step separately.

```bash
(
  set +x
  set -euo pipefail
  umask 077
  local_dir=$(mktemp -d /tmp/reviewer-transfer-XXXXXX)
  trap 'rm -f -- "$local_dir/grant"; rmdir -- "$local_dir"' EXIT
  set -C
  ssh -T -o StrictHostKeyChecking=yes review-host 'bash -se' > "$local_dir/grant" <<'REMOTE'
set +x
set -euo pipefail
cd /path/to/compose-project
path=$(docker compose exec -T -e HOSTED_REVIEWER_ADMIN_ENABLED=true app node scripts/hosted-reviewer.ts grant --allow-hosted-reviewer --case=001 </dev/null)
[[ $path =~ ^/tmp/ndr-reviewer-[a-zA-Z0-9]{6}/grant$ ]]
cleanup() {
  docker compose exec -T app rm -f -- "$path" </dev/null
  docker compose exec -T app rmdir -- "${path%/grant}" </dev/null
}
trap cleanup EXIT
docker compose exec -T app cat -- "$path" </dev/null
REMOTE
  [[ $(wc -c < "$local_dir/grant") -eq 44 ]]
  LC_ALL=C grep -Eq '^[A-Za-z0-9_-]{43}$' "$local_dir/grant"
  printf 'Private local file %s\n' "$local_dir/grant"
  read -r -p 'Press Enter immediately after exchange to remove the file. ' </dev/tty
)
```

At the verified HTTPS origin open `/chat` in a separate browser profile. Use a private local editor without backups or sync to paste the one line into the access form, then clear the clipboard, close the editor and press Enter immediately. Never send or save the value in a URL, argument, message, ticket, terminal or screenshot. Use only invented details in chat. If transfer is interrupted, verify removal of both temporary files. Remove only the specific grant file and its empty directory. If custody is uncertain, disable the desk immediately. A failed file write triggers revocation and cleanup. A crash or lost database connection can still leave an unredeemed grant until expiry.

### Retire the desk

After the [browser checks](verification.md#synthetic-reviewer-acceptance), retire the entire reviewer tenant and confirm `disabled`. Sign out of both roles first unless you are testing revocation of live sessions. This is permanent. There is no reset operation.

```bash
docker compose exec -T -e HOSTED_REVIEWER_ADMIN_ENABLED=true app node scripts/hosted-reviewer.ts disable --allow-hosted-reviewer
docker compose exec -T -e HOSTED_REVIEWER_ADMIN_ENABLED=true app node scripts/hosted-reviewer.ts status --allow-hosted-reviewer
```

Repeated disable is safe. It revokes grants and both kinds of session, disables reviewer operators and the tenant, and cancels pending, leased or review jobs. It preserves conversation history and suppressions. Remove any remaining private files separately.

## Customer chat interface (`/chat`)

- **Entry & access:** `/chat` is allowlisted in `shared/ops.ts` for both Vite dev and production serving; `/chat/*` subpaths return HTTP 404. Grants, conversation IDs and customer details never enter the URL or persistent browser storage (`localStorage`, `sessionStorage`, `IndexedDB`).
- **Bootstrap & binding:** A fresh `/chat` load performs one unbound `GET /api/customer/messages` so active and ordinarily closed conversations both restore. After exchange or bootstrap, the view pins `conversation_id` in memory and sends `X-Customer-Conversation` on every history, poll, pagination, send, STOP and logout call. HTTP `401` or `409 conversation_changed` aborts in-flight work, invalidates pending callbacks, wipes transcript/draft/cursors/binding, stops polling, and never calls logout automatically.
- **Polling & history:** Uses `3 s` active / `10 s` idle visibility-aware polling with exponential backoff, `Retry-After` respect, bounded `has_more` catch-up (max 10 pages per tick), separate `before_seq` pagination that preserves scroll position and never overwrites newer `state`/`support`/`can_send`, BigInt sequence ordering/deduplication, neutral retention placeholders (`expired`, `unavailable`), plain-text rendering only, IST timestamps, English/Hinglish/Hindi/Tamil UI copy driven by trusted `language` context, and one recent-page refresh on closure so verified receipts remain visible before stopping polling.
- **Composer & STOP:** Supports Enter to send, Shift+Enter for newline, IME composition guards, `2,000`-character and `4 KiB` UTF-8 JSON byte validation, single-flight sends, canonical `GET` reconciliation after `200`/`204` (never double-appending POST rows), and conservative uncertain-send reconciliation after `502`/`503`/`504`/network/malformed responses (preserving the draft without blind write retries). The `Stop messages` button calls `POST /api/customer/stop` with the pinned binding (available during human takeover, unavailable replies and ordinary closure), clears local state only after server confirmation, and shows a local non-chat acknowledgement screen.
- **Browser verification harness:** Run `TEST_DATABASE_URL=postgresql://<user>@127.0.0.1:<port>/rescue_test node scripts/customer-browser-verify.mjs --keep-screenshots` against a built `dist/` and a disposable PostgreSQL 17 `rescue_test` database with installed Chromium. It creates an isolated schema, exercises separate customer/operator browser contexts plus shared-cookie stale tabs across 18 core scenarios, stale-tab and session regressions, natural-language scheduling questions and unassigned-to-assigned polling transitions across 7 viewports (`320×568`–`1920×1080`), verifies XSS safety, storage hygiene and zero overflow, and writes synthetic PNG screenshots only to a private temp directory outside the repository.
- **Automatic opening and restart harness:** Run from `repo/`: `TEST_DATABASE_URL=postgresql://<user>@127.0.0.1:<port>/rescue_test node scripts/demo-restart-verify.mjs` against a disposable PostgreSQL 17 server (with `CREATEDB`) and installed Chromium to verify real `server/index.ts` automatic opening (`scripts/demo-unopened-seed.ts` + `--case=auto-001..004`), reminder polling, `SIGTERM` restart without duplicates, silence handoff, operator claim, early reply, STOP, early takeover and zero provider requests.
- **Scope and boundaries:** General inbound writes do not carry a per-submission idempotency key, so identical customer text submitted twice creates separate entries. External WhatsApp/SMS transport (with delivery/read receipts), upstream payment settlement and delivery completion, and deployment-level HTTPS and reverse-proxy log redaction are outside the chat API contract.
