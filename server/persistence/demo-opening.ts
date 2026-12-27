import { brandLanguage } from '../brand-config.ts'
import type { PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { openingCopy } from '../conversation-copy.ts'
import { supportsOpening } from '../ndr-policy.ts'
import { openingMessage } from './conversations.ts'
import { isSandboxDesk } from './demo-binding.ts'
import { scheduleReminder } from './jobs.ts'
import { policy } from './protection.ts'
import { event, inTransaction, lockTenant, readConversation } from './records.ts'
import type { Store } from './records.ts'

export interface DemoTenantBinding {
  tenant: string
  credentialFingerprint: Buffer
}

export type DemoOpeningOutcome = 'created' | 'already_exists' | 'ineligible'

export interface EligibleDemoNdr {
  ndrId: string
  receivedAt: string
}

export interface OpeningCursor {
  receivedAt: string
  ndrId: string
}

// Keep literal reason list aligned with ndr_events_open_eligible (db/014.sql)
// so PostgreSQL can prove partial-index eligibility on bounded catch-up scans.
const eligibleOpeningBaseSql = `SELECT n.ndr_id AS "ndrId", n.received_at::text AS "receivedAt"
  FROM ndr_events n JOIN tenants t ON t.tenant_id = n.tenant_id
  WHERE n.tenant_id = $1 AND t.scope = 'demo' AND t.disabled_at IS NULL
    AND t.credential_fingerprint = $2 AND lower(n.status) = 'open'
    AND n.customer_ref IS NOT NULL
    AND n.reason_code IN (
      'CUSTOMER_NOT_REACHABLE',
      'FUTURE_DELIVERY_REQUESTED',
      'ADDRESS_ISSUE',
      'CUSTOMER_REFUSED',
      'COD_NOT_READY'
    )
    AND NOT EXISTS (
      SELECT 1 FROM conversations c WHERE c.tenant_id = n.tenant_id AND c.ndr_id = n.ndr_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM suppressions s WHERE s.tenant_id = n.tenant_id AND s.policy_scope = $3
        AND ((s.target_type = 'customer' AND s.target_ref = n.customer_ref)
          OR (s.target_type = 'ndr' AND s.target_ndr_id = n.ndr_id))
    )`

export async function listEligibleDemoNdrs(
  store: Pick<Store, 'pool' | 'budget' | 'signal'>,
  { tenant, credentialFingerprint }: DemoTenantBinding,
  options: { limit: number; after?: OpeningCursor | null },
): Promise<EligibleDemoNdr[]> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50) {
    throw Error('Invalid opening scan limit')
  }
  const after = options.after ?? null
  return inTransaction(store.pool, async client => {
    store.signal?.throwIfAborted()
    await client.query('SET TRANSACTION READ ONLY')
    const sql = after
      ? `${eligibleOpeningBaseSql}
         AND (n.received_at, n.ndr_id) > ($4::timestamptz, $5::text)
         ORDER BY n.received_at ASC, n.ndr_id ASC LIMIT $6`
      : `${eligibleOpeningBaseSql}
         ORDER BY n.received_at ASC, n.ndr_id ASC LIMIT $4`
    const params = after
      ? [tenant, credentialFingerprint, policy, after.receivedAt, after.ndrId, options.limit]
      : [tenant, credentialFingerprint, policy, options.limit]
    const { rows } = await client.query<EligibleDemoNdr>(sql, params)
    return rows
  }, store.budget)
}

// Own the transaction for the opening and its first reminder. Call with a trusted demo binding.
export async function openDemoConversation(
  store: Pick<Store, 'pool' | 'config' | 'budget' | 'signal'>,
  { tenant, credentialFingerprint }: DemoTenantBinding,
  ndr: string,
): Promise<DemoOpeningOutcome> {
  const scope = 'demo' as const
  return inTransaction(store.pool, async client => {
    store.signal?.throwIfAborted()
    try {
      await lockTenant(client, { tenant, scope })
    } catch (error) {
      if (error instanceof Error && error.message === 'Tenant unavailable') return 'ineligible'
      throw error
    }

    return openLockedDemoConversation(client, store, { tenant, credentialFingerprint }, ndr)
  }, store.budget)
}

// Caller holds the tenant lock so ingestion, opening and assignment can commit together.
export async function openLockedDemoConversation(
  client: PoolClient, store: Pick<Store, 'pool' | 'config' | 'budget' | 'signal'>,
  { tenant, credentialFingerprint }: DemoTenantBinding, ndr: string, reserveOnly = false,
): Promise<DemoOpeningOutcome> {
  const scope = 'demo' as const
  const { rows: [shipment] } = await client.query<{ brand: string | null; reason: string; language: string | null }>(
    `SELECT n.brand,n.reason_code AS reason,n.preferred_language AS language
    FROM ndr_events n JOIN tenants t USING (tenant_id)
    WHERE n.tenant_id=$1 AND n.ndr_id=$2 AND t.scope='demo' AND t.disabled_at IS NULL
      AND t.credential_fingerprint=$3 AND lower(n.status)='open' AND n.customer_ref IS NOT NULL
      AND NOT EXISTS (SELECT FROM suppressions s WHERE s.tenant_id=n.tenant_id AND s.policy_scope=$4
        AND ((s.target_type='customer' AND s.target_ref=n.customer_ref) OR
             (s.target_type='ndr' AND s.target_ndr_id=n.ndr_id)))
    FOR UPDATE OF n`,
    [tenant, ndr, credentialFingerprint, policy],
  )
  if (!shipment || !supportsOpening(shipment.reason)) return 'ineligible'

  const previous = await client.query('SELECT 1 FROM conversations WHERE tenant_id=$1 AND ndr_id=$2 LIMIT 1',
    [tenant, ndr])
  if (previous.rowCount) return 'already_exists'

  const ref = { tenant, scope, id: randomUUID() }
  await client.query(`INSERT INTO conversations(tenant_id,scope,conversation_id,ndr_id,language)
    VALUES ($1,$2,$3,$4,$5)`, [tenant, scope, ref.id, ndr, brandLanguage(shipment.brand, shipment.language)])
  // The inventory FK needs a conversation. No contact or timer until assignment.
  if (reserveOnly && isSandboxDesk(tenant)) return 'created'
  await event(client, { ...ref, ndr }, 'conversation_started')

  const row = await readConversation(client, ref)
  if (!row || !await openingMessage(client, store.config, row, openingCopy(shipment.reason, row.language, shipment.brand), false)) {
    throw Error('Demo opening unavailable')
  }

  const opened = await readConversation(client, ref)
  if (!opened) throw Error('Demo opening unavailable')
  // Connected sandbox desks preserve their truthful opening message and schedule
  // reminders atomically when a guest workspace is assigned.
  if (!isSandboxDesk(tenant) &&
      !await scheduleReminder({ ...store, transactionClient: client }, ref, opened.version)) {
    throw Error('Demo opening reminder unavailable')
  }
  return 'created'
}
