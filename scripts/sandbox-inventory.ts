import { storedLanguage } from '../server/conversation-intent.ts'
import { supportsOpening } from '../server/ndr-policy.ts'
import type { DeskStore } from '../server/persistence/sandbox-desk.ts'
import { inspectCase, languagesMatch, Refused, sameRecord, scenarios, usableAwb,
  type Candidate, type DeskReads, type Verified } from '../server/tms/desk-inventory.ts'
import { counters, listOpenNdrs, type Summary } from '../server/tms/ingestion.ts'
import type { NdrRecord } from '../server/tms/contracts.ts'
import type { ShipmentReliability } from '../server/tms/reliability.ts'

type Listed = NdrRecord & { customer?: Buffer | null }

function frequencies(values: string[]) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

const scenariosByName = ['unreachable','address','prepaid','deferred','refusal','takeover_stop'] as const

// Bound both memory and ancillary reads. A partial prefix is never described as
// the whole tenant. The DB is the permanent exclusion list across all scans.
const maxPages = 48
const maxChecks = 10
export async function selectInventory(store: DeskStore, reads: DeskReads, batch?: string) {
  const { config, pool, demoCredential: { tenant, apiKey } } = store
  const reservations = (await pool.query(`SELECT count(*)::int AS batches,
    count(*) FILTER (WHERE ready_at IS NULL)::int AS incomplete,
    (SELECT count(*)::int FROM sandbox_cases WHERE tenant_id=$1) AS registered_cases
    FROM sandbox_desks WHERE tenant_id=$1`, [tenant])).rows[0]
  // A fixture POST can succeed even when registration never happened. Keep
  // possible fixtures from earlier interrupted batches out of list-based stock.
  const windows = (await pool.query<{ created_at: Date }>(`SELECT created_at FROM sandbox_desks
    WHERE tenant_id=$1 AND ready_at IS NULL AND batch_id IS DISTINCT FROM $2::uuid`, [tenant, batch])).rows
  const summary = {
    reservations, scan_complete: false, pages: 0, scanned: 0, valid_identities: 0, distinct_customers: 0,
    duplicates: { customer: 0, awb: 0, ndr: 0 },
    combinations: {} as Record<string, number>,
    rejected: { invalid_page: 0, identity: 0, unsupported: 0, invalid_awb: 0, future_attempt: 0, incomplete_window: 0,
      duplicate: 0, reserved_customer: 0, reserved_awb: 0, reserved_ndr: 0, suppressed: 0, shipment: 0 },
    scenarios: scenarios.map(([reason, language], i) => ({
      scenario: scenariosByName[i], reason, preferred: language, shortlisted: 0, matching_language: 0,
      verified: false, language_switch: false,
    })),
    candidate_session_ceiling: 0, checked: 0, independent_cases_verified: 0, sufficient: false,
    blocker: null as string | null,
  }
  const selected: Verified[] = []
  const listed: Listed[] = []
  const deadlineMs = Date.now() + 240_000
  // Administrative reads may wait for local rolling-window admission. Retain
  // per-attempt timeouts, stop on provider 429 and never hold a DB transaction.
  const paced = { deadlineMs, deferRateLimit: false, stopOn429: true }
  const transport: ShipmentReliability = {
    read: (request, key, params, opts) => reads.transport.read(request, key, params, { ...opts, ...paced }),
    readShipment: (request, key, awb, opts) => reads.transport.readShipment(request, key, awb, { ...opts, ...paced }),
  }
  const stats: Summary = counters()
  const signal = AbortSignal.timeout(240_000)
  let page = 1
  let total: number | undefined
  while (summary.pages < maxPages) {
    const result = await listOpenNdrs({ apiKey, config, tenant, fetch: reads.request, reliability: transport,
      maxPages, dryRun: true }, page, signal, stats, deadlineMs)
    if (!result) {
      summary.blocker = stats.error ?? 'scan_unavailable'
      summary.rejected.invalid_page = stats.rejected
      break
    }
    summary.pages++
    listed.push(...result.records)
    // An inconsistent count can hide duplicate identities. Do not treat that
    // as an intentional prefix limit or claim that the scan was complete.
    total ??= result.total
    if (total !== undefined && ((result.total !== undefined && result.total !== total) ||
        (result.next === null ? listed.length !== total : listed.length >= total))) {
      summary.blocker = 'inconsistent_pagination'
      break
    }
    if (result.next === null) {
      summary.scan_complete = true
      break
    }
    page = result.next
  }
  summary.scanned = stats.records_seen
  const customers = frequencies(listed.flatMap(r => r.customer ? [r.customer.toString('hex')] : []))
  const awbs = frequencies(listed.map(r => r.awb))
  const ndrs = frequencies(listed.map(r => r.ndrId))
  summary.distinct_customers = customers.size
  const duplicateGroups = (counts: Map<string, number>) => [...counts.values()].filter(n => n > 1).length
  summary.duplicates = { customer: duplicateGroups(customers), awb: duplicateGroups(awbs), ndr: duplicateGroups(ndrs) }
  const used = (await pool.query<{ customer_ref: Buffer; awb: string; ndr_id: string }>(
    'SELECT customer_ref,awb,ndr_id FROM sandbox_cases WHERE tenant_id=$1', [tenant])).rows
  const priorCustomers = new Set(used.map(r => r.customer_ref.toString('hex')))
  const priorAwbs = new Set(used.map(r => r.awb))
  const priorNdrs = new Set(used.map(r => r.ndr_id))
  const stops = (await pool.query<{ target_ref: Buffer; target_ndr_id: string | null }>(
    'SELECT target_ref,target_ndr_id FROM suppressions WHERE tenant_id=$1', [tenant])).rows
  const suppressedCustomers = new Set(stops.map(r => r.target_ref.toString('hex')))
  const suppressedNdrs = new Set(stops.map(r => r.target_ndr_id))
  const rejected = summary.rejected
  const available: Candidate[] = []
  for (const record of listed) {
    const { customer, awb, ndrId, reasonCode } = record
    const combo = (supportsOpening(reasonCode) ? reasonCode : 'other') + '/' +
      (storedLanguage(record.preferredLanguage) ?? 'unknown')
    summary.combinations[combo] = (summary.combinations[combo] ?? 0) + 1
    if (!customer) { rejected.identity++; continue }
    summary.valid_identities++
    const ref = customer.toString('hex')
    const attempted = Date.parse(record.attemptedAt)
    const reasons = {
      unsupported: !supportsOpening(reasonCode), invalid_awb: !usableAwb(awb),
      future_attempt: attempted > Date.now(),
      incomplete_window: windows.some(({ created_at }) =>
        attempted >= created_at.getTime() - 60_000 && attempted <= created_at.getTime() + 300_000),
      duplicate: customers.get(ref)! > 1 || awbs.get(awb)! > 1 || ndrs.get(ndrId)! > 1,
      reserved_customer: priorCustomers.has(ref), reserved_awb: priorAwbs.has(awb), reserved_ndr: priorNdrs.has(ndrId),
      suppressed: suppressedCustomers.has(ref) || suppressedNdrs.has(ndrId),
    }
    for (const key of Object.keys(reasons) as (keyof typeof reasons)[]) if (reasons[key]) rejected[key]++
    if (!Object.values(reasons).some(Boolean)) available.push({ ...record, customer })
  }
  const lists = summary.scenarios.map((scenario, index) => {
    const candidates = available.filter(record => record.reasonCode === scenario.reason)
    const preferred = candidates.filter(record => languagesMatch(record, index + 1))
    scenario.shortlisted = candidates.length
    scenario.matching_language = preferred.length
    return [...preferred, ...candidates.filter(record => !languagesMatch(record, index + 1))]
  })
  summary.candidate_session_ceiling = Math.min(...summary.scenarios.map(s =>
    Math.floor(s.shortlisted / scenarios.filter(([reason]) => reason === s.reason).length)))
  if (!summary.blocker && !summary.candidate_session_ceiling) summary.blocker = 'insufficient_candidates'
  const tried = new Set<string>()
  for (const [index, candidates] of lists.entries()) {
    if (summary.blocker) break
    for (const candidate of candidates) {
      if (tried.has(candidate.awb)) continue
      if (tried.size === maxChecks) { summary.blocker = 'verification_limit'; break }
      tried.add(candidate.awb)
      summary.checked++
      try {
        const item = await inspectCase(store, { ...reads, transport }, index + 1, candidate.awb, deadlineMs)
        if (!sameRecord(item.record, candidate)) { summary.blocker = 'list_lookup_mismatch'; break }
        selected.push(item)
        summary.independent_cases_verified++
        summary.scenarios[index]!.verified = true
        summary.scenarios[index]!.language_switch = !languagesMatch(item.record, index + 1)
        break
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        if (error.message === 'shipment_ineligible') { rejected.shipment++; continue }
        summary.blocker = error.message
        break
      }
    }
    if (!summary.blocker && selected.length !== index + 1) summary.blocker = 'insufficient_eligible'
  }
  summary.sufficient = !summary.blocker && selected.length === 6
  return { summary, selected }
}
