import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createPool } from '../server/db.ts'
import { storedLanguage } from '../server/conversation-intent.ts'
import { loadReattempt } from '../server/persistence/actions.ts'
import { takeOver } from '../server/persistence/conversations.ts'
import { resolveDemoCredential } from '../server/persistence/credentials.ts'
import { openLockedDemoConversation } from '../server/persistence/demo-opening.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { bindTenant, inTransaction, lockTenant, readConversation } from '../server/persistence/records.ts'
import { deskCredential, readyDesks, type DeskStore } from '../server/persistence/sandbox-desk.ts'
import { createTmsClient } from '../server/tms/client.ts'
import { ingestNdrRecords } from '../server/tms/ingestion.ts'
import { shipmentTimeline } from '../server/tms/reattempt.ts'
import { sharedTmsReliability, type SandboxReliability } from '../server/tms/reliability.ts'
import { isValidApiKey } from '../server/tms/request-values.ts'
import { sandboxEvidence, sandboxFixtureBody, sandboxFixtureResponse, sandboxEnum, scheduleCount } from '../server/tms/sandbox.ts'
import { sandboxDeliveryEvidence } from '../server/tms/sandbox-delivery.ts'
import { sanitizeActionSnapshot } from './eval-verify-actions.ts'

export const scenarios = [
  ['CUSTOMER_NOT_REACHABLE', 'en'],
  ['ADDRESS_ISSUE', 'hi'],
  ['COD_NOT_READY', 'ta'],
  ['FUTURE_DELIVERY_REQUESTED', 'hinglish'],
  ['CUSTOMER_REFUSED', 'en'],
  ['CUSTOMER_NOT_REACHABLE', 'en'],
] as const

const fixtureResponse = sandboxFixtureResponse.extend({
  reason_code: z.string().optional(), language: z.string().optional(),
})
class Refused extends Error {}
function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refused(reason)
}

function budget() {
  return { priority: 'background' as const, deadlineMs: Date.now() + 12_000, deferRateLimit: true, stopOn429: true }
}

// Only this CLI can create inventory. Never repeat a batch id, even if its POST
// response or the final database commit was lost. Independent reads use the same quota.
export async function provisionDesk(store: DeskStore, batch: string, control: string,
  request: typeof fetch, transport: SandboxReliability, replenish = false) {
  const { pool, config, demoCredential: { tenant, apiKey } } = store
  requireSafe(z.uuid().safeParse(batch).success && isValidApiKey(control) && apiKey !== control &&
    deskCredential({ SANDBOX_DESK_API_KEY: apiKey }, config)?.tenant === tenant, 'configuration')
  const scope = 'demo' as const
  const credentialFingerprint = config.digest('tenant', apiKey)
  const reservation = await inTransaction(pool, async db => {
    const conflict = await db.query(`SELECT FROM tenants WHERE (credential_fingerprint=$1 AND tenant_id<>$2)
      OR (tenant_id=$2 AND (credential_fingerprint IS DISTINCT FROM $1 OR scope<>'demo' OR disabled_at IS NOT NULL))`,
      [credentialFingerprint, tenant])
    requireSafe(!conflict.rowCount, 'credential_conflict')
    await bindTenant(db, { tenant, scope }, credentialFingerprint)
    const unrelated = await db.query(`SELECT FROM ndr_events n WHERE tenant_id=$1 AND NOT EXISTS
      (SELECT FROM sandbox_cases f WHERE f.tenant_id=n.tenant_id AND f.ndr_id=n.ndr_id
       AND f.awb=n.awb AND f.customer_ref=n.customer_ref) LIMIT 1`, [tenant])
    requireSafe(!unrelated.rowCount, 'unregistered_shipment')
    const existing = await db.query(`SELECT ready_at FROM sandbox_desks WHERE tenant_id=$1 AND batch_id=$2`, [tenant, batch])
    if (existing.rowCount) return existing.rows[0].ready_at ? 'already_provisioned' : 'incomplete'
    if (replenish && (await readyDesks(db, store)).rowCount) return 'stocked'
    const counts = await db.query(`SELECT count(*)::int AS daily,
        count(*) FILTER (WHERE token_digest IS NULL AND created_at>now()-interval '10 minutes')::int AS recent
      FROM sandbox_desks WHERE tenant_id=$1 AND created_at>now()-interval '24 hours'`, [tenant])
    requireSafe(counts.rows[0].daily < 160 && counts.rows[0].recent < 4, 'inventory_limit')
    await db.query('INSERT INTO sandbox_desks(tenant_id,batch_id) VALUES ($1,$2)', [tenant, batch])
    return 'reserved'
  })
  if (reservation !== 'reserved') return reservation

  const reader = createTmsClient({ fetch: request, reliability: transport, deferRateLimit: true })
  for (const [index, [reason, language]] of scenarios.entries()) {
    const position = index + 1
    const credential = await resolveDemoCredential({ tenant, scope }, pool, config, store.demoCredential)
    requireSafe(credential.kind === 'resolved', 'binding')
    const result = await transport.createFixture(request, apiKey, {
      body: sandboxFixtureBody(reason, language), idempotencyKey: randomUUID(),
    }, budget())
    requireSafe(result.kind === 'ok' && result.status === 201, 'creation_unverified')
    const fixture = fixtureResponse.safeParse(result.body)
    requireSafe(fixture.success, 'fixture_invalid')
    const { awb, ndr_id, reason_code, attempted_at, language: supplied } = fixture.data
    requireSafe((reason_code === undefined || reason_code === reason) &&
      (supplied === undefined || storedLanguage(supplied) === language) && !/^SAMPLE\d+$/i.test(awb), 'fixture_mismatch')
    const found = await reader.lookupNdr({ apiKey, awb, identity: { tenant, config }, ...budget() })
    requireSafe(found.kind === 'found' && found.customerRef, 'identity_unverified')
    const { ndr, customerRef: customer } = found
    requireSafe(ndr.ndrId === ndr_id && ndr.awb === awb && ndr.status.toLowerCase() === 'open' &&
      ndr.reasonCode === reason && storedLanguage(ndr.preferredLanguage) === language &&
      Date.parse(ndr.attemptedAt) === Date.parse(attempted_at), 'ndr_mismatch')
    // The control key must yield an explicitly complete empty result, not a transport error.
    requireSafe((await reader.lookupNdr({ apiKey: control, awb, ...budget() })).kind === 'not_found',
      'isolation_unverified')
    const shipment = await transport.readShipment(request, apiKey, awb, budget())
    requireSafe(shipment.kind === 'ok', 'shipment_unavailable')
    const timeline = shipmentTimeline(shipment.body, awb)
    requireSafe(timeline && !scheduleCount(timeline) && !timeline.some(row =>
      ['address_updated','payment_link_sent','rto_confirmed','opt_out_recorded'].includes(sandboxEnum(row.event) ?? '')) &&
      sandboxDeliveryEvidence.baseline!('opt_out', shipment.body, awb) === 'eligible', 'shipment_ineligible')
    const kind = position === 2 ? 'address' : position === 3 ? 'prepaid' : position === 5 ? 'rto' : undefined
    if (kind) requireSafe(sanitizeActionSnapshot(kind, awb, 200, shipment.body).state_category === 'eligible',
      'action_ineligible')

    await inTransaction(pool, async db => {
      await lockTenant(db, { tenant, scope })
      requireSafe((await resolveDemoCredential({ tenant, scope }, db, config, store.demoCredential)).kind === 'resolved', 'binding')
      const fresh = await db.query(`SELECT FROM sandbox_desks WHERE tenant_id=$1 AND batch_id=$2 AND ready_at IS NULL
        AND created_at>clock_timestamp()-interval '5 minutes'
        AND $3::timestamptz BETWEEN created_at-interval '1 minute' AND clock_timestamp()`, [tenant, batch, attempted_at])
      requireSafe(fresh.rowCount, 'stale')
      const prior = await db.query(`SELECT FROM ndr_events WHERE tenant_id=$1
        AND (customer_ref=$2 OR awb=$3 OR ndr_id=$4) LIMIT 1`, [tenant, customer, awb, ndr_id])
      requireSafe(!prior.rowCount, 'shared_or_reused_identity')
      const suppressed = await db.query(`SELECT FROM suppressions WHERE tenant_id=$1
        AND (target_ref=$2 OR target_ndr_id=$3) LIMIT 1`, [tenant, customer, ndr_id])
      requireSafe(!suppressed.rowCount, 'suppressed')
      requireSafe(await ingestNdrRecords(db, config, tenant, [{ ...ndr, customer }]) === 1, 'import_conflict')
      requireSafe(await openLockedDemoConversation(db, store, { tenant, credentialFingerprint }, ndr_id) === 'created',
        'opening_failed')
      const added = await db.query(`INSERT INTO sandbox_cases(tenant_id,batch_id,position,ndr_id,conversation_id,awb,customer_ref)
        SELECT tenant_id,$2,$3,ndr_id,conversation_id,$5,$6 FROM conversations WHERE tenant_id=$1 AND ndr_id=$4
        RETURNING conversation_id`, [tenant, batch, position, ndr_id, awb, customer])
      requireSafe(added.rowCount === 1, 'conversation_conflict')
      if (position === 6) {
        const row = await readConversation(db, { tenant, scope, id: added.rows[0].conversation_id }, true)
        requireSafe(row, 'handoff_failed')
        await takeOver(db, row, null)
        await db.query('UPDATE sandbox_desks SET ready_at=clock_timestamp() WHERE tenant_id=$1 AND batch_id=$2', [tenant, batch])
      }
    })
  }
  return 'provisioned'
}

// Read back the six actions from the documented acceptance walk, including
// action evidence already verified by the engine and one matching provider event.
export async function verifyDesk(store: DeskStore, batch: string, request: typeof fetch, transport: SandboxReliability) {
  const { pool, config, demoCredential: { tenant, apiKey } } = store
  requireSafe((await resolveDemoCredential({ tenant, scope: 'demo' }, pool, config, store.demoCredential)).kind === 'resolved', 'binding')
  const { rows } = await pool.query(`SELECT f.position,f.awb,f.conversation_id,a.action_id,a.kind,a.state,a.outcome_code,a.evidence_source,
      a.dispatch_started_at
    FROM sandbox_cases f JOIN sandbox_desks d USING(tenant_id,batch_id)
    JOIN conversations c USING(tenant_id,ndr_id,conversation_id)
    JOIN ndr_events n USING(tenant_id,ndr_id)
    LEFT JOIN actions a ON a.tenant_id=f.tenant_id AND a.ndr_id=f.ndr_id
    WHERE f.tenant_id=$1 AND f.batch_id=$2 AND d.token_digest IS NOT NULL AND f.awb=n.awb AND f.customer_ref=n.customer_ref ORDER BY f.position`, [tenant, batch])
  requireSafe(rows.length === 6 && rows.every((row, i) => row.position === i + 1), 'unexpected_actions')
  const expected = ['reattempt','address_update','prepaid','reattempt','rto','opt_out']
  for (const [index, row] of rows.entries()) {
    requireSafe(row.kind === expected[index] && row.state === 'succeeded' && row.outcome_code === 'confirmed' &&
      row.dispatch_started_at && (row.kind === 'reattempt' || row.evidence_source), 'outcome_unverified')
    const result = await transport.readShipment(request, apiKey, row.awb, budget())
    requireSafe(result.kind === 'ok', 'shipment_unavailable')
    const timeline = shipmentTimeline(result.body, row.awb)
    requireSafe(timeline, 'readback_unverified')
    if (row.kind === 'reattempt') {
      const booking = await loadReattempt(store, { tenant, scope: 'demo', id: row.conversation_id })
      requireSafe(booking && booking.id === row.action_id && booking.target.awb === row.awb && scheduleCount(timeline) === 1 &&
        sandboxEvidence.shipment(timeline, booking.target, 0) === 'confirmed', 'booking_unverified')
    } else {
      const kind = row.kind === 'address_update' ? 'address' : row.kind === 'opt_out' ? 'opt-out' : row.kind
      const snapshot = sanitizeActionSnapshot(kind, row.awb, 200, result.body)
      requireSafe(snapshot.state_category === 'already_applied' &&
        (kind !== 'address' || snapshot.four_field_match === true) &&
        (kind !== 'prepaid' || (snapshot.payment_mode_category === 'prepaid_pending' && snapshot.payment_link_present === true)) &&
        (kind === 'opt-out' ? snapshot.opted_out_value === true : snapshot.matching_event_count === 1), 'readback_unverified')
    }
  }
  const takeover = await pool.query(`SELECT FROM sandbox_cases f JOIN messages m USING(tenant_id,conversation_id)
    WHERE f.tenant_id=$1 AND f.batch_id=$2 AND f.position=6 AND m.actor='human'`, [tenant, batch])
  requireSafe(takeover.rowCount, 'takeover_unverified')
  return 'verified'
}

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  const config = persistenceConfig(process.env, 'sandbox')
  const credential = deskCredential(process.env, config)
  requireSafe(credential && process.env.SANDBOX_DESK_ADMIN === 'true', 'configuration')
  const pool = createPool({ statement_timeout: 5000, lock_timeout: 2000 })
  pool.on('error', () => {})
  const store = { config, pool, demoCredential: credential }
  try {
    if (mode === 'status' && !args.length) return { ready: (await readyDesks(pool, store)).rowCount }
    const batch = args[0]?.slice('--batch='.length)
    requireSafe(args[0]?.startsWith('--batch=') && z.uuid().safeParse(batch).success && batch, 'arguments')
    if (mode === 'verify' && args.length === 1) return { result: await verifyDesk(store, batch, fetch, sharedTmsReliability) }
    requireSafe((mode === 'provision' || mode === 'replenish') && args.length === 2 && args[1] === '--allow-write' &&
      process.env.TMS_API_KEY, 'arguments')
    const result = await provisionDesk(store, batch, process.env.TMS_API_KEY, fetch, sharedTmsReliability, mode === 'replenish')
    requireSafe(result !== 'incomplete', 'incomplete')
    return { result }
  } finally { await pool.end() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(JSON.stringify({ error: error instanceof Refused ? error.message : 'unavailable' }))
    process.exitCode = 1
  })
}
