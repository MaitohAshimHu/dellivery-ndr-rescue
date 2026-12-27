# Dellivery NDR rescue • pilot discovery

**Decision for the pilot** — Can we reach customers soon enough to prevent avoidable returns while keeping couriers safe from duplicate or incorrect instructions?

## People and current process

A failed attempt creates a non-delivery report (NDR). A 40-person desk in Gurugram works from a spreadsheet and calls customers. They reach about 35%, sometimes after the shipment has entered return-to-origin (RTO). Each return costs a brand ₹150–₹200 in two-way freight. The 18% COD first-attempt failure rate and the reported 31% pilot RTO baseline describe different stages. We need the denominator for the latter before claiming an improvement.

Customers need a short exchange in their language, control over the proposed change and an easy way to stop. Couriers need one accurate instruction before the next run. Desk agents need to see what happened, take control and resolve uncertain writes. Operations and brands need costs and eventual delivery outcomes.

## Pilot scope

Poll the TMS, deduplicate NDRs and open a WhatsApp-style web conversation. Aim to contact each eligible customer within 30 minutes. Start with the recorded language when available and adapt to the reply. The pack has 613 missing preferences among 2,000 events, so offer a short language choice on the first message where needed.

- Unreachable or deferred delivery → agree on a date and slot in IST, today through day three, excluding Sundays. Read back the exact date and slot. Never silently substitute another day.
- Address issue → collect house/line, landmark, city and PIN. Check serviceability before confirmation. Keep valid fields when a PIN changes.
- COD shortfall → offer prepaid. The TMS owns the payment link. A mode change does not establish payment.
- Refusal or disputed order → clarify once, then confirm return if the customer insists. End abuse politely without a shipment change. Avoid all promises of discounts, refunds or free delivery.
- Suppress outreach immediately on opt-out and call the TMS. With silence, send one reminder and then route to the desk. Human takeover pauses automation.

Delivery changes require confirmation. Opt-out takes effect immediately. Show unresolved writes to the desk. Exclude real WhatsApp onboarding, voice calls, payments processing, rerouting couriers and production-wide rollout.

## Measurement and decisions to confirm

| Measure | Definition for the pilot | Target |
|---|---|---|
| Prompt outreach | First outbound within 30 min of failed attempt / eligible NDRs | All eligible |
| RTO rate | Unique returns / agreed mature pilot shipment cohort, using the same baseline denominator | 31% to below 24% in four weeks |
| Re-attempt success | Delivered on next attempt / completed next attempts with known outcomes | Above 70% |
| Time to resolution | Median failed attempt to confirmed resolution, with pending count alongside | Under 2 hours |
| Cost per rescue | Attributable spend / distinct confirmed recoveries. Report actual delivery separately | Explain any cost over ₹10 |

Compare against a matched manual group by brand, failure reason and language. Separate response rate from messages sent. Track wrong and duplicate writes, opt-out violations, handoff backlog and failed TMS requests. Keep historical seed records out of live latency reporting.

**Decisions and risks.** Confirm the RTO cohort definition, slot cutoffs, reminder delay and legal approval for the single opt-out acknowledgement. Key operational risks include uncertain outcomes after request timeouts (mitigated by durable actions, same-key idempotency and read-only reconciliation), PII exposure in prompts or logs (mitigated by closed-vocabulary cues and encryption), and unverified external delivery or payment settlement (kept outside automated success claims).

*These proposals draw on the client brief, kickoff transcript, pilot v1.1 aggregate counts and sandbox API reference. Targets above are business objectives, not achieved production results; no RTO reduction or delivery improvement has been measured from sandbox bookings.*
