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

## Why use PostgreSQL for reminders?

Storing scheduled work beside conversations lets reply, STOP and takeover cancel work transactionally. Leases support restart recovery. A separate queue service would avoid polling delay but complicate atomic cancellation and deployment. Web history still cannot prove external delivery.

## Why separate inbox polling from metrics?

The inbox needs frequent updates. The Overview aggregates all demo cases and refreshes once a minute while visible. Computing aggregates on every inbox poll would increase query load unnecessarily. A failed refresh preserves the last valid snapshot with a stale warning and timestamp.

## What counts as a rescue?

Count each NDR once. A confirmed reattempt or address correction is provisional. Confirmed RTO takes precedence and resolves the case without a rescue. Payment initiation provides no settlement evidence. Treating HTTP 200 responses as rescues would overstate impact; the rate uses only contacted recoveries, so its numerator can differ from total rescues. See [metric definitions](ops-metrics.md).

The [architecture](../ARCHITECTURE.md) describes the implementation and recovery flows.
