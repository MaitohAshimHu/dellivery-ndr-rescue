# Security and privacy

This document covers application security controls; deployment-level controls are listed under [Before hosting](#before-hosting).
Report sensitive findings privately to the repository owner. Use synthetic examples and omit credentials, customer data and session identifiers.

## Browser authentication

```mermaid
flowchart TD
  C["Single-use customer grant"] --> X["Atomic exchange"]
  X --> K["Customer cookie"]
  K --> U["One bound demo conversation"]
  O["Operator credentials"] --> L["Rate-limited login"]
  L --> B["Operator cookie"]
  B --> D["Session-bound demo tenant"]
  D --> A["Inbox, takeover and replies"]
  D --> M["Aggregate metrics only"]
  E["Evaluator start with supplied TMS key"] --> T["Separate evaluator tenant"]
  T --> G["Expiring conversation grant"]
  R["Opaque continuation token"] --> G
  G --> V["Evaluator conversation only"]
```

| Access | Scope | Lifetime |
| --- | --- | --- |
| Operator | Enabled account in one bound demo tenant | 8 hours |
| Customer grant | One exchange for a specific conversation | 5 minutes |
| Customer session | One demo conversation | 2 hours |

**Operator access.** Provision accounts through the administration CLI. PostgreSQL stores a salted scrypt verifier. Login uses generic errors and rate limits. Disabling an account and revoking its sessions removes access. Revoke outstanding grants and sessions before re-enabling a suspended tenant if earlier access must remain withdrawn.

**Customer access.** A trusted issuer must verify the recipient before sharing a code. The [customer API](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/customer-api.md) describes local synthetic issuance and separate hosted reviewer access. Exchange consumes the grant atomically. Keep codes out of URLs, logs and screenshots.

**Session changes.** The server validates authorization on each protected request. Logout revokes the session. Cross-tab operator notifications carry only a change signal. The desk discards old state and checks the server again. A blocked notification channel can delay detection in another tab. A 401 clears the desk.

The customer UI binds requests to the open conversation using `X-Customer-Conversation`. A mismatch stops the bound request. The UI discards stale drafts, history and late responses. Session authorization remains mandatory even for legacy requests that omit the header.

## Tenant isolation

- Operator reads and writes derive tenant and operator identity from the session. Foreign and evaluator conversations return 404. Takeover and replies recheck authorization after acquiring the tenant lock.
- Demo dispatch requires explicit enablement and a matching server-side tenant credential. Evaluator requests use separate tenant bindings and encrypted, expiring credentials. Missing authorization cannot fall back to another scope.
- The [metrics endpoint](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/ops-metrics.md) revalidates the session in a read-only transaction. It returns aggregate demo data with `Cache-Control: no-store` and makes no provider calls.

### Public demo

`PUBLIC_DEMO_ENABLED` defaults to false. With valid browser configuration and literal `true`, the operator login offers [Offline verification](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/README.md#test-logins) to `/demo/ops` and six isolated customer tabs at `/demo/chat/:uuid`. Only `POST /api/demo/start` with an empty JSON object creates or resumes an exercise. It accepts no identity or shipment selector. GET requests cannot provision access. `GET /api/demo/config` reports availability even when disabled.

The server chooses a random tenant, six conversation UUIDs, operator identity and 32-byte opaque cookie. HTTPS uses `__Host-ndr_demo` with Secure, HttpOnly, SameSite=Strict and Path=/, without Domain. The existing explicit loopback exception uses `ndr_demo`. The ordinary cookies and administrative grants are independent. Protect guest cookies, query strings, headers and bodies from logging just as for normal browser sessions.

`GET /api/demo/session` restores the workspace. Desk requests and `POST /api/demo/end` require the cookie and the first case UUID in `X-Customer-Conversation` as a workspace consistency check. Customer tabs send their own case UUID in `X-Review-Case` and `X-Customer-Conversation`. The legacy `/demo/chat` tab without a selector can only target the first case. The UUID is a public selector. It confers no access by itself.

The server checks the cookie digest, selected temporary session, expiry, tenant and keyed workspace fingerprint on every protected request. A separate customer token derived from the cookie and case UUID stays server-side. Its digest selects the matching temporary session in the shared customer history and mutation checks. The desk derives its operator and tenant from the session. No tab changes a global customer selection. Writes require the configured Origin and bounded JSON. No guest login or grant issuer exists.

One dedicated PostgreSQL connection per process creates empty temporary tables from the installed schema. Its search path then contains only `pg_temp` and `pg_catalog`. It copies checks, indexes, defaults and identities, installs the proposal update guard and prohibits all action and scheduled job rows. Temporary tables have no foreign keys into durable data. Permanent constraints, triggers, quotas and suppressions remain intact. The reserved reviewer name and generated `demo-public-<UUIDv4>` names deny provider access. Names never grant access. Guest turns receive no provider clients or interpreter. Local STOP remains available during takeover and after message limits.

**Database requirements.** Use one application process and a direct or session-preserving connection to PostgreSQL 17 with migrations through `016`. The role needs database TEMPORARY, schema USAGE, EXECUTE on `guard_proposal()` and table-level SELECT for `CREATE TEMP TABLE ... LIKE` on `tenants`, `ndr_events`, `conversations`, `messages`, `proposals`, `timeline_events`, `suppressions`, `browser_customer_sessions`, `actions` and `scheduled_jobs`. The guest path needs no write access to those permanent tables. Check the role separately from the supervised reviewer preflight. Transaction pooling and routing between independent application processes cannot preserve guest state.

**Bounds per process.** Up to 16 active exercises, 24 new exercises per rolling minute and 24 concurrent ordinary requests. Two additional slots can validate typed withdrawals, leaving two further slots for direct STOP and End, with a hard ceiling of 28. The reserve bounds admission to the serialized connection. A queued request can still time out during a database outage. All six cases share a budget of 20 ordinary write attempts per 60-second window and 120 over the workspace lifetime across both roles. End and STOP are exempt from the write budget. Limits ignore forwarded IP headers. A busy response can be retried after a minute. These bounds protect storage but cannot guarantee availability under abuse. Rate-limit starts and bound concurrent requests at the trusted proxy. Keep STOP and End review reachable. Redact review case paths, headers and cookies. Verify that the proxy preserves Origin and both binding headers.

Expiry is fixed at 30 minutes. End deletes only the exercise's temporary rows. Expiry blocks access immediately, with cleanup on provisioning and periodic cleanup and vacuum at roughly one-minute intervals. Connection loss and process restart discard all exercises. Guest data stays outside ordinary metrics, pilot replay and cost reporting.

### Connected sandbox boundary

Anonymous access requires `SANDBOX_DESK_ENABLED=true`, offline mode disabled, a dedicated `SANDBOX_DESK_API_KEY` and verified unassigned cases. Use a separate synthetic-only sandbox credential controlled by the administrator. Never reuse an evaluator, verifier, personal or imported key. The server rejects equality with configured control and verification keys. The CLI and new workspace admission require an empty, complete 200 result with the independent control `TMS_API_KEY` for each AWB. This negative check complements administrative confirmation of tenant independence. It cannot prove the provider isolates all customers.

For provider-preseeded data the administrator must explicitly attest to an authorized, independently isolated synthetic tenant via `SANDBOX_DESK_SYNTHETIC_CONFIRMED=true`, in addition to `SANDBOX_DESK_ADMIN=true` and `--source=preseeded`. Neither CLI flag belongs on the public server. Do not rely on distinct keys or similar-looking seeded data as evidence of independent mutations. Stop on cross-key overlap or uncertain control results. The browser cannot select a provisioning source, send a fixture request or name an AWB for admission. Only the [aggregate diagnostic](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/verification.md#authorized-connected-acceptance) should be shared. Retain the receipt and all reservations privately.

The reserved `sandbox-desk-` namespace uses a key-derived tenant ID and the existing tenant credential fingerprint. Normal ingestion, staff provisioning and customer grant exchange cannot target it. A dedicated `__Host-ndr_sandbox` cookie follows the same origin, session and tab checks as offline exercises. A serial tenant lock protects allocation. Six unique shipment, NDR and customer bindings must still match. Any previous customer in this inventory, including a suppressed customer, prevents reuse. Foreign identifiers cannot expand desk access. STOP takes effect locally before remote work. A previously committed opt-out can finish after access ends. Existing marker and evidence rules govern uncertain writes.

Use **only** a verified synthetic tenant for [persistent operator access](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/verification.md#authorized-access-to-every-eligible-sandbox-conversation). Set `SANDBOX_CHAT_OPERATOR_IDS` to distinct comma-separated UUIDs without spaces, or keep `SANDBOX_CHAT_OPERATOR_ID` for one UUID. Blank (`""`) values are treated as unset; setting both variables to non-empty values, duplicates ignoring case or any malformed entry disable staff chat. This additional privilege authorizes each listed, signed-in operator to act as the customer for all eligible cases under the matching `TMS_DEMO_TENANT_ID` and `TMS_API_KEY`. Other staff, guests, evaluator tokens and customer cookies cannot use it. Enabling this for a tenant containing actual customer data would be unsafe. Customer-level STOP may affect several cases in that tenant. Use a separately isolated fixture for opt-out acceptance. Unset both variables and restart to disable the privilege. Revoke operator sessions on suspected exposure.

Guest admission has the same 24 ordinary and four reserve slots in connected mode. At ordinary saturation (`24` in-flight requests), the typed-withdrawal emergency path checks for a syntactically valid guest session cookie before consuming a reserve slot or parsing the message body; full server-side authorization still runs before any customer operation. The server allows at most 24 new allocations per minute per process (valid workspace resumes do not consume allocation capacity, while empty-inventory, full-capacity, invalid and failed non-resume start attempts remain capped at 24 per minute), 16 active assignments per tenant, 20 ordinary write attempts per minute and 120 over a 30-minute assignment. Without an in-memory credential cache, verifying an arbitrary syntactically valid `previous` cookie requires a database read; `start()` runs that read-only lookup outside `lockTenant`, reserves failed-start slots synchronously before awaiting, and bounds post-saturation resume checks separately at 12 per minute (0 tenant locks) so invalid-cookie floods cannot saturate PostgreSQL. (Trade-off: during a sustained invalid-cookie flood, `POST /api/demo/start` may return 429 once the 12/min post-saturation check allowance is exhausted, while `GET /api/demo/session` remains available for active tabs.) STOP and End bypass write counts. A trusted proxy should limit starts and oversized or slow requests, preserve Origin and binding headers, redact paths, queries, headers, bodies and cookies, and keep emergency capacity available. Guest credentials must never appear in URLs, browser storage or logs.

Provisioning reserves all six identities and stores empty conversations. New, complete stock has a 45-day maximum lifetime. A tenant-bound HMAC binds each batch to its ordered NDR and customer records, control credential and canonical shipment snapshots. Only the digest persists for the shipment snapshots. Existing unsealed reservations do not gain this lifetime. A 20-second check lease fences concurrent validation. The web server rechecks all six with background quota outside database transactions, then repeats eligibility and lease checks under the tenant lock. Confirmed drift ends the reservation. Uncertain reads do not authorize access. No provider write occurs during admission. A lost response after assignment can consume stock permanently.

Assignment saves the six opening messages and the first human handoff, preserving provider attempt times for historical SLA calculations. Reminder jobs are scheduled atomically during workspace assignment relative to the assignment timestamp, using dedicated `SANDBOX_DESK_REMINDER_DELAY_MS` (default `600000` ms / 10 min) and `SANDBOX_DESK_HANDOFF_DELAY_MS` (default `600000` ms / 10 min) so both transitions fit inside the 30-minute assignment with at least 60 seconds of scheduling/completion headroom without altering normal imported NDR timing (15 min + 15 min). Connected sandbox timing is validated only when connected mode or its administrative CLI is active, so a malformed sandbox-only value never disables ordinary browser authentication. Assignment re-anchors both `pending` and any pre-assignment `leased` reminder rows atomically, invalidating stale lease authority and restoring `attempt_count`. Unassigned live batches are skipped by `claimNextJob()` and released back to `pending` by `completeJob()` rather than permanently cancelled as stale. `completeJob()` also rechecks active, unexpired desk assignment on the final completion update and before handoff/takeover writes. Customer reply, STOP, human takeover, closure, revocation and legitimately expired or retired assignments continue to cancel reminders.

Connected sandbox maintenance (`startSandboxMaintenance()`) runs delivery recovery/opt-out dispatch (opt-out first with a reserved sub-budget for recovery, sequentially per target), bounded desk retirement and automation ticks sequentially with sub-budgets, keeping peak maintenance demand at 1 connection from the browser pool (`max: 4`). Tenant binding verification and job claims propagate remaining deadlines via `budgetedTransaction()` (checkout, locks, `statement_timeout`, `lock_timeout`, and PostgreSQL 17 `transaction_timeout`, with safe connection cleanup and late-rejection absorption). One failing maintenance step does not suppress the remaining steps, and shutdown aborts the active maintenance signal and awaits bounded cleanup.

The migration role needs schema DDL and trigger creation on `actions`. The provisioner requires the existing ingestion, conversation, timeline, proposal, job and quota permissions and insert/update access to inventory. Runtime requires ordinary browser/turn, maintenance and quota access, read access to both inventory tables, `UPDATE` on `sandbox_desks` and access to sequences and trigger dependencies. Do not grant inventory creation to the web role. Review grants and run under the actual restricted role before enabling access. Retain identity digests, suppressions and audit evidence across restarts. Expiry denies access synchronously. Scheduled cleanup closes ordinary abandoned chats and leaves uncertain work for review.

### Connected sandbox database preflight (migration 016)

Migration 016 requires ownership of `sandbox_desks` or equivalent role membership for ALTER TABLE. With the intended migration role after 015, check the following result is true. Run the role checks below after migration. On rollback keep both nullable columns and the migration ledger, disable connected admission and preserve all old and new reservations. Never copy seals to legacy rows.

```sql
SELECT pg_has_role(current_user, relowner, 'USAGE') AS can_alter
FROM pg_class WHERE oid='sandbox_desks'::regclass;
```

The provisioner additionally needs SELECT on `inventory_seal`, `check_until`, `retired_at` and NDR `attempted_at`, and UPDATE on `inventory_seal`. The runtime additionally needs SELECT on both new columns and the NDR fields below, plus UPDATE on `check_until`. Keep runtime UPDATE on the seal and provisioner UPDATE on the lease denied. Runtime uses its ordinary message and timeline inserts and takeover permissions for the new assignment transaction.

Run these read-only queries separately as each intended database role (`migration`, `provisioner`, and `runtime`) with its normal database and search path. Do not grant `INSERT`, `DELETE`, `TRUNCATE`, or forbidden column-level `UPDATE`/`INSERT` privileges on `sandbox_desks` or `sandbox_cases` to the public web runtime. Because `guard_sandbox_assignment()` and `reserve_tms_attempt(bytea,integer)` execute with caller privileges (`SECURITY INVOKER`, not `SECURITY DEFINER`), the calling roles need `EXECUTE` on those functions and column privileges on every table/column they access. Use `has_any_column_privilege` whenever an entire `INSERT` or `UPDATE` operation must be denied, because `has_table_privilege` misses column-level grants.

**Migration role** (applying `db/015.sql`):

```sql
SELECT check_name, allowed FROM (VALUES
  ('schema_usage', has_schema_privilege(current_schema(), 'USAGE')),
  ('schema_create', has_schema_privilege(current_schema(), 'CREATE')),
  ('tenants_references', to_regclass('tenants') IS NOT NULL AND has_table_privilege('tenants', 'REFERENCES')),
  ('conversations_references', to_regclass('conversations') IS NOT NULL AND has_table_privilege('conversations', 'REFERENCES')),
  ('actions_trigger', to_regclass('actions') IS NOT NULL AND has_table_privilege('actions', 'TRIGGER')),
  ('guard_sandbox_assignment_exec', to_regprocedure('guard_sandbox_assignment()') IS NOT NULL
    AND has_function_privilege('guard_sandbox_assignment()', 'EXECUTE')),
  ('guard_sandbox_assignment_invoker', EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef
  ))
) AS checks(check_name, allowed)
ORDER BY check_name;
```

Expect all 7 rows `true` (run `guard_sandbox_assignment_exec` and `guard_sandbox_assignment_invoker` after `015.sql` is applied). Membership in the `actions` owner role is not required when `TRIGGER` privilege is granted.

**Administrative provisioner and verifier role** (`scripts/sandbox-desk.ts`, including shared quota coordination via `postgresLimiter` / `reserve_tms_attempt` and narrowed `loadReattempt` reads):

```sql
WITH required_cols(rel, op, cols) AS (VALUES
  ('sandbox_desks','SELECT','tenant_id batch_id created_at ready_at token_digest ended_at retired_at inventory_seal check_until'),
  ('sandbox_desks','INSERT','tenant_id batch_id'),
  ('sandbox_desks','UPDATE','ready_at inventory_seal'),
  ('sandbox_cases','SELECT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
  ('sandbox_cases','INSERT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
  ('tenants','SELECT','tenant_id scope disabled_at credential_fingerprint'),
  ('tenants','INSERT','tenant_id scope credential_fingerprint'),
  ('tenants','UPDATE','credential_fingerprint'),
  ('ndr_events','SELECT','tenant_id ndr_id awb reason_code status brand preferred_language customer_ref attempted_at'),
  ('ndr_events','INSERT','tenant_id ndr_id awb reason_code attempted_at brand status preferred_language'),
  ('ndr_events','UPDATE','brand status preferred_language customer_ref'),
  ('conversations','SELECT','tenant_id scope conversation_id ndr_id language version action_version state owner owner_ref current_proposal_version next_message_seq closed_at close_reason revoked_at credential_expires_at session_expires_at last_inbound_at'),
  ('conversations','INSERT','tenant_id scope conversation_id ndr_id language'),
  ('conversations','UPDATE','next_message_seq version updated_at language last_inbound_at owner owner_ref action_version state'),
  ('messages','SELECT','tenant_id conversation_id sequence_no actor content_ciphertext'),
  ('messages','INSERT','tenant_id conversation_id sequence_no actor content_ciphertext proposal_version language'),
  ('timeline_events','INSERT','tenant_id ndr_id conversation_id event_type actor proposal_version action_id'),
  ('suppressions','SELECT','suppression_id tenant_id policy_scope target_type target_ref target_ndr_id created_at ack_reserved_at'),
  ('proposals','SELECT','tenant_id conversation_id status'),
  ('proposals','UPDATE','status'),
  ('scheduled_jobs','SELECT','tenant_id conversation_id state'),
  ('scheduled_jobs','UPDATE','state cancel_reason lease_token lease_expires_at completed_at'),
  ('actions','SELECT','tenant_id ndr_id conversation_id action_id kind state outcome_code evidence_source dispatch_started_at payload_version proposal_version address_wire delivery_wire expected_version idempotency_key payload_ciphertext attempt_count result_message_seq'),
  ('actions','UPDATE','state lease_token lease_expires_at outcome_code updated_at completed_at'),
  ('browser_customer_sessions','SELECT','conversation_id'),
  ('browser_customer_grants','SELECT','conversation_id'),
  ('tms_rate_limits','SELECT','quota_ref attempt_times cooldown_until_ms'),
  ('tms_rate_limits','INSERT','quota_ref cooldown_until_ms'),
  ('tms_rate_limits','UPDATE','attempt_times cooldown_until_ms updated_at')
),
functions(sig) AS (VALUES
  ('reserve_tms_attempt(bytea,integer)')
),
forbidden_cols(rel, op, cols) AS (VALUES
  ('sandbox_desks','INSERT','created_at ready_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at inventory_seal check_until'),
  ('sandbox_desks','UPDATE','tenant_id batch_id created_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at check_until')
),
forbidden_any(rel, op) AS (VALUES
  ('sandbox_cases','UPDATE')
),
forbidden_table(rel, op) AS (VALUES
  ('sandbox_desks','DELETE'),
  ('sandbox_desks','TRUNCATE'),
  ('sandbox_cases','DELETE'),
  ('sandbox_cases','TRUNCATE')
)
SELECT rel AS object, op, 'required' AS kind, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  ELSE (SELECT bool_and(has_column_privilege(rel, col, op))
        FROM unnest(string_to_array(cols, ' ')) AS col)
  END AS allowed
FROM required_cols
UNION ALL
SELECT sig AS object, 'EXECUTE' AS op, 'required' AS kind,
  CASE WHEN to_regprocedure(sig) IS NULL THEN false
       ELSE has_function_privilege(sig, 'EXECUTE') END AS allowed
FROM functions
UNION ALL
SELECT rel AS object, op || '_forbidden_cols' AS op, 'must_deny' AS kind, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  ELSE (SELECT bool_and(NOT has_column_privilege(rel, col, op))
        FROM unnest(string_to_array(cols, ' ')) AS col)
  END AS allowed
FROM forbidden_cols
UNION ALL
SELECT rel AS object, op AS op, 'must_deny' AS kind,
  CASE WHEN to_regclass(rel) IS NULL THEN false
       ELSE NOT has_any_column_privilege(rel, op) END AS allowed
FROM forbidden_any
UNION ALL
SELECT rel AS object, op AS op, 'must_deny' AS kind,
  CASE WHEN to_regclass(rel) IS NULL THEN false
       ELSE NOT has_table_privilege(rel, op) END AS allowed
FROM forbidden_table
ORDER BY kind DESC, object, op;
```

Expect all 30 `required` rows and all 7 `must_deny` rows `true`.

**Public web runtime role** (connected desk routes, trigger execution, quota coordination, and maintenance):

```sql
WITH required_cols(rel, op, cols) AS (VALUES
  ('sandbox_desks','SELECT','tenant_id batch_id created_at ready_at token_digest operator_id expires_at ended_at retired_at writes recent reset_at inventory_seal check_until'),
  ('sandbox_desks','UPDATE','token_digest operator_id expires_at ended_at retired_at writes recent reset_at check_until'),
  ('sandbox_cases','SELECT','tenant_id batch_id position ndr_id conversation_id awb customer_ref'),
  ('ndr_events','SELECT','tenant_id ndr_id awb customer_ref status attempted_at reason_code preferred_language brand'),
  ('browser_customer_sessions','SELECT','tenant_id conversation_id revoked_at expires_at'),
  ('browser_customer_sessions','INSERT','token_digest tenant_id conversation_id expires_at'),
  ('browser_customer_sessions','UPDATE','revoked_at'),
  ('scheduled_jobs','SELECT','tenant_id conversation_id job_id kind state expected_version due_at lease_token lease_expires_at attempt_count completed_at'),
  ('scheduled_jobs','INSERT','tenant_id conversation_id job_id kind expected_version due_at'),
  ('scheduled_jobs','UPDATE','state due_at lease_token lease_expires_at attempt_count completed_at cancel_reason'),
  ('tms_rate_limits','SELECT','quota_ref attempt_times cooldown_until_ms'),
  ('tms_rate_limits','INSERT','quota_ref cooldown_until_ms'),
  ('tms_rate_limits','UPDATE','attempt_times cooldown_until_ms updated_at')
),
functions(sig) AS (VALUES
  ('guard_sandbox_assignment()'),
  ('reserve_tms_attempt(bytea,integer)')
),
forbidden_cols(rel, op, cols) AS (VALUES
  ('sandbox_desks','UPDATE','tenant_id batch_id created_at ready_at inventory_seal')
),
forbidden_any(rel, op) AS (VALUES
  ('sandbox_desks','INSERT'),
  ('sandbox_cases','INSERT'),
  ('sandbox_cases','UPDATE')
),
forbidden_table(rel, op) AS (VALUES
  ('sandbox_desks','DELETE'),
  ('sandbox_desks','TRUNCATE'),
  ('sandbox_cases','DELETE'),
  ('sandbox_cases','TRUNCATE')
)
SELECT rel AS object, op, 'required' AS kind, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  ELSE (SELECT bool_and(has_column_privilege(rel, col, op))
        FROM unnest(string_to_array(cols, ' ')) AS col)
  END AS allowed
FROM required_cols
UNION ALL
SELECT sig AS object, 'EXECUTE' AS op, 'required' AS kind,
  CASE WHEN to_regprocedure(sig) IS NULL THEN false
       ELSE has_function_privilege(sig, 'EXECUTE') END AS allowed
FROM functions
UNION ALL
SELECT 'guard_sandbox_assignment()' AS object, 'SECURITY_INVOKER' AS op, 'required' AS kind,
  EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('guard_sandbox_assignment()') AND NOT prosecdef) AS allowed
UNION ALL
SELECT rel AS object, op || '_forbidden_cols' AS op, 'must_deny' AS kind, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  ELSE (SELECT bool_and(NOT has_column_privilege(rel, col, op))
        FROM unnest(string_to_array(cols, ' ')) AS col)
  END AS allowed
FROM forbidden_cols
UNION ALL
SELECT rel AS object, op AS op, 'must_deny' AS kind,
  CASE WHEN to_regclass(rel) IS NULL THEN false
       ELSE NOT has_any_column_privilege(rel, op) END AS allowed
FROM forbidden_any
UNION ALL
SELECT rel AS object, op AS op, 'must_deny' AS kind,
  CASE WHEN to_regclass(rel) IS NULL THEN false
       ELSE NOT has_table_privilege(rel, op) END AS allowed
FROM forbidden_table
ORDER BY kind DESC, object, op;
```

Expect all 16 `required` rows and all 8 `must_deny` rows `true`. The runtime also retains its existing ordinary browser, conversation, action, suppression, timeline and quota permissions listed below. These checks are read-only and do not modify permissions; stop and review with the database owner if any row is `false`. Row-level security policies, read-only replicas, or column/trigger restrictions can still block execution.

### Hosted reviewer boundary

Only a trusted container administrator may use the [reviewer CLI](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/customer-api.md#hosted-synthetic-reviewer-access). Access to the application container and its environment is privileged. Never delegate shell access to a reviewer. The opt-in is a guard against mistakes. The browser has no grant issuer.

The reserved demo tenant uses the keyed digest of two separately encoded components, a versioned purpose and the fixed name. A normal demo key has one component. Neither a configured demo credential nor a direct import or shipment lookup may select that name. The poller uses the same ingestion check. Configured automation, opt-out, retries and recovery require a valid binding. Evaluator routes derive their own tenant and recover only evaluator credentials. Reviewer turns exclude inference, PIN lookup and writes even with remote clients configured for another tenant. STOP closes and suppresses locally without queuing a remote opt-out. Seed creates no reminder jobs.

The issuer checks the full eight-case inventory, keyed conversation ID, original encrypted greeting and absence of live access inside the tenant and conversation locks used for issuance. Only the digest persists in PostgreSQL. The short-lived plaintext file is a bearer secret. A customer sees one case. The dedicated operator can see **all eight**, so limit that account to an authorized demonstrator and use synthetic text only.

### Reviewer database preflight

Run this read-only query as the intended administrative process role with its normal database and search path. It checks the four CLI operations and the existing operator provisioner, including columns referenced by shared takeover and cancellation statements even when no action exists. PostgreSQL row locking on `ndr_events` requires UPDATE permission on at least one column. The CLI never changes an existing NDR. Identity generation for timeline events requires no explicit sequence grant on PostgreSQL 17.

```sql
WITH required(rel, op, cols) AS (VALUES
  ('tenants','SELECT','tenant_id scope disabled_at credential_fingerprint'),
  ('tenants','INSERT','tenant_id scope credential_fingerprint'),
  ('tenants','UPDATE','disabled_at'),
  ('ndr_events','SELECT','tenant_id ndr_id awb reason_code status brand preferred_language customer_ref'),
  ('ndr_events','INSERT','tenant_id ndr_id awb reason_code attempted_at brand status preferred_language customer_ref'),
  ('ndr_events','LOCK',''),
  ('conversations','SELECT','tenant_id scope conversation_id ndr_id language version action_version state owner owner_ref current_proposal_version next_message_seq closed_at close_reason revoked_at credential_expires_at session_expires_at last_inbound_at'),
  ('conversations','INSERT','tenant_id scope conversation_id ndr_id language'),
  ('conversations','UPDATE','next_message_seq version updated_at language last_inbound_at owner owner_ref action_version state'),
  ('messages','SELECT','tenant_id conversation_id sequence_no actor proposal_version content_ciphertext'),
  ('messages','INSERT','tenant_id conversation_id sequence_no actor content_ciphertext proposal_version language'),
  ('timeline_events','INSERT','tenant_id ndr_id conversation_id event_type actor proposal_version action_id'),
  ('suppressions','SELECT','tenant_id policy_scope target_type target_ref target_ndr_id'),
  ('scheduled_jobs','SELECT','tenant_id conversation_id state'),
  ('scheduled_jobs','UPDATE','state cancel_reason lease_token lease_expires_at completed_at'),
  ('proposals','SELECT','tenant_id conversation_id status'),
  ('proposals','UPDATE','status'),
  ('actions','SELECT','tenant_id conversation_id address_wire delivery_wire state dispatch_started_at payload_version action_id proposal_version'),
  ('actions','UPDATE','state lease_token lease_expires_at outcome_code updated_at completed_at'),
  ('browser_operators','SELECT','tenant_id disabled_at username'),
  ('browser_operators','INSERT','operator_id tenant_id username password_salt password_hash'),
  ('browser_operators','UPDATE','disabled_at'),
  ('browser_operator_sessions','SELECT','tenant_id revoked_at'),
  ('browser_operator_sessions','UPDATE','revoked_at'),
  ('browser_customer_sessions','SELECT','tenant_id conversation_id revoked_at expires_at'),
  ('browser_customer_sessions','UPDATE','revoked_at'),
  ('browser_customer_grants','SELECT','tenant_id conversation_id token_digest redeemed_at revoked_at expires_at'),
  ('browser_customer_grants','INSERT','token_digest tenant_id conversation_id expires_at'),
  ('browser_customer_grants','UPDATE','revoked_at')
)
SELECT rel, op, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  WHEN op='LOCK' THEN has_any_column_privilege(rel,'UPDATE')
  ELSE (SELECT bool_and(has_column_privilege(rel,col,op))
        FROM unnest(string_to_array(cols,' ')) AS col)
  END AS allowed
FROM required ORDER BY rel, op;
```

Expect 29 true rows. Stop on a missing relation, false result or error and review the specific operation with the database owner. This check assumes the normal connection and schema access. Row policies, read-only replicas, nonstandard triggers and local restrictions can still prevent execution. The CLI needs no schema creation, DELETE, TRUNCATE or privilege administration.

The running application still needs its existing browser permissions. In addition to the operations above, browser use reads timeline events, inserts operator and customer sessions and proposals, redeems grants, updates message retention, and reads, inserts and updates login limits and suppressions. No changes to provider privileges are required.

## Data handling

| Boundary | Control |
| --- | --- |
| Storage | Record-bound AES-256-GCM protects credentials, messages, proposals and immutable action bodies. Keyed references support identity matching. |
| Keys | Keep `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` independent, stable and server-only. Plan recovery before rotation. |
| Browser | Render messages as text. Keep transcripts in memory. Customer history excludes internal identities and omits expired content. |
| Optional Gemini inference | Only allowlisted scheduling categories, relative offsets and intent cues leave the server. Customer text, identifiers, contact information, PINs and history stay out of prompts. Hints select reviewed clarification or information templates only. |
| TMS | Use the fixed sandbox origin, reject redirects and validate provider responses. |
| Diagnostics | Use allowlisted events, counts and error classes. Keep secrets, addresses, customer text and shipment identifiers out of diagnostic output. |

## Input validation

Strict Zod object schemas reject unexpected fields and enforce media types and size bounds at every HTTP boundary.

- **Evaluator routes:** Require `application/json`, maximum 64 KiB body, AWB 1–128 characters (no leading/trailing whitespace), API key 1–4,096 characters and message text 1–8,192 characters.
- **Browser customer routes:** Maximum 4 KiB JSON body, ordinary message text 1–2,000 characters, STOP text 1–1,024 characters matching the STOP check, pagination limits 1–100 and strict cursor syntax. Unknown, duplicate or conflicting query parameters return HTTP 400.
- **Operations routes:** Reject query parameters on `GET /api/ops/metrics` with HTTP 400. Operator replies and templates cap text at 2,000 characters and run policy checks before dispatch.
- **Outbound responses:** Render transcripts as plain text in React without HTML injection. Validate TMS responses and reject HTTP redirects from the fixed sandbox origin.

## Preventing incorrect delivery changes

1. Validate the current proposal, ownership, eligibility, suppression and action-specific confirmation under lock. Recheck scheduling in IST and PIN serviceability where applicable.
2. Persist the immutable request and idempotency key before dispatch. Revalidate authorization before sending.
3. Require action-specific evidence before reporting success. A lost response or HTTP error never authorizes a replay. Reconcile uncertain outcomes or send them for review.

See [dispatch and recovery](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/ARCHITECTURE.md#dispatch-retries-and-uncertainty) for the write lifecycle. A payment link does not establish settlement.

**STOP and takeover.** Explicit opt-out commits local suppression and cancels queued outreach before remote synchronization. A provider failure cannot restore permission. Human takeover pauses automation. Free-form operator replies cannot authorize shipment changes. Pattern checks can miss unusual wording, so reviewed templates and operator training remain important.

**Reminders.** The opt-in worker checks tenant binding and conversation eligibility before completing work. Persisting a reminder makes it available in web chat; external WhatsApp/SMS delivery and read receipts are outside scope.

## Before hosting

- Configure an exact HTTPS `BROWSER_AUTH_ORIGIN`, restrict backend access to the proxy and preserve Origin. Verify secure, HTTP-only, same-site cookies and request limits. Reserve loopback HTTP for local use.
- Redact API query strings, including AWB searches, and evaluator continuation paths. Exclude credentials, cookies, request bodies and response headers containing session data from logs and traces.
- Test proxy rate limits, credential revocation and privacy sentinels. Review dependencies and repository history before release.
- Schedule retention cleanup, define backup lifetimes and test restoration. Preserve evidence needed to reconcile uncertain actions.

## Scope and external boundaries

- Pattern checks on free-form operator replies complement reviewed templates and operator training rather than replacing them.
- Web reminders establish availability in chat; external WhatsApp/SMS delivery receipts and read acknowledgements are outside scope.
- Upstream TMS owns payment settlement, physical delivery, physical return and refund completion, and long-term idempotency-key retention.
- General inbound customer messages do not carry a per-submission idempotency key, so identical repeated submissions create separate entries.
- Hosted HTTPS termination, reverse-proxy log redaction, scheduled retention cleanup and backup restoration belong to the deployment environment.

See the [acceptance test matrix](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/verification.md#acceptance-test-matrix) and [pending evaluation and release checks](https://github.com/MaitohAshimHu/dellivery-ndr-rescue/blob/main/docs/verification.md#pending-evaluation-and-release-checks).
