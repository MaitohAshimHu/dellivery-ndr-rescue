// Explicit local-only synthetic demonstration seeder.
// Refuses non-loopback hosts, non-demo/test databases, missing opt-in flags, and external fetch calls.
import { randomUUID } from 'node:crypto'
import { createPool } from '../server/db.ts'
import { conversations, takeOver } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { confirmProposal, saveProposal } from '../server/persistence/proposals.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { close, event, locked, readConversation, type Ref, type Store } from '../server/persistence/records.ts'
import { recordStop } from '../server/persistence/suppressions.ts'
import { operatorUsername } from '../server/persistence/browser-operators.ts'
import { deliveryWindow } from '../server/window.ts'
import { opsReasons, type OpsLanguage, type OpsReason } from '../shared/ops.ts'

const brands = ['Kora Apparel', 'Meridian Home', 'Surya Electronics', 'Nila Essentials', 'Verve Footwear'] as const
const languages: readonly (OpsLanguage | null)[] = ['en', 'hinglish', 'hi', 'ta', null]

function parseArgs(argv: string[]) {
  let allowLocalDemo = false
  let tenant = 'demo-ops-local'
  let operatorA: string | undefined
  let operatorB: string | undefined
  for (const arg of argv) {
    if (arg === '--allow-local-demo') allowLocalDemo = true
    else if (arg.startsWith('--tenant=')) tenant = arg.slice('--tenant='.length)
    else if (arg.startsWith('--operator-a=')) operatorA = arg.slice('--operator-a='.length)
    else if (arg.startsWith('--operator-b=')) operatorB = arg.slice('--operator-b='.length)
    else throw Error(`Unsupported argument: ${arg}`)
  }
  if (!allowLocalDemo) throw Error('Pass --allow-local-demo explicitly')
  if (process.env.DEMO_SEED_ALLOW_SYNTHETIC !== 'true') {
    throw Error('Set DEMO_SEED_ALLOW_SYNTHETIC=true explicitly')
  }
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(tenant)) throw Error('Invalid demo tenant identifier')
  const opA = operatorA ? operatorUsername.parse(operatorA) : undefined
  const opB = operatorB ? operatorUsername.parse(operatorB) : undefined
  return { tenant, opA, opB }
}

function assertSafeLocalDatabase() {
  const raw = process.env.DATABASE_URL
  if (!raw) throw Error('Missing DATABASE_URL')
  const url = new URL(raw)
  const dbName = url.pathname.replace(/^\//, '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid database protocol')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw Error('Refusing non-loopback database host')
  }
  if (url.search || url.hash) throw Error('Refusing database URL with query or fragment')
  if (!/^rescue_(?:demo|test)(?:_[a-z0-9_]+)?$/.test(dbName)) {
    throw Error('Database name must match rescue_demo* or rescue_test*')
  }
}

type Scenario =
  | 'bot_open'
  | 'bot_collecting'
  | 'bot_proposal_reattempt'
  | 'bot_proposal_address'
  | 'bot_proposal_prepaid'
  | 'unassigned_handoff'
  | 'assigned_a'
  | 'assigned_b'
  | 'suppressed_stop'
  | 'review_uncertain'
  | 'review_blocked'
  | 'resolved_booked'
  | 'resolved_rto'
  | 'resolved_payment_pending'

const customerReply: Record<OpsLanguage, string> = {
  en: 'Tomorrow morning works for me, please check.',
  hinglish: 'Kal subah delivery theek rahegi, please check karo.',
  hi: 'कल सुबह डिलीवरी ठीक रहेगी, कृपया देखें।',
  ta: 'நாளை காலை டெலிவரி வசதியாக இருக்கும், பார்க்கவும்.',
}

const scenarios: readonly Scenario[] = [
  'bot_open',
  'bot_proposal_reattempt',
  'bot_proposal_address',
  'bot_proposal_prepaid',
  'unassigned_handoff',
  'unassigned_handoff',
  'assigned_a',
  'assigned_b',
  'suppressed_stop',
  'suppressed_stop',
  'review_uncertain',
  'review_blocked',
  'resolved_booked',
  'resolved_rto',
  'resolved_payment_pending',
  'bot_collecting',
  ...Array.from({ length: 16 }, (): Scenario => 'bot_open'),
]

async function lookupOperatorId(store: Store, tenant: string, username?: string) {
  if (!username) return null
  const { rows: [row] } = await store.pool.query<{ operator_id: string }>(
    `SELECT operator_id FROM browser_operators
     WHERE tenant_id=$1 AND scope='demo' AND username=$2 AND disabled_at IS NULL`,
    [tenant, username],
  )
  return row?.operator_id ?? null
}

async function seedDemo() {
  const { tenant, opA, opB } = parseArgs(process.argv.slice(2))
  assertSafeLocalDatabase()
  const config = persistenceConfig()
  const pool = createPool({ statement_timeout: 5000, lock_timeout: 2000 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw Error('External network disabled during synthetic demo seeding') }

  try {
    const store: Store = { pool, config }
    const chat = conversations(pool, config)
    const credentialFingerprint = config.digest('tenant', `synthetic-demo-tenant:${tenant}`)
    await pool.query(
      `INSERT INTO tenants(tenant_id,scope,credential_fingerprint)
       VALUES ($1,'demo',$2)
       ON CONFLICT (tenant_id) DO NOTHING`,
      [tenant, credentialFingerprint],
    )
    const { rows: [tenantRow] } = await pool.query<{ scope: string; disabled_at: Date | null; credential_fingerprint: Buffer | null }>(
      'SELECT scope,disabled_at,credential_fingerprint FROM tenants WHERE tenant_id=$1',
      [tenant],
    )
    if (!tenantRow || tenantRow.scope !== 'demo' || tenantRow.disabled_at || !tenantRow.credential_fingerprint) {
      throw Error('Target tenant must be an enabled bound demo tenant')
    }
    const binding = { tenant, credentialFingerprint: tenantRow.credential_fingerprint }
    const operatorAId = await lookupOperatorId(store, tenant, opA)
    const operatorBId = await lookupOperatorId(store, tenant, opB)

    let created = 0
    let skipped = 0
    let assigned = 0
    let stopSourceRef: Ref | null = null
    const eligibleDate = deliveryWindow(new Date()).find(day => day.eligible)?.date
    if (!eligibleDate) throw Error('No eligible IST delivery date found')
    const sharedStopCustomer = config.digest('customer', tenant, 'synthetic-shared-stop-customer')

    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[i]!
      const num = String(i + 1).padStart(3, '0')
      const ndrId = `demo-ndr-${num}`
      const awb = `AWBDEMO${num}`
      const brand = brands[i % brands.length]!
      const language = languages[i % languages.length]!
      const reasonCode: OpsReason =
        scenario === 'bot_proposal_address' ? 'ADDRESS_ISSUE'
          : scenario === 'bot_proposal_prepaid' || scenario === 'resolved_payment_pending' ? 'COD_NOT_READY'
            : scenario === 'resolved_rto' ? 'CUSTOMER_REFUSED'
              : scenario === 'bot_proposal_reattempt' || scenario === 'review_uncertain' || scenario === 'resolved_booked'
                ? 'CUSTOMER_NOT_REACHABLE'
                : opsReasons[i % opsReasons.length]!
      const customerRef = scenario === 'suppressed_stop'
        ? sharedStopCustomer
        : config.digest('customer', tenant, `synthetic-customer-${num}`)
      const attemptMinutesAgo = 20 + i * 37

      await pool.query(
        `INSERT INTO ndr_events
         (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
         VALUES ($1,$2,$3,$4,clock_timestamp()-$5 * interval '1 minute',$6,'open',$7,$8)
         ON CONFLICT (tenant_id,ndr_id) DO NOTHING`,
        [tenant, ndrId, awb, reasonCode, attemptMinutesAgo, brand, language, customerRef],
      )

      const opening = await openDemoConversation(store, binding, ndrId)
      const { rows: [conv] } = await pool.query<{ id: string }>(
        'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
        [tenant, ndrId],
      )
      if (!conv) continue
      const ref: Ref = { tenant, scope: 'demo', id: conv.id }

      if (opening !== 'created') {
        skipped++
        // Allow re-running with --operator-a/--operator-b to assign seeded handoffs safely.
        if (scenario === 'assigned_a' && operatorAId) {
          const row = await chat.load(ref)
          if (row && !row.closed && !row.suppressed && row.owner === 'human' && row.ownerRef === null) {
            if (await chat.takeover(ref, row.version, operatorAId)) assigned++
          }
        }
        if (scenario === 'assigned_b' && operatorBId) {
          const row = await chat.load(ref)
          if (row && !row.closed && !row.suppressed && row.owner === 'human' && row.ownerRef === null) {
            if (await chat.takeover(ref, row.version, operatorBId)) assigned++
          }
        }
        continue
      }
      created++

      const langKey: OpsLanguage = language ?? 'en'
      if (scenario === 'bot_collecting' || scenario === 'unassigned_handoff' || scenario === 'assigned_a' || scenario === 'assigned_b') {
        await chat.inbound(ref, customerReply[langKey], langKey)
      }

      if (scenario === 'bot_proposal_reattempt') {
        await chat.inbound(ref, customerReply[langKey], langKey)
        const loaded = await chat.load(ref)
        if (loaded) {
          await saveProposal(store, ref, {
            version: loaded.version,
            change: { kind: 'reattempt', date: eligibleDate, slot: 'morning' },
            prompt: `Please confirm ${eligibleDate} morning (IST).`,
          })
        }
      } else if (scenario === 'bot_proposal_address') {
        await chat.inbound(ref, 'Synthetic lane, near gate, Pune, 411001', 'en')
        const loaded = await chat.load(ref)
        if (loaded) {
          await saveProposal(store, ref, {
            version: loaded.version,
            change: {
              kind: 'address_update',
              line: '12 Synthetic Demo Lane',
              landmark: 'Near Synthetic Park',
              city: 'Pune',
              pin: '411001',
            },
            pinCheck: { pin: '411001', result: 'serviceable' },
            prompt: 'House and street: 12 Synthetic Demo Lane\nLandmark: Near Synthetic Park\nCity: Pune\nPIN: 411001',
          })
        }
      } else if (scenario === 'bot_proposal_prepaid') {
        await chat.inbound(ref, 'Switch to prepaid please', 'en')
        const loaded = await chat.load(ref)
        if (loaded) {
          await saveProposal(store, ref, {
            version: loaded.version,
            change: { kind: 'prepaid' },
            prompt: 'Switch this shipment from cash on delivery to prepaid?',
          })
        }
      } else if (scenario === 'unassigned_handoff') {
        await locked(store, ref, (client, row) => takeOver(client, row, null))
      } else if (scenario === 'assigned_a') {
        await locked(store, ref, (client, row) => takeOver(client, row, operatorAId))
        if (operatorAId) {
          assigned++
          const row = await chat.load(ref)
          if (row) {
            await chat.reply(ref, row.version, 'An operations desk agent is now reviewing your delivery details and will share an update shortly.', operatorAId)
          }
        }
      } else if (scenario === 'assigned_b') {
        await locked(store, ref, (client, row) => takeOver(client, row, operatorBId))
        if (operatorBId) {
          assigned++
          const row = await chat.load(ref)
          if (row) {
            await chat.reply(ref, row.version, 'Please share your preferred delivery date and time slot (morning, afternoon or evening, IST). We will verify availability before confirming.', operatorBId)
          }
        }
      } else if (scenario === 'suppressed_stop') {
        // Open both linked shipments first so STOP demonstrates cross-shipment closure in the Suppressed queue.
        if (!stopSourceRef) stopSourceRef = ref
      } else if (scenario === 'review_uncertain') {
        await chat.inbound(ref, 'Tomorrow evening please', 'en')
        const loaded = await chat.load(ref)
        if (loaded) {
          const prop = await saveProposal(store, ref, {
            version: loaded.version,
            change: { kind: 'reattempt', date: eligibleDate, slot: 'evening' },
            prompt: `Please confirm ${eligibleDate} evening (IST).`,
          })
          const presented = await chat.load(ref)
          if (prop?.presented && presented) {
            const actionId = await confirmProposal(store, ref, {
              version: presented.version,
              proposal: prop.version,
              decision: 'confirm',
            })
            if (actionId) {
              const lease = randomUUID()
              await pool.query(
                `UPDATE actions SET state='processing',lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',
                  dispatch_started_at=clock_timestamp(),attempt_count=1 WHERE action_id=$1`,
                [actionId, lease],
              )
              await pool.query(
                `UPDATE actions SET state='uncertain',outcome_code='unconfirmed',lease_token=NULL,lease_expires_at=NULL
                 WHERE action_id=$1`,
                [actionId],
              )
              await locked(store, ref, async (client, row) => {
                await client.query(`UPDATE conversations SET state='needs_review' WHERE tenant_id=$1 AND conversation_id=$2`,
                  [row.tenant, row.id])
                await event(client, row, 'action_uncertain', 'system', prop.version, actionId)
              })
            }
          }
        }
      } else if (scenario === 'review_blocked') {
        await chat.inbound(ref, 'Change delivery to tomorrow afternoon', 'en')
        const loaded = await chat.load(ref)
        if (loaded) {
          const prop = await saveProposal(store, ref, {
            version: loaded.version,
            change: { kind: 'reattempt', date: eligibleDate, slot: 'afternoon' },
            prompt: `Please confirm ${eligibleDate} afternoon (IST).`,
          })
          const presented = await chat.load(ref)
          if (prop?.presented && presented) {
            const actionId = await confirmProposal(store, ref, {
              version: presented.version,
              proposal: prop.version,
              decision: 'confirm',
            })
            if (actionId) {
              const lease = randomUUID()
              await pool.query(
                `UPDATE actions SET state='processing',lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',
                  updated_at=clock_timestamp() WHERE action_id=$1`,
                [actionId, lease],
              )
              await pool.query(
                `UPDATE actions SET state='blocked',block_reason='review',lease_token=NULL,lease_expires_at=NULL,
                  updated_at=clock_timestamp() WHERE action_id=$1`,
                [actionId],
              )
              await locked(store, ref, async (client, row) => {
                await client.query(`UPDATE conversations SET state='needs_review' WHERE tenant_id=$1 AND conversation_id=$2`,
                  [row.tenant, row.id])
                await event(client, row, 'action_blocked', 'system', prop.version, actionId)
              })
            }
          }
        }
      } else if (scenario === 'resolved_booked' || scenario === 'resolved_rto' || scenario === 'resolved_payment_pending') {
        await chat.inbound(ref, 'Synthetic confirmation received.', 'en')
        const closeReason = scenario === 'resolved_rto' ? 'rto' : scenario === 'resolved_payment_pending' ? 'payment_pending' : 'resolved'
        await locked(store, ref, async (client, row) => {
          await close(client, config, row, closeReason)
        })
      }
    }

    if (stopSourceRef) {
      await recordStop(store, stopSourceRef, false, 'en')
    }

    // Spread updated_at deterministically so inbox ordering and pagination look realistic.
    await pool.query(
      `WITH ranked AS (
        SELECT conversation_id, row_number() OVER (ORDER BY ndr_id ASC) AS rn
        FROM conversations WHERE tenant_id=$1 AND scope='demo'
      )
      UPDATE conversations c
      SET updated_at = clock_timestamp() - (r.rn * interval '3 minutes')
      FROM ranked r WHERE c.tenant_id=$1 AND c.conversation_id=r.conversation_id`,
      [tenant],
    )

    console.log(JSON.stringify({
      ok: true,
      tenant,
      created,
      skipped,
      assigned,
      total_scenarios: scenarios.length,
      note: 'Synthetic demo records only. No external TMS or AI calls were made.',
    }))
  } finally {
    globalThis.fetch = originalFetch
    await pool.end()
  }
}

seedDemo().catch(error => {
  console.error(error instanceof Error ? error.message : 'Synthetic demo seeding failed')
  process.exitCode = 1
})
