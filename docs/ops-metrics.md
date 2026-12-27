# Operations metrics API

`GET /api/ops/metrics` takes no parameters. The operator cookie selects one enabled, bound demo tenant. One read-only PostgreSQL statement computes all aggregates as of `as_of` (UTC). Responses use `Cache-Control: no-store`. The shared contract is [OpsMetricsResponse and opsMetricsResponseSchema](../shared/ops.ts).

**Evaluation workspaces.** `GET /api/demo/ops/metrics` uses the same definitions. A connected snapshot includes only the six assigned NDRs and their conversation evidence. Fresh stock, unrelated imports, other visitors, offline cases and evaluator sessions are excluded. Offline workspaces use their private tables. The authenticated sandbox operator retains the ordinary tenant-wide snapshot. A provider-confirmed payment link does not establish settlement.

**All-time demo data.** Each `(tenant_id, ndr_id)` in `ndr_events` counts once in `total_cases`, including historical seeds and cases without conversations. Two NDRs on one shipment count separately. Evaluator data is excluded. There is no reliable per-record live/seed distinction. Never use these figures for live SLA, delivery success, savings or pilot performance claims.

| Field | Case rule |
| --- | --- |
| `contacted_cases` | Earliest persisted web opening across demo conversations. Message 1 must be from the assistant or a human with no proposal. Retained metadata survives body purge. Later STOP preserves history. This measures chat availability only. |
| `resolved_cases` | A qualifying confirmed recovery or RTO instruction, even if ownership changed before the receipt could be shown. |
| `provisionally_rescued_cases` | Confirmed reattempt booking or address correction without conflicting RTO evidence. Physical delivery remains unknown. |
| `confirmed_rto_cases` | Confirmed return instruction. It takes precedence over recovery. An RTO label alone vetoes a conflicting recovery but cannot establish resolution. |
| `prepaid_links_sent` | Count dispatched prepaid actions with confirmed success and evidence. Links alone establish neither settlement nor rescue. |
| `needs_review_cases` | Cases with review state or jobs, or blocked or uncertain actions. |
| `unassigned_handoff_cases` | Active human-owned cases without an assigned operator, excluding suppression. |
| `suppressed_cases` | Unique cases covered by shipment or linked customer suppression. |
| `by_language`, `by_reason` | NDR preference buckets (unknowns count as missing) and supported reasons plus OTHER. Each reason has total, contacted, resolved and rescued counts. |
| `estimated_cost_per_rescue_inr` | `ESTIMATED_COST_PER_CONTACT_INR` × contacted cases / provisional rescues, rounded to paise. Set a blended per-contact allowance for messaging, inference and allocated hosting. Invalid or unset cost and zero rescues yield null. Process-wide Gemini token totals span tenants and are excluded. |
| `provisional_rescue_rate` | Rescued **and** contacted cases divided by all contacted cases. |
| `median_resolution` | Continuous median of elapsed `seconds` from failed attempt (`attempted_at`) to first qualifying action completion (`completed_at`) for the selected outcome. Use absolute instants across time zones. Omit missing, nonfinite, negative or future intervals from `sample_size`. Empty samples return null seconds. |
| `pending_cases` | Unresolved, identified, open NDRs in the [five supported reasons](../server/ndr-policy.ts) with no conversation yet or an active, unrevoked conversation. Exclude customer and NDR suppressions under `delivery-chat`. Includes bot, human, review and silence handoff work. |
| `outreach_30m` | First opening within 0–1,800 seconds inclusive of the failed attempt, divided by eligible cases with an opening or an elapsed window. `eligible_cases` includes identified, supported open NDRs with valid opening times (even if subsequently closed) and pending unopened cases. Exclude invalid or future timing evidence. Subtract `within_window_unopened_cases` from eligibility for the rate. Late ingestion never restarts the clock. |

Both rates expose `numerator`, `denominator` and `percentage` (0–100, rounded to two decimal places, null for zero denominator). The UI must display the supplied `provisional_rescue_rate.percentage` with its own `numerator` and `denominator`. Never divide `provisionally_rescued_cases` by `contacted_cases`. A confirmed rescue can lack an opening. The counts overlap. Closed STOP, generic closure, payment pending and unverified terminal labels can be neither pending nor resolved.

**Confirmation evidence.** Require a dispatched `succeeded` action with `outcome_code='confirmed'`. Reattempts use `payload_version=1` and [reconciliation](../server/persistence/actions.ts), which can leave `evidence_source` null. Address updates require `address_wire` and RTO requires `delivery_wire`, each with `keyed_receipt`, `keyed_readback` or `sync_corroborated` evidence. Ignore legacy unverified actions, proposals, failures, uncertain or blocked writes, reminders, handoffs and opt-outs. Prepaid success records link initiation and `payment_pending`. No settlement evidence exists.

**Console integration.** Fetch after sign-in, then roughly every 60 seconds while visible, separately from conversation polling. Validate before display. Reject query parameters with 400. On 401 clear the desk and return to login. On 503 or a network failure mark the prior snapshot stale with its timestamp and retry after 5, 15, 30 and then 60 seconds. Show unavailable for missing values. Never replace failures with zeroes.

**Human handoffs.** The Unassigned handoffs queue counts conversations awaiting an operator. Claiming a case changes its ownership. Neither an automatic silence handoff nor a manual claim establishes resolution. Review workspaces use their own temporary tables and the same aggregate definitions. Their counts never join the imported tenant.

## Reconciling imports and openings

For hosted acceptance, take one read-only snapshot for the intended imported tenant. Report aggregate counts only. Count distinct NDRs and compare them with distinct NDRs having any conversation and then a qualifying first opening. Group unmatched records by open status, supported reason, customer identification, customer or shipment suppression, existing closed or revoked chats and remaining eligible backlog. Use the [opening scan predicates](../server/persistence/demo-opening.ts). Record the checkpoint, worker enablement and tenant binding result, tick counts and error categories over the same interval. Recheck after a complete cursor pass. The historical 550 imports and 228 conversations alone cannot establish a defect.

Separate attempt-to-ingestion delay (`attempted_at` to `received_at`) from ingestion-to-opening delay (`received_at` to first message creation). For still-unopened eligible work report age since attempt, including counts over 30 minutes. Compare an independently documented fresh cohort with historical imports where provenance is known. Keep the all-time endpoint and its denominators unchanged. A persisted web opening establishes chat availability only. External delivery and read times are unknown.
