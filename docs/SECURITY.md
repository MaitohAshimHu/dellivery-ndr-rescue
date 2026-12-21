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
