# Decisions

Record only choices with a consequence. Add a date, rationale, trade-off and revisit condition when one changes.

| 21 Dec 2026 | Why | Revisit when |
|---|---|---|
| Node 24, strict TypeScript, React, Vite, Hono and Zod | A single language and deployable process. Node runs erasable server TypeScript directly. Type checking runs separately. | A library needs transpilation or hosting requires another runtime. |
| Plain CSS for the preview | The first interaction needs a single stylesheet and no component setup. | Multiple console views need common components. |
| PostgreSQL with pg and SQL | The tenant and event primary key is visible in db/001.sql. Action constraints and job leases will use the same DB. | Measured queue load merits a separate worker. |
| One typed flow for chat and evaluator | Parsing is separate from permission, confirmation and write-back. Use an external model only after safe local preprocessing. | Measured misses justify a more complex flow. |
| Poll with reconciliation | The kickoff reports dropped webhook events. Budget by API key, share between background and interactive requests. | Webhooks improve latency while polling remains the fallback. |
| Working assumption for STOP | Immediately suppress outreach, issue opt-out, allow at most the brief acknowledgement expected by sample labels, then silence. | Organizer guidance clarifies whether to return an empty reply on the initial STOP. |

| 22 Dec 2026 | Why | Revisit when |
|---|---|---|
| Bound read request inputs to 128 AWB and 4096 credential characters | Limit query and header size before a request. Preserve exact AWB spelling and case, including leading zeroes. The local limits may reject larger provider values. | Sanitized provider contract evidence establishes different limits or field types. |
| Preserve validated Retry-After intervals in the reader and both manual tools | Share the parsing rules and report only the numeric interval. A caller must compare seconds with its remaining budget before scheduling a retry, since shortening the interval could retry too early. | The action or ingestion retry scheduler is implemented. |
| Limit each read to 2 MiB of bytes delivered by fetch | Budget 32 KiB per record for 50 records plus 448 KiB for envelope and variation. Count the stream independently of Content-Length. Cancel overflow and classify it with invalid UTF-8 and JSON as malformed_response. Transport errors remain unavailable. | Sanitized page sizes or provider limits become available. |
| Share exact AWB validation and typed filtered-result checks | Accept bounded strings with internal spaces and punctuation. Reject C0, DEL, C1, edge whitespace and lossy encoding. Preserve leading zeroes and reject numbers. Presence alone cannot verify a filter. | Provider documents the grammar or filtered envelope. |

| 23 Dec 2026 | Why | Revisit when |
|---|---|---|
| Atomic in-process rolling admission by HMAC-SHA256 credential fingerprint | Count every attempt against 30 per 60 seconds. Background admission stops at 24 total attempts to reserve six interactive slots. Use monotonic time, expire idle state on access and defer new credentials at the 4,096-window cap. Track up to 4,096 additional expired windows awaiting headers or serving a late cooldown so one delayed 429 stays scoped to its credential. Unsettled requests can retain capacity when both tables fill. Process restart loses quota and cooldown state. Separate processes use independent budgets. | Add PostgreSQL-backed coordination with a stable protected fingerprint, shared time source and atomic reservation and cooldown transactions. |
| Read retries use a single elapsed deadline | Up to three total attempts with exponentially increasing jitter from a 300 ms base. Convert the caller deadline once, cap each attempt at four seconds and consume the budget during admission, sleep and body reads. Cancel waits and requests on abort. Apply the elapsed cutoff to all response types while retaining any provider cooldown. HTTP 429 shares a cooldown across the credential and preserves validated intervals, with jittered backoff for absent metadata. Terminal classifications and schema failures end the read. | Hosted turn budget and live provider failure behavior are verified. |
| Manual diagnostics share admission with application reads | Keep a single attempt per diagnostic GET to make the observed failure meaningful. Apply the same four-second attempt cap, using a five-second total sample budget and four seconds for the typed verifier lookup. Each CLI invocation is a separate process. | Persistent coordination is implemented. |
| Ordered SQL migrations with a PostgreSQL session lock | Reuse idempotent 001 for legacy installations. Record each numbered SQL file in the same transaction as its changes. | The deployment requires a migration service or transaction pooling. |
| Serialize demo scans per tenant and commit one page at a time | A dedicated session holds an advisory lock across reads. Page writes and the resume cursor commit together. Revisit page 1 on completion or after one hour to recover shifts. Replay keeps the normal cursor. | Confirm provider pagination or observe scans too large to finish within the restart interval. |

| 23 Dec 2026 | Why | Revisit when |
|---|---|---|
| Return rate-limit source and known delay from read admission | Distinguish actual provider cooldowns, local capacity and unavailable attribution. Preserve a direct validated Retry-After or an enforced admission interval. Omit unknown delays. | Shared PostgreSQL admission and provider contract verification. |
| Opt-in paced CLI with a one-hour elapsed budget | Release the tenant advisory lock and database session before waiting on a rate limit. Reload the durable cursor after reacquisition and count pages across the invocation. Keep replay and dry-run cursors local. The background poller skips ticks during its last known cooldown. | Measured scan duration or cross-process rate-limit coordination. |
