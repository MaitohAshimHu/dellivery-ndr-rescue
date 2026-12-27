import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { policy } from './protection.ts'
import { providerExcluded } from './demo-binding.ts'
import type { Config } from './protection.ts'
import { append, close, event, locked, readConversation } from './records.ts'
import type { Ref, Store } from './records.ts'

interface Target {
  tenant: string
  ndr: string
  customer: Buffer | null
}

// Caller holds the tenant lock. Also run this for newly discovered shipments.
export async function applySuppression(client: PoolClient, config: Config, target: Target, stop = false) {
  const { tenant, ndr, customer } = target
  // A previously unidentified STOP must follow the customer once a trusted match arrives.
  let acknowledged: string | null = null
  if (customer) {
    const fallback = await client.query(
      `SELECT s.ack_reserved_at::text FROM suppressions s WHERE s.tenant_id=$1
      AND s.policy_scope=$2 AND s.target_ndr_id=$3 AND NOT EXISTS (
        SELECT 1 FROM suppressions c WHERE c.tenant_id=$1 AND c.policy_scope=$2
          AND c.target_type='customer' AND c.target_ref=$4
          AND (s.ack_reserved_at IS NULL OR c.ack_reserved_at IS NOT NULL))`,
      [tenant, policy, ndr, customer],
    )
    if (fallback.rowCount) {
      stop = true
      acknowledged = fallback.rows[0].ack_reserved_at
    }
  }
  if (stop) {
    const type = customer ? 'customer' : 'ndr'
    const ref = customer ?? config.digest('ndr', tenant, policy, ndr)
    await client.query(
      `INSERT INTO suppressions
      (suppression_id,tenant_id,policy_scope,target_type,target_ref,target_ndr_id,ack_reserved_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (tenant_id,policy_scope,target_type,target_ref) DO UPDATE
        SET ack_reserved_at=coalesce(suppressions.ack_reserved_at,excluded.ack_reserved_at)`,
      [randomUUID(), tenant, policy, type, ref, customer ? null : ndr, acknowledged],
    )
  }
  const suppression = await client.query<{ suppression_id: string }>(
    `SELECT suppression_id FROM suppressions
    WHERE tenant_id=$1 AND policy_scope=$2 AND (target_ndr_id=$3 OR (target_type='customer' AND target_ref=$4))
    ORDER BY target_type,created_at LIMIT 1`,
    [tenant, policy, ndr, customer],
  )
  const match = suppression.rows[0]
  if (!match) return false

  const targets = await client.query<{ ndr: string; awb: string; id: string | null; scope: Ref['scope'] }>(
    `SELECT n.ndr_id AS ndr,n.awb,c.conversation_id AS id,t.scope
     FROM ndr_events n JOIN tenants t USING (tenant_id)
     LEFT JOIN conversations c ON c.tenant_id=n.tenant_id AND c.ndr_id=n.ndr_id AND c.closed_at IS NULL
     WHERE n.tenant_id=$1 AND (n.ndr_id=$2 OR ($3 AND n.customer_ref=$4))
     ORDER BY n.ndr_id FOR UPDATE OF n`,
    [tenant, ndr, stop, customer],
  )
  for (const shipment of targets.rows) {
    const row = { tenant, ...shipment }
    if (row.id) {
      const conversation = await readConversation(client, { ...row, id: row.id }, true)
      if (conversation) {
        await close(client, config, conversation, 'stop')
        await event(client, row, 'outreach_suppressed', 'customer')
      }
    }
    // Synthetic shipments exist only here. Local suppression is complete without a remote queue entry.
    if (providerExcluded(tenant)) continue
    const action = randomUUID()
    const body = config.seal(
      'action',
      [tenant, action, 'opt_out'],
      JSON.stringify({ kind: 'opt_out', awb: shipment.awb }),
    )
    const inserted = await client.query(
      `INSERT INTO actions
      (action_id,tenant_id,ndr_id,conversation_id,kind,suppression_id,shipment_ref,idempotency_key,payload_ciphertext)
      VALUES ($1,$2,$3,$4,'opt_out',$5,$6,$7,$8) ON CONFLICT (tenant_id,shipment_ref) DO NOTHING`,
      [
        action,
        tenant,
        shipment.ndr,
        shipment.id,
        match.suppression_id,
        config.digest('shipment', tenant, shipment.awb),
        randomUUID(),
        body,
      ],
    )
    if (inserted.rowCount) await event(client, row, 'action_created', 'system', null, action)
  }
  return true
}

// Only the transaction recording the first explicit STOP can reserve the policy exception.
// A reservation is permission for the caller to acknowledge once, never a delivery receipt.
export function recordStop(store: Store, ref: Ref, allowAcknowledgement = false, language?: string) {
  return locked(store, ref, async (client, row) => {
    if (!row.authorized) return { suppressed: false, acknowledgementReserved: false }
    if (row.suppressed) return { suppressed: true, acknowledgementReserved: false }
    const result = await client.query<{ customer: Buffer | null }>(
      'SELECT customer_ref AS customer FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2',
      [ref.tenant, row.ndr],
    )
    const customer = result.rows[0]!.customer
    await append(client, store.config, row, 'customer', 'STOP', undefined, language)
    await event(client, row, 'message_received', 'customer')
    if (row.closed) {
      await client.query(
        `UPDATE messages SET purge_after=created_at+$4 * interval '24 hours'
        WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=$3`,
        [row.tenant, row.id, row.sequence, store.config.retentionDays],
      )
      await event(client, row, 'outreach_suppressed', 'customer')
    }
    const suppressed = await applySuppression(client, store.config, { ...row, customer }, true)
    if (!suppressed) throw Error('Suppression unavailable')
    if (row.closed || !allowAcknowledgement) return { suppressed, acknowledgementReserved: false }
    const reserved = await client.query(
      `UPDATE suppressions SET ack_reserved_at=clock_timestamp()
       WHERE tenant_id=$1 AND policy_scope=$2 AND ack_reserved_at IS NULL
         AND (target_ndr_id=$3 OR (target_type='customer' AND target_ref=$4))`,
      [row.tenant, policy, row.ndr, customer],
    )
    return { suppressed, acknowledgementReserved: reserved.rowCount === 1 }
  })
}
