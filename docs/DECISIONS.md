# Engineering decisions

## How do we avoid a second booking after a timeout?

The TMS may have accepted the request before the connection failed. Persist the request bytes, idempotency key and dispatch state before sending. Check evidence before reporting success. Restrict replay to the one eligible reattempt path. Blind retries risk duplicate instructions; preserving uncertain cases for review costs operator time but keeps courier instructions safe.

## Who can authorize a change?

Local policy validates the latest confirmed proposal against its shipment, tenant, owner, suppression state and current delivery constraints. A correction invalidates the old confirmation. Optional Gemini hints can prompt a clarification rather than invoking mutations directly. This limits language flexibility in exchange for reproducible business decisions.

## Why check the PIN twice?

Serviceability can change between presenting an address and confirming it. Recheck before dispatch and retain valid fields if the PIN needs correction. Trusting the earlier lookup saves one read but risks sending an unserviceable instruction; the extra read shares the provider quota budget.

## How do demo and evaluator access differ?

The operator session selects the demo tenant. Customer grants bind to one conversation. Evaluator continuations use a separate scope and expiring credential. Sharing one auth scope would reduce provisioning work but risk mixing evaluator traffic into the operations desk. See [security controls](SECURITY.md).

## Why reserve a separate reviewer tenant?

The local seed and grant tools deliberately reject hosted use. Issuing access against an imported shipment would expose its history and could authorize a provider action. A CLI creates eight fixed cases atomically under a separate keyed binding. Only an untouched opening is eligible for a new code. The reserved name is excluded from ingestion, provider credentials and inference. STOP stays local. Existing session, takeover and metric rules still apply. Retirement is permanent, so the desk trades fixture reuse for isolation without adding another public authentication path.

## How can people try actual sandbox actions?

A provisioned operator explicitly authorized by UUID can test every eligible conversation in the configured synthetic sandbox. A guest can claim only a complete, fresh, server-prepared assignment. We keep the scopes separate because the imported tenant can contain unrelated histories and because STOP suppresses other shipments for the same customer. The guest key must be distinct. We reject repeated customer identities even across retired batches. A provider that always returns the same identity cannot supply this pool safely.

The CLI reserves each batch before any external write. A lost response leaves the batch unavailable for automatic replay. An administrator can retire it and investigate. A selected tab uses only a public conversation UUID and the applicable HttpOnly cookie. Session checks recur under lock before dispatch. Provisioning records the truthful opening message without starting a reminder countdown; reminders are scheduled atomically at workspace assignment (re-anchoring any pre-assignment `pending` or `leased` rows and clearing stale leases) with dedicated 10-minute default delays (`SANDBOX_DESK_REMINDER_DELAY_MS` / `SANDBOX_DESK_HANDOFF_DELAY_MS`, validated against the 30-minute assignment lifetime with 60-second headroom only when connected mode is active) without altering normal imported NDR timing. `start()` validates `previous` cookies read-only outside `lockTenant` with a separate 12/min post-saturation check cap (trading off unbounded `POST /start` resumes during an invalid-cookie flood to protect PostgreSQL without adding an in-memory credential cache). Maintenance runs opt-out dispatch (with a reserved recovery sub-budget), recovery, retirement and automation sequentially with propagated DB deadlines and shutdown cancellation, keeping peak demand at one connection on the four-connection browser pool. The browser projects replies from persisted history with a short typing indicator, leaving provider and evaluator latency unchanged.

## Why use temporary tables for public exercises?

Repeated guest demos need short retention. Permanent proposals and actions deliberately resist deletion, and the supervised desk preserves its history. A single PostgreSQL session with empty temporary tables lets the existing conversation and desk services operate on bounded samples while workers see only durable data. This saves a connection per visitor at the cost of serializing guest transactions. Disconnects end all active exercises. See [permissions and limits](SECURITY.md#public-demo).

## How do reviewers switch sample cases?

The desk opens one document per sample UUID. Each document pins its case and the server derives a distinct customer session from the live review cookie and case. This avoids a mutable current customer shared by tabs. Starting, expiry, cleanup and write limits still apply once per workspace. Ordinary logins and customer grants remain independent.

## Why handle delivery questions locally?

The NDR reason and IST delivery window already supply the facts needed for these questions. Tracking questions cannot reconcile or dispatch actions. Only explicit assistance requests can transfer a browser chat to the unassigned queue. Gemini remains limited to schema-checked scheduling hints for eligible evaluator turns and separately opted-in connected guest turns. Free text and history stay outside that boundary.

## Why use PostgreSQL for reminders?

Storing scheduled work beside conversations lets reply, STOP and takeover cancel work transactionally. Leases support restart recovery. A [burst simulation](verification.md#current-local-checks) showed the default pause alone could exceed 30 minutes. A saturated sub-batch with actual progress shortens only the next pause, even if another item fails. Query budgets, batch sizes, outage backoff and TMS polling remain independent. Web history still cannot prove external delivery.

## Why separate inbox polling from metrics?

The inbox needs frequent updates. The Overview aggregates all demo cases and refreshes once a minute while visible. Computing aggregates on every inbox poll would increase query load unnecessarily. A failed refresh preserves the last valid snapshot with a stale warning and timestamp.

## What counts as a rescue?

Count each NDR once. A confirmed reattempt or address correction is provisional. Confirmed RTO takes precedence and resolves the case without a rescue. Payment initiation provides no settlement evidence. Treating HTTP 200 responses as rescues would overstate impact; the rate uses only contacted recoveries, so its numerator can differ from total rescues. See [metric definitions](ops-metrics.md).

The [architecture](../ARCHITECTURE.md) describes the implementation and recovery flows.
