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
