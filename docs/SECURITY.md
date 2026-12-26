# Security and privacy

This document covers the local pilot. Hosted controls still need deployment checks.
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

**Customer access.** A trusted issuer must verify the recipient before sharing a code. The [customer API](customer-api.md) describes local synthetic issuance. Exchange consumes the grant atomically. Keep codes out of URLs, logs and screenshots.

**Session changes.** The server validates authorization on each protected request. Logout revokes the session. Cross-tab operator notifications carry only a change signal. The desk discards old state and checks the server again. A blocked notification channel can delay detection in another tab. A 401 clears the desk.

The customer UI binds requests to the open conversation using `X-Customer-Conversation`. A mismatch stops the bound request. The UI discards stale drafts, history and late responses. Session authorization remains mandatory even for legacy requests that omit the header.

## Tenant isolation

- Operator reads and writes derive tenant and operator identity from the session. Foreign and evaluator conversations return 404. Takeover and replies recheck authorization after acquiring the tenant lock.
- Demo dispatch requires explicit enablement and a matching server-side tenant credential. Evaluator requests use separate tenant bindings and encrypted, expiring credentials. Missing authorization cannot fall back to another scope.
- The [metrics endpoint](ops-metrics.md) revalidates the session in a read-only transaction. It returns aggregate demo data with `Cache-Control: no-store` and makes no provider calls.

## Data handling

| Boundary | Control |
| --- | --- |
| Storage | Record-bound AES-256-GCM protects credentials, messages, proposals and immutable action bodies. Keyed references support identity matching. |
| Keys | Keep `IDENTITY_HMAC_KEY` and `DATA_ENCRYPTION_KEY` independent, stable and server-only. Plan recovery before rotation. |
| Browser | Render messages as text. Keep transcripts in memory. Customer history excludes internal identities and omits expired content. |
| Optional Gemini inference | Only allowlisted scheduling categories and relative offsets leave the server. Customer text, identifiers, contact information, PINs and history stay out of prompts. A hint can select a clarification only. |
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
3. Require action-specific evidence before reporting success. Only the eligible same-turn reattempt path permits one replay with identical bytes and key. Reconcile uncertain outcomes or send them for review.

See [dispatch and recovery](../ARCHITECTURE.md#dispatch-retries-and-uncertainty) for the write lifecycle. A payment link does not establish settlement.

**STOP and takeover.** Explicit opt-out commits local suppression and cancels queued outreach before remote synchronization. A provider failure cannot restore permission. Human takeover pauses automation. Free-form operator replies cannot authorize shipment changes. Pattern checks can miss unusual wording, so reviewed templates and operator training remain important.

**Reminders.** The opt-in worker checks tenant binding and conversation eligibility before completing work. Persisting a reminder makes it available in web chat. External delivery and read receipts remain unverified.

## Before hosting

- Configure an exact HTTPS `BROWSER_AUTH_ORIGIN`, restrict backend access to the proxy and preserve Origin. Verify secure, HTTP-only, same-site cookies and request limits. Reserve loopback HTTP for local use.
- Redact API query strings, including AWB searches, and evaluator continuation paths. Exclude credentials, cookies, request bodies and response headers containing session data from logs and traces.
- Test proxy rate limits, credential revocation and privacy sentinels. Review dependencies and repository history before release.
- Schedule retention cleanup, define backup lifetimes and test restoration. Preserve evidence needed to reconcile uncertain actions.

## Known limitations

- Pattern checks on free-form operator replies can miss unusual phrasing; reviewed templates and operator training remain important.
- Web reminders establish availability in chat only; external delivery receipts and read acknowledgements are unverified.
- Payment links leave settlement unverified, and confirmed RTO leaves physical return and refund unverified.
- General inbound customer messages have no per-submission idempotency key, so exact-once retries of identical text are not guaranteed.
- Long-term provider idempotency-key retention remains unverified.
- Hosted HTTPS, reverse-proxy log redaction, scheduled retention cleanup and backup restoration still require deployment verification.

See the [acceptance test matrix](verification.md#acceptance-test-matrix) and [pending evaluation and release checks](verification.md#pending-evaluation-and-release-checks).
