# Safety and release review

The preview accepts only a date and an allowed slot. The following controls must be verified as the pilot expands. Use synthetic evidence and disclose sensitive problems privately.

| Risk | Required evidence |
|---|---|
| Leaked credentials or PII | No raw phone, address, name, AWB, key or message in model inputs, logs, exception pages, analytics, traces or CI uploads. Capture a synthetic sentinel test before enabling a provider. |
| Tenant confusion | Separate demo from evaluator traffic. Check every lookup and write against a tenant. Use opaque conversation IDs, expiring protected key references, a fixed sandbox host and no forwarded credentials across redirects. |
| Untrusted input | Validate body types and size, use parameterized SQL, render chat as text and restrict model output to recognized intents. Require authorization on ops actions and protect browser sessions. |
| Wrong business action | Confirm the latest exact proposal. Apply PIN, IST, ownership, brand and suppression checks in code. Replay duplicate and delayed writes with one saved key. |
| Unwanted contact | Enforce STOP on customer, ops, reminder and delayed reply paths. Cancel queued outreach immediately. |
| Provider or DB failure | Keep remote certificate checks on. Handle deadlines and unknown writes without false success. Escalate if safe processing fails. |
| Dependency risk | Commit the lockfile. Review npm audit and dependency alerts for the versions actually installed. Retest after patches. |
| Public repository | Review the staged patch and full history, including prior secret exposure. Revoke leaked credentials promptly. Never serve the development server publicly. |

Use tests T1–T14 in [PLAN.md](PLAN.md). Keep public reports free of private data and unresolved reproduction details.

## Persistence boundary · Day 2, Commit 6

Keep `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` in server-only configuration.
Each holds 32 independent random bytes encoded in canonical Base64. Share them
across trusted instances. Loss or replacement requires a recovery plan for
existing records, quota identities, suppression references and continuations.
The v1 envelope authenticates purpose and record identity with the tenant,
a fresh 12-byte nonce and 16-byte GCM tag. Purpose-specific subkeys separate
credential, message, proposal and action content. HMAC domains separate lookup
tokens, customer and shipment references, tenant binding and shared quota.

Treat continuation IDs as bearer secrets. Redact evaluator request paths and
headers in future HTTP and proxy logging. Restrict access to decrypted chat,
action bodies and credential recovery to authorized server code. A validated
provider phone is normalized locally into a keyed reference. Missing, masked
or ambiguous identities block proactive automation. Local suppression applies
before any provider synchronization. The first explicit STOP can reserve
one acknowledgment if policy allows. Repeated requests cannot reserve another.
Treat the reservation as permission only. No delivery is recorded. The first
STOP is stored as an encrypted canonical message. Its timeline contains only
allowlisted event fields. An NDR-level acknowledgment reservation follows
the suppression when a trusted identifier becomes available.

A blocked opt-out can resume with an existing, authenticated grant for the
same evaluator tenant, including one attached to a closed conversation.
Recheck grant expiry and revocation independently from chat access. Missing
authorization has no dispatch marker. Once dispatch is possible, retain
evidence and prohibit replay without authoritative reconciliation.

Only trusted server logic may classify a pending-action follow-up as
unrelated. Keep this control outside public inputs and model outputs.
When cooldown publication fails, retain the provider interval and safe error
category. Do not log connection strings, database exceptions or quota keys.
Uncommitted delays cannot protect other processes during an outage.

The evaluation settings in README allow inactivity through 31 January 2027.
Every read enforces applicable grant and message deadlines independently of
cleanup. Revocation removes credential ciphertext and the lookup digest,
closes open chats and cancels outreach. The persistence maintenance method
`purgeExpired()` closes expired chats, removes expired credentials, clears
message bodies past their closure-based deadline and reclaims idle quota
rows after cooldown. A shorter session lifetime does not extend or shorten
the underlying credential grant. Scheduling maintenance remains an operations
task. Preserve action evidence for pending, blocked and uncertain work. Define terminal
payload deletion, backup retention and shorter production lifetimes before
real customer rollout.
