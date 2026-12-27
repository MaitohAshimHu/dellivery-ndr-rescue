import { brandAllows } from '../brand-config.ts'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { proposal } from '../../shared/contracts.ts'
import { allowsReattempt } from '../ndr-policy.ts'
import { deliveryWindow } from '../window.ts'
import { deliveryActionAllowed, freezeDeliveryAction, type ConfirmedDeliveryAction } from '../tms/delivery-actions.ts'
import { freezeAddress } from '../tms/address.ts'
import { freezeReattempt } from '../tms/reattempt.ts'
import { isValidShipmentAwb } from '../tms/request-values.ts'
import { resolveConversationCredential, validDemoBinding } from './credentials.ts'
import { append, eligible, event, invalidateProposal, locked } from './records.ts'
import type { Conversation, Ref, Store } from './records.ts'

const field = z.string().trim().min(1).max(512)
const address = z.strictObject({
  kind: z.literal('address_update'),
  line: field,
  landmark: field,
  city: field,
  pin: z.string().regex(/^[1-9]\d{5}$/),
  binding: z.string().optional(),
  rejectedPin: z.string().optional(),
})
const reattempt = proposal.extend({ kind: z.literal('reattempt') })
const operation = z.discriminatedUnion('kind', [
  reattempt,
  address,
  z.strictObject({ kind: z.literal('prepaid') }),
  z.strictObject({ kind: z.literal('rto') }),
])
const change = operation
  .or(address.partial({ line: true, landmark: true, city: true, pin: true }))
  .or(reattempt.partial({ date: true, slot: true }))
type Operation = z.infer<typeof operation>
type Change = z.infer<typeof change>
type PinCheck = { pin: string; result: 'serviceable' | 'unserviceable' | 'unavailable' }

interface Saved {
  version: number
  kind: Change['kind']
  status: string
  payload_ciphertext: Buffer
  expires_at: Date | null
  expired: boolean
}

async function current(client: PoolClient, row: Conversation) {
  const result = await client.query<Saved>(
    `SELECT version,kind,status,payload_ciphertext,expires_at,
    coalesce(expires_at<=clock_timestamp(),false) AS expired FROM proposals
    WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 FOR UPDATE`,
    [row.tenant, row.id, row.proposal],
  )
  return result.rows[0]
}

function decode(store: Store, row: Conversation, saved: Saved): Change {
  const text = store.config.open(
    'proposal',
    [row.tenant, row.id, String(saved.version), saved.kind],
    saved.payload_ciphertext,
  )
  const parsed = change.safeParse(JSON.parse(text))
  if (!parsed.success || parsed.data.kind !== saved.kind) throw Error('Invalid stored proposal')
  return parsed.data
}

function valid(value: Operation, now: Date, check?: PinCheck) {
  if (value.kind === 'reattempt') return deliveryWindow(now).some(d => d.date === value.date && d.eligible)
  if (value.kind === 'address_update') return check?.pin === value.pin && check.result === 'serviceable'
  return true
}

interface ProposalInput {
  version: string
  change: Change
  replace?: boolean
  prompt?: string
  pinCheck?: PinCheck
  expiresAt?: Date
}

export function saveProposal(store: Store, ref: Ref, input: ProposalInput) {
  return locked(store, ref, async (client, row) => {
    if (
      !eligible(row) ||
      row.version !== input.version ||
      !['open', 'collecting', 'awaiting_confirmation'].includes(row.state)
    )
      return null
    if (!row.identified && !row.hasInbound) return null
    if (!brandAllows(row.brand, input.change.kind)) return null
    const parsed = change.safeParse(input.change)
    if (!parsed.success) {
      await invalidateProposal(client, row)
      await client.query(
        `UPDATE conversations SET version=version+1,state='collecting',updated_at=clock_timestamp()
        WHERE tenant_id=$1 AND conversation_id=$2`,
        [row.tenant, row.id],
      )
      return null
    }
    const previous = await current(client, row)
    let value = parsed.data
    if (
      !input.replace &&
      previous?.kind === value.kind &&
      (value.kind === 'address_update' || value.kind === 'reattempt') &&
      !previous.expired &&
      ['draft', 'presented'].includes(previous.status)
    ) {
      value = { ...decode(store, row, previous), ...value }
    }
    return storeVersion(client, store, row, value, input)
  })
}

async function storeVersion(
  client: PoolClient,
  store: Store,
  row: Conversation,
  value: Change,
  input: Pick<ProposalInput, 'pinCheck' | 'prompt' | 'expiresAt'>,
) {
  const now = store.businessClock?.() ?? row.databaseTime
  const complete = operation.safeParse(value)
  const ready = !!input.prompt && complete.success && valid(complete.data, now, input.pinCheck)
  // Even an incomplete correction invalidates the previous confirmation.
  await invalidateProposal(client, row)
  const version = (row.proposal ?? 0) + 1
  const payload = store.config.seal(
    'proposal',
    [row.tenant, row.id, String(version), value.kind],
    JSON.stringify(value),
  )
  const inserted = await client.query<{ status: string }>(
    `WITH timing AS (SELECT $8::timestamptz<=clock_timestamp() AS expired)
      INSERT INTO proposals
      (tenant_id,conversation_id,version,kind,status,payload_ciphertext,presented_message_seq,expires_at)
      SELECT $1,$2,$3,$4,CASE WHEN expired THEN 'expired' ELSE $5 END,$6,
        CASE WHEN NOT coalesce(expired,false) THEN $7::bigint END,$8 FROM timing RETURNING status`,
    [
      row.tenant,
      row.id,
      version,
      value.kind,
      ready ? 'presented' : 'draft',
      payload,
      ready ? row.sequence : null,
      input.expiresAt,
    ],
  )
  const status = inserted.rows[0]!.status
  const present = status === 'presented'
  if (present) await append(client, store.config, row, 'assistant', input.prompt!, version)
  await client.query(
    `UPDATE conversations SET current_proposal_version=$3,state=$4,
      version=version+$5,updated_at=clock_timestamp() WHERE tenant_id=$1 AND conversation_id=$2`,
    [row.tenant, row.id, version, present ? 'awaiting_confirmation' : 'collecting', present ? 0 : 1],
  )
  if (status === 'expired') await event(client, row, 'proposal_expired', 'system', version)
  else await event(client, row, present ? 'proposal_presented' : 'proposal_drafted', 'assistant', version)
  return { version, presented: present }
}

export function loadProposal(store: Store, ref: Ref) {
  return locked(store, ref, async (client, row) => {
    if (!row.authorized || row.closed || row.suppressed) return null
    const saved = await current(client, row)
    if (!saved || saved.expired || !['draft', 'presented'].includes(saved.status)) return null
    return {
      version: saved.version,
      value: decode(store, row, saved),
      status: saved.status,
      corrected: saved.status === 'presented' && !!(await client.query(
        `SELECT 1 FROM proposals WHERE tenant_id=$1 AND conversation_id=$2 AND version<$3
          AND presented_message_seq IS NOT NULL LIMIT 1`, [ref.tenant, ref.id, saved.version],
      )).rowCount,
    }
  })
}

interface Confirmation {
  version: string
  proposal: number
  decision: 'confirm' | 'ambiguous' | 'decline'
  pinCheck?: PinCheck
  shipmentReattempt?: true
  addressIdentity?: string
  deliveryAction?: ConfirmedDeliveryAction
}

async function expireProposal(client: PoolClient, row: Conversation, saved: Saved) {
  await client.query(
    `UPDATE proposals SET status='expired'
        WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3`,
    [row.tenant, row.id, saved.version],
  )
  await client.query(
    `UPDATE conversations SET state='collecting',version=version+1,updated_at=clock_timestamp()
        WHERE tenant_id=$1 AND conversation_id=$2`,
    [row.tenant, row.id],
  )
  await event(client, row, 'proposal_expired', 'system', saved.version)
  return null
}

// Only an explicit decision captured against this exact prompt can create an action.
export function confirmProposal(store: Store, ref: Ref, input: Confirmation) {
  return locked(store, ref, async (client, row) => {
    if (input.decision !== 'confirm' || !row.authorized || row.suppressed || row.proposal !== input.proposal)
      return null
    const saved = await current(client, row)
    if (!saved || !brandAllows(row.brand, saved.kind)) return null
    const scopeAllowed = (scope: Ref['scope']) =>
      scope === 'evaluator' || (scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === row.tenant)
    if (input.shipmentReattempt && (!scopeAllowed(ref.scope) || saved.kind !== 'reattempt' ||
      !allowsReattempt(row.reasonCode) || row.ndrStatus?.toLowerCase() !== 'open')) return null
    if (input.addressIdentity !== undefined && (!input.addressIdentity || !scopeAllowed(ref.scope) || saved.kind !== 'address_update' ||
      !row.identified || row.reasonCode !== 'ADDRESS_ISSUE' || row.ndrStatus?.toLowerCase() !== 'open')) return null
    if (input.deliveryAction && (!scopeAllowed(ref.scope) || saved.kind !== input.deliveryAction ||
      !deliveryActionAllowed(input.deliveryAction, row.reasonCode) || row.ndrStatus?.toLowerCase() !== 'open')) return null
    if (ref.scope === 'demo' && (input.shipmentReattempt || input.addressIdentity !== undefined || input.deliveryAction)) {
      const resolved = await resolveConversationCredential(row, client, store.config, store.demoCredential)
      if (resolved.kind !== 'resolved') return null
    }
    if (saved.status === 'consumed') {
      if (input.addressIdentity !== undefined) {
        const value = decode(store, row, saved)
        if (value.kind !== 'address_update' || value.binding !== input.addressIdentity) return null
      }
      const existing = await client.query<{ action_id: string }>(
        `SELECT action_id FROM actions
        WHERE tenant_id=$1 AND conversation_id=$2 AND proposal_version=$3 AND (NOT $4 OR payload_version=1)
          AND address_wire=$5 AND delivery_wire=$6`,
        [row.tenant, row.id, input.proposal, input.shipmentReattempt === true, input.addressIdentity !== undefined, input.deliveryAction !== undefined],
      )
      return existing.rows[0]?.action_id ?? null
    }
    if (
      !eligible(row) ||
      row.version !== input.version ||
      row.state !== 'awaiting_confirmation' ||
      saved.status !== 'presented'
    )
      return null
    if ((input.deliveryAction || (input.shipmentReattempt && row.reasonCode === 'COD_NOT_READY')) && (await client.query(
      `SELECT 1 FROM actions WHERE tenant_id=$1 AND ndr_id=$2
        AND kind<>'opt_out' AND state IN ('pending','processing','uncertain','blocked') LIMIT 1`, [row.tenant, row.ndr],
    )).rowCount) return null
    const parsed = operation.safeParse(decode(store, row, saved))
    if (input.addressIdentity && (!parsed.success || parsed.data.kind !== 'address_update' ||
      parsed.data.binding !== input.addressIdentity)) return null
    if (parsed.success && !saved.expired && parsed.data.kind === 'address_update') {
      const result = input.pinCheck?.pin === parsed.data.pin ? input.pinCheck.result : 'unavailable'
      if (result !== 'serviceable') {
        if (result === 'unserviceable') {
          await storeVersion(client, store, row, input.addressIdentity
            ? { ...parsed.data, rejectedPin: parsed.data.pin } : parsed.data, {
            expiresAt: saved.expires_at ?? undefined,
          })
          await event(client, row, 'pin_unserviceable', 'system', saved.version)
        } else {
          await event(client, row, 'pin_unavailable', 'system', saved.version)
        }
        return null
      }
    }
    if (
      !parsed.success ||
      saved.expired ||
      !valid(parsed.data, store.businessClock?.() ?? row.databaseTime, input.pinCheck)
    ) {
      return expireProposal(client, row, saved)
    }
    const shipment = await client.query<{ awb: string }>(
      'SELECT awb FROM ndr_events WHERE tenant_id=$1 AND ndr_id=$2',
      [row.tenant, row.ndr],
    )
    const action = randomUUID()
    const awb = shipment.rows[0]!.awb
    const versioned = input.shipmentReattempt === true && parsed.data.kind === 'reattempt' && scopeAllowed(ref.scope)
    const addressWire = !!input.addressIdentity && parsed.data.kind === 'address_update'
    if ((versioned || addressWire || input.deliveryAction) && !isValidShipmentAwb(awb)) return null
    let frozen = JSON.stringify({ awb, ...parsed.data })
    if (addressWire && parsed.data.kind === 'address_update') {
      const { line, landmark, city, pin } = parsed.data
      frozen = freezeAddress(awb, { line, landmark, city, pin }, input.addressIdentity!)
    } else if (versioned && parsed.data.kind === 'reattempt') {
      frozen = freezeReattempt(awb, parsed.data.date, parsed.data.slot)
    } else if (input.deliveryAction) {
      frozen = freezeDeliveryAction(input.deliveryAction, awb)
    }
    const payload = store.config.seal(
      'action',
      [row.tenant, action, saved.kind],
      frozen,
    )
    const consumed = await client.query(
      `WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS at)
      UPDATE proposals SET status='consumed',consumed_at=decision.at FROM decision
      WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND status='presented'
        AND (expires_at IS NULL OR expires_at>decision.at)`,
      [row.tenant, row.id, saved.version],
    )
    if (!consumed.rowCount) return expireProposal(client, row, saved)
    await client.query(
      `INSERT INTO actions
      (action_id,tenant_id,ndr_id,conversation_id,proposal_version,kind,idempotency_key,payload_ciphertext,expected_version,payload_version${addressWire ? ',address_wire' : ''}${input.deliveryAction ? ',delivery_wire' : ''})
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint+1,$10${addressWire || input.deliveryAction ? ',true' : ''})`,
      [action, row.tenant, row.ndr, row.id, saved.version, saved.kind, randomUUID(), payload, row.version, versioned ? 1 : 0],
    )
    await client.query(
      `UPDATE conversations SET state='action_pending',action_version=version+1,version=version+1,updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND conversation_id=$2`,
      [row.tenant, row.id],
    )
    await event(client, row, 'action_created', 'customer', saved.version, action)
    return action
  })
}
