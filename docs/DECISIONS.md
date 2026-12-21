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
