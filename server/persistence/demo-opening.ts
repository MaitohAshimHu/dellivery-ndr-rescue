import { randomUUID } from 'node:crypto'
import { openingCopy } from '../conversation-copy.ts'
import { supportsOpening } from '../ndr-policy.ts'
import { openingMessage } from './conversations.ts'
import { scheduleReminder } from './jobs.ts'
import { policy } from './protection.ts'
import { event, inTransaction, lockTenant, readConversation } from './records.ts'
import type { Store } from './records.ts'

export interface DemoTenantBinding {
  tenant: string
  credentialFingerprint: Buffer
}

export type DemoOpeningOutcome = 'created' | 'already_exists' | 'ineligible'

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

    const { rows: [shipment] } = await client.query<{ reason: string; language: string | null }>(
      `SELECT n.reason_code AS reason,n.preferred_language AS language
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
      VALUES ($1,$2,$3,$4,$5)`, [tenant, scope, ref.id, ndr, shipment.language])
    await event(client, { ...ref, ndr }, 'conversation_started')

    const row = await readConversation(client, ref)
    if (!row || !await openingMessage(client, store.config, row, openingCopy(shipment.reason, shipment.language), false)) {
      throw Error('Demo opening unavailable')
    }

    const opened = await readConversation(client, ref)
    if (!opened || !await scheduleReminder({ ...store, transactionClient: client }, ref, opened.version)) {
      throw Error('Demo opening reminder unavailable')
    }
    return 'created'
  }, store.budget)
}
