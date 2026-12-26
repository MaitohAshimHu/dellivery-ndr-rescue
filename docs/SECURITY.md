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

**Customer access.** A trusted issuer must verify the recipient before sharing a code. The [customer API](customer-api.md) describes local synthetic issuance and separate hosted reviewer access. Exchange consumes the grant atomically. Keep codes out of URLs, logs and screenshots.

**Session changes.** The server validates authorization on each protected request. Logout revokes the session. Cross-tab operator notifications carry only a change signal. The desk discards old state and checks the server again. A blocked notification channel can delay detection in another tab. A 401 clears the desk.

The customer UI binds requests to the open conversation using `X-Customer-Conversation`. A mismatch stops the bound request. The UI discards stale drafts, history and late responses. Session authorization remains mandatory even for legacy requests that omit the header.

## Tenant isolation

- Operator reads and writes derive tenant and operator identity from the session. Foreign and evaluator conversations return 404. Takeover and replies recheck authorization after acquiring the tenant lock.
- Demo dispatch requires explicit enablement and a matching server-side tenant credential. Evaluator requests use separate tenant bindings and encrypted, expiring credentials. Missing authorization cannot fall back to another scope.
- The [metrics endpoint](ops-metrics.md) revalidates the session in a read-only transaction. It returns aggregate demo data with `Cache-Control: no-store` and makes no provider calls.

### Hosted reviewer boundary

Only a trusted container administrator may use the [reviewer CLI](customer-api.md#hosted-synthetic-reviewer-access). Access to the application container and its environment is privileged. Never delegate shell access to a reviewer. The opt-in is a guard against mistakes. The browser has no grant issuer.

The reserved demo tenant uses the keyed digest of two separately encoded components, a versioned purpose and the fixed name. A normal demo key has one component. Neither a configured demo credential nor a direct import or shipment lookup may select that name. The poller uses the same ingestion check. Configured automation, opt-out, retries and recovery require a valid binding. Evaluator routes derive their own tenant and recover only evaluator credentials. Reviewer turns exclude inference, PIN lookup and writes even with remote clients configured for another tenant. STOP closes and suppresses locally without queuing a remote opt-out. Seed creates no reminder jobs.

The issuer checks the full eight-case inventory, keyed conversation ID, original encrypted greeting and absence of live access inside the tenant and conversation locks used for issuance. Only the digest persists in PostgreSQL. The short-lived plaintext file is a bearer secret. A customer sees one case. The dedicated operator can see **all eight**, so limit that account to an authorized demonstrator and use synthetic text only.

### Reviewer database preflight

Run this read-only query as the intended administrative process role with its normal database and search path. It checks the four CLI operations and the existing operator provisioner, including columns referenced by shared takeover and cancellation statements even when no action exists. PostgreSQL row locking on `ndr_events` requires UPDATE permission on at least one column. The CLI never changes an existing NDR. Identity generation for timeline events requires no explicit sequence grant on PostgreSQL 17.

```sql
WITH required(rel, op, cols) AS (VALUES
  ('tenants','SELECT','tenant_id scope disabled_at credential_fingerprint'),
  ('tenants','INSERT','tenant_id scope credential_fingerprint'),
  ('tenants','UPDATE','disabled_at'),
  ('ndr_events','SELECT','tenant_id ndr_id awb reason_code status brand preferred_language customer_ref'),
  ('ndr_events','INSERT','tenant_id ndr_id awb reason_code attempted_at brand status preferred_language customer_ref'),
  ('ndr_events','LOCK',''),
  ('conversations','SELECT','tenant_id scope conversation_id ndr_id language version action_version state owner owner_ref current_proposal_version next_message_seq closed_at close_reason revoked_at credential_expires_at session_expires_at last_inbound_at'),
  ('conversations','INSERT','tenant_id scope conversation_id ndr_id language'),
  ('conversations','UPDATE','next_message_seq version updated_at language last_inbound_at owner owner_ref action_version state'),
  ('messages','SELECT','tenant_id conversation_id sequence_no actor proposal_version content_ciphertext'),
  ('messages','INSERT','tenant_id conversation_id sequence_no actor content_ciphertext proposal_version language'),
  ('timeline_events','INSERT','tenant_id ndr_id conversation_id event_type actor proposal_version action_id'),
  ('suppressions','SELECT','tenant_id policy_scope target_type target_ref target_ndr_id'),
  ('scheduled_jobs','SELECT','tenant_id conversation_id state'),
  ('scheduled_jobs','UPDATE','state cancel_reason lease_token lease_expires_at completed_at'),
  ('proposals','SELECT','tenant_id conversation_id status'),
  ('proposals','UPDATE','status'),
  ('actions','SELECT','tenant_id conversation_id address_wire delivery_wire state dispatch_started_at payload_version action_id proposal_version'),
  ('actions','UPDATE','state lease_token lease_expires_at outcome_code updated_at completed_at'),
  ('browser_operators','SELECT','tenant_id disabled_at username'),
  ('browser_operators','INSERT','operator_id tenant_id username password_salt password_hash'),
  ('browser_operators','UPDATE','disabled_at'),
  ('browser_operator_sessions','SELECT','tenant_id revoked_at'),
  ('browser_operator_sessions','UPDATE','revoked_at'),
  ('browser_customer_sessions','SELECT','tenant_id conversation_id revoked_at expires_at'),
  ('browser_customer_sessions','UPDATE','revoked_at'),
  ('browser_customer_grants','SELECT','tenant_id conversation_id token_digest redeemed_at revoked_at expires_at'),
  ('browser_customer_grants','INSERT','token_digest tenant_id conversation_id expires_at'),
  ('browser_customer_grants','UPDATE','revoked_at')
)
SELECT rel, op, CASE
  WHEN to_regclass(rel) IS NULL THEN false
  WHEN op='LOCK' THEN has_any_column_privilege(rel,'UPDATE')
  ELSE (SELECT bool_and(has_column_privilege(rel,col,op))
        FROM unnest(string_to_array(cols,' ')) AS col)
  END AS allowed
FROM required ORDER BY rel, op;
```

Expect 29 true rows. Stop on a missing relation, false result or error and review the specific operation with the database owner. This check assumes the normal connection and schema access. Row policies, read-only replicas, nonstandard triggers and local restrictions can still prevent execution. The CLI needs no schema creation, DELETE, TRUNCATE or privilege administration.

The running application still needs its existing browser permissions. In addition to the operations above, browser use reads timeline events, inserts operator and customer sessions and proposals, redeems grants, updates message retention, and reads, inserts and updates login limits and suppressions. No changes to provider privileges are required.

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
