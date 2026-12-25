import { pathToFileURL } from 'node:url'
import { createPool, remainingMs, type DatabaseBudget } from '../server/db.ts'
import { evaluatorTenant } from '../server/persistence/conversations.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { inTransaction, type Store } from '../server/persistence/records.ts'
import { decodeDeliveryAction } from '../server/tms/delivery-actions.ts'
import { sharedTmsReliability, type SandboxReliability } from '../server/tms/reliability.ts'
import { isValidApiKey, isValidShipmentAwb } from '../server/tms/request-values.ts'
import { inspectOptOutState, type OptOutInspectionState } from '../server/tms/sandbox-delivery.ts'

export type OptOutInspectOptions = { sandboxGet: boolean }

export type OptOutInspectItemSummary = {
  attempt_count: number
  binding_valid: boolean
  read_status: 'not_attempted' | 'ok' | 'http_failure' | 'rate_limit' | 'timeout' | 'unavailable' |
    'malformed_response' | 'cancelled' | 'invalid_input' | 'missing_configuration' | 'invalid_configuration' |
    'migration_required' | 'quota_coordination_unavailable' | 'database_unavailable'
  http_status: number | null
  awb_matches: boolean | null
  remote_state: OptOutInspectionState | 'local_only' | 'unavailable'
  timeline_state: 'absent' | 'valid' | 'invalid_or_ambiguous' | null
  idempotency_key_match: 'match' | 'mismatch' | 'absent' | null
  causation_proven: false
}

export type OptOutInspectSummary = {
  status: 'inspected' | 'invalid_arguments' | 'invalid_credential' | 'no_matching_tenant' | 'unavailable'
  mode: 'local_read_only' | 'sandbox_get_read_only'
  tenant_matched: boolean
  total_uncertain: number
  inspected_count: number
  truncated: boolean
  valid_binding_count: number
  invalid_binding_count: number
  sandbox_gets_attempted: number
  sandbox_gets_skipped: number
  outcomes: {
    local_only: number
    suppressed_observed: number
    not_suppressed_observed: number
    contradictory: number
    unknown: number
    unavailable: number
  }
  causation_proven: false
  settlement_performed: false
  actions_modified: false
  note: 'remote_suppression_does_not_prove_historical_action_causation'
  items: OptOutInspectItemSummary[]
}

const defaultMaxRows = 20
const defaultMaxSandboxGets = 5
const readDeadlineMs = 5000
const finalizationReserveMs = 500

export function parseOptOutInspectOptions(args: string[]): OptOutInspectOptions | null {
  if (args.length === 0) return { sandboxGet: false }
  if (args.length === 1 && args[0] === '--sandbox-get') return { sandboxGet: true }
  return null
}

function emptyOutcomes(): OptOutInspectSummary['outcomes'] {
  return {
    local_only: 0,
    suppressed_observed: 0,
    not_suppressed_observed: 0,
    contradictory: 0,
    unknown: 0,
    unavailable: 0,
  }
}

function baseSummary(
  status: OptOutInspectSummary['status'],
  mode: OptOutInspectSummary['mode'],
): OptOutInspectSummary {
  return {
    status,
    mode,
    tenant_matched: false,
    total_uncertain: 0,
    inspected_count: 0,
    truncated: false,
    valid_binding_count: 0,
    invalid_binding_count: 0,
    sandbox_gets_attempted: 0,
    sandbox_gets_skipped: 0,
    outcomes: emptyOutcomes(),
    causation_proven: false,
    settlement_performed: false,
    actions_modified: false,
    note: 'remote_suppression_does_not_prove_historical_action_causation',
    items: [],
  }
}

function validHttpStatus(status: number | undefined): number | null {
  return status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
}

type CandidateRow = {
  action_id: string
  attempt_count: number
  payload_ciphertext: Buffer
  shipment_ref: Buffer | null
  idempotency_key: string
  awb: string
}

type LoadedCandidate = {
  attemptCount: number
  bindingValid: boolean
  awb: string | null
  idempotencyKey: string
}

type Dependencies = {
  request?: typeof fetch
  transport?: Pick<SandboxReliability, 'readShipment'>
  budget?: DatabaseBudget
  maxRows?: number
  maxSandboxGets?: number
}

// Operator-only read-only inspector for uncertain opt_out actions in the tenant derived
// from the authorized server-side credential. Never issues mutation POSTs, never retries
// uncertain writes, and never changes action, suppression, conversation or shipment state.
export async function inspectUncertainOptOuts(
  store: Store,
  apiKey: unknown,
  options: OptOutInspectOptions,
  dependencies: Dependencies = {},
): Promise<OptOutInspectSummary> {
  const mode = options.sandboxGet ? 'sandbox_get_read_only' : 'local_read_only'
  if (!isValidApiKey(apiKey)) return baseSummary('invalid_credential', mode)

  const tenant = evaluatorTenant(store.config, apiKey)
  const expectedFingerprint = store.config.digest('tenant', apiKey)
  const maxRows = Math.max(1, Math.min(dependencies.maxRows ?? defaultMaxRows, 50))
  const maxSandboxGets = Math.max(0, Math.min(dependencies.maxSandboxGets ?? defaultMaxSandboxGets, 10))
  const budget = dependencies.budget

  const snapshot = await inTransaction(store.pool, async db => {
    await db.query('SET TRANSACTION READ ONLY')
    const tenantRow = (await db.query<{ credential_fingerprint: Buffer | null }>(
      `SELECT credential_fingerprint FROM tenants WHERE tenant_id=$1 AND scope='evaluator' AND disabled_at IS NULL`,
      [tenant],
    )).rows[0]
    if (!tenantRow?.credential_fingerprint || !expectedFingerprint.equals(tenantRow.credential_fingerprint)) return null

    const total = (await db.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM actions
        WHERE tenant_id=$1 AND kind='opt_out' AND state='uncertain' AND dispatch_started_at IS NOT NULL`,
      [tenant],
    )).rows[0]?.total ?? 0

    const rows = (await db.query<CandidateRow>(
      `SELECT a.action_id, a.attempt_count, a.payload_ciphertext, a.shipment_ref, a.idempotency_key, n.awb
         FROM actions a JOIN ndr_events n USING (tenant_id, ndr_id)
        WHERE a.tenant_id=$1 AND a.kind='opt_out' AND a.state='uncertain' AND a.dispatch_started_at IS NOT NULL
        ORDER BY a.dispatch_started_at DESC, a.action_id DESC
        LIMIT $2`,
      [tenant, maxRows],
    )).rows

    const candidates: LoadedCandidate[] = rows.map(row => {
      if (!isValidShipmentAwb(row.awb) || !row.shipment_ref ||
        !store.config.digest('shipment', tenant, row.awb).equals(row.shipment_ref)) {
        return { attemptCount: row.attempt_count, bindingValid: false, awb: null, idempotencyKey: row.idempotency_key }
      }
      try {
        const opened = store.config.open('action', [tenant, row.action_id, 'opt_out'], row.payload_ciphertext)
        const wire = decodeDeliveryAction('opt_out', opened)
        if (wire.awb !== row.awb) {
          return { attemptCount: row.attempt_count, bindingValid: false, awb: null, idempotencyKey: row.idempotency_key }
        }
        return { attemptCount: row.attempt_count, bindingValid: true, awb: wire.awb, idempotencyKey: row.idempotency_key }
      } catch {
        return { attemptCount: row.attempt_count, bindingValid: false, awb: null, idempotencyKey: row.idempotency_key }
      }
    })
    return { total, candidates }
  }, budget)

  if (!snapshot) return baseSummary('no_matching_tenant', mode)

  const summary = baseSummary('inspected', mode)
  summary.tenant_matched = true
  summary.total_uncertain = snapshot.total
  summary.inspected_count = snapshot.candidates.length
  summary.truncated = snapshot.total > snapshot.candidates.length

  const request = dependencies.request ?? fetch
  const transport = dependencies.transport ?? sharedTmsReliability
  let stopScanning = false

  for (const candidate of snapshot.candidates) {
    if (candidate.bindingValid) summary.valid_binding_count++
    else summary.invalid_binding_count++

    if (!options.sandboxGet) {
      summary.outcomes.local_only++
      summary.items.push({
        attempt_count: candidate.attemptCount,
        binding_valid: candidate.bindingValid,
        read_status: 'not_attempted',
        http_status: null,
        awb_matches: null,
        remote_state: 'local_only',
        timeline_state: null,
        idempotency_key_match: null,
        causation_proven: false,
      })
      continue
    }

    const remaining = budget ? Math.min(remainingMs(budget), budget.deadlineMs - Date.now())
      : readDeadlineMs + finalizationReserveMs
    const outOfBudget = budget !== undefined && (budget.signal.aborted || remaining <= finalizationReserveMs)
    if (!candidate.bindingValid || !candidate.awb || stopScanning ||
      summary.sandbox_gets_attempted >= maxSandboxGets || outOfBudget) {
      summary.sandbox_gets_skipped++
      summary.outcomes.unknown++
      summary.items.push({
        attempt_count: candidate.attemptCount,
        binding_valid: candidate.bindingValid,
        read_status: 'not_attempted',
        http_status: null,
        awb_matches: null,
        remote_state: 'unknown',
        timeline_state: null,
        idempotency_key_match: null,
        causation_proven: false,
      })
      continue
    }

    summary.sandbox_gets_attempted++
    const deadlineMs = Date.now() + Math.min(readDeadlineMs, remaining - finalizationReserveMs)
    const read = await transport.readShipment(request, apiKey, candidate.awb, {
      deadlineMs,
      maxAttempts: 1,
      deferRateLimit: true,
      stopOn429: true,
      signal: budget?.signal,
    })
    if (read.kind === 'rate_limit' || (read.kind === 'http_failure' && !read.redirected && read.status === 429)) {
      stopScanning = true
    }
    if (read.kind !== 'ok') {
      summary.outcomes.unavailable++
      summary.items.push({
        attempt_count: candidate.attemptCount,
        binding_valid: true,
        read_status: read.kind,
        http_status: validHttpStatus(read.status),
        awb_matches: null,
        remote_state: 'unavailable',
        timeline_state: null,
        idempotency_key_match: null,
        causation_proven: false,
      })
      continue
    }
    const inspected = inspectOptOutState(read.body, candidate.awb, candidate.idempotencyKey)
    summary.outcomes[inspected.remote_state]++
    summary.items.push({
      attempt_count: candidate.attemptCount,
      binding_valid: true,
      read_status: 'ok',
      http_status: validHttpStatus(read.status),
      awb_matches: inspected.awb_matches,
      remote_state: inspected.remote_state,
      timeline_state: inspected.timeline_state,
      idempotency_key_match: inspected.idempotency_key_match,
      causation_proven: false,
    })
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseOptOutInspectOptions(process.argv.slice(2))
  if (!options) {
    console.log(JSON.stringify(baseSummary('invalid_arguments', 'local_read_only')))
    process.exitCode = 1
  } else if (!isValidApiKey(process.env.TMS_API_KEY)) {
    console.log(JSON.stringify(baseSummary('invalid_credential', options.sandboxGet ? 'sandbox_get_read_only' : 'local_read_only')))
    process.exitCode = 1
  } else {
    const mode = options.sandboxGet ? 'sandbox_get_read_only' : 'local_read_only'
    let pool: ReturnType<typeof createPool> | undefined
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const timeout = setTimeout(cancel, 22_000)
    const end = performance.now() + 22_000
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    try {
      const config = persistenceConfig()
      pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
      pool.on('error', () => console.error('database_unavailable'))
      const budget: DatabaseBudget = {
        signal: controller.signal,
        deadlineMs: Date.now() + 22_000,
        remainingMs: () => end - performance.now(),
      }
      const summary = await inspectUncertainOptOuts({ pool, config }, process.env.TMS_API_KEY, options, { budget })
      console.log(JSON.stringify(summary))
      if (summary.status !== 'inspected') process.exitCode = 1
    } catch {
      console.log(JSON.stringify(baseSummary('unavailable', mode)))
      process.exitCode = 1
    } finally {
      clearTimeout(timeout)
      process.removeListener('SIGINT', cancel)
      process.removeListener('SIGTERM', cancel)
      await pool?.end()
    }
  }
}
