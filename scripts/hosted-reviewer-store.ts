import type { PoolClient } from 'pg'
import { openingCopy } from '../server/conversation-copy.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { openingMessage, takeOver } from '../server/persistence/conversations.ts'
import { reviewerTenant as tenant } from '../server/persistence/demo-binding.ts'
import type { Config } from '../server/persistence/protection.ts'
import { cancelJobs, event, inTransaction, readConversation, type Store } from '../server/persistence/records.ts'

const brand = 'Synthetic reviewer'
const cases = [
  ['001', 'en', 'CUSTOMER_NOT_REACHABLE'],
  ['002', 'hinglish', 'CUSTOMER_NOT_REACHABLE'],
  ['003', 'hi', 'CUSTOMER_NOT_REACHABLE'],
  ['004', 'ta', 'CUSTOMER_NOT_REACHABLE'],
  ['005', 'en', 'CUSTOMER_NOT_REACHABLE'],
  ['006', 'en', 'CUSTOMER_NOT_REACHABLE'],
  ['007', 'en', 'ADDRESS_ISSUE'],
  ['008', 'en', 'COD_NOT_READY'],
] as const

function fixture(config: Config, [number, language, reason]: typeof cases[number]) {
  // A stable, keyed UUIDv8 binds the conversation itself, even across a retry after an unknown commit.
  const bytes = config.digest('ndr', tenant, 'reviewer-conversation-v1', number)
  bytes[6] = 0x80 | (bytes[6]! & 0x0f)
  bytes[8] = 0x80 | (bytes[8]! & 0x3f)
  const id = bytes.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  return {
    number, language, reason, tenant, scope: 'demo' as const, id,
    ndr: 'reviewer-ndr-' + number, awb: 'REVIEWER' + number,
    customer: config.digest('customer', tenant, 'reviewer-fixture-v1', number),
  }
}
type Fixture = ReturnType<typeof fixture>

async function createFixture(client: PoolClient, config: Config, item: Fixture) {
  await client.query(`INSERT INTO ndr_events
    (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
    VALUES ($1,$2,$3,$4,now(),$5,'open',$6,$7)`,
  [tenant, item.ndr, item.awb, item.reason, brand, item.language, item.customer])
  await client.query(`INSERT INTO conversations (tenant_id,scope,conversation_id,ndr_id,language)
    VALUES ($1,'demo',$2,$3,$4)`, [tenant, item.id, item.ndr, item.language])
  await event(client, item, 'conversation_started')
  const row = await readConversation(client, item, true)
  if (!row || !await openingMessage(client, config, row, openingCopy(item.reason, item.language), false)) throw Error()
  if (item.number === '005') await takeOver(client, row, null)
}

// The tenant lock serializes lifecycle changes. Never fill gaps in an existing tenant.
async function verifyFixtures(client: PoolClient, fixtures: Fixture[]) {
  const result = await client.query(`SELECT n.ndr_id,n.awb,n.reason_code,n.customer_ref,n.preferred_language,n.status,n.brand,
      c.conversation_id,c.scope,c.owner,
      EXISTS (SELECT FROM messages m WHERE m.tenant_id=n.tenant_id AND m.conversation_id=c.conversation_id
        AND m.sequence_no=1 AND m.actor='assistant' AND m.proposal_version IS NULL
        AND (m.content_ciphertext IS NOT NULL OR c.closed_at IS NOT NULL)) AS opened
    FROM ndr_events n LEFT JOIN conversations c USING (tenant_id,ndr_id)
    WHERE n.tenant_id=$1 ORDER BY n.ndr_id LIMIT 9 FOR UPDATE OF n`, [tenant])
  if (result.rowCount !== fixtures.length) throw Error()
  for (const [index, f] of fixtures.entries()) {
    const row = result.rows[index]
    if (row.ndr_id !== f.ndr || row.awb !== f.awb || !row.customer_ref?.equals(f.customer) ||
        row.reason_code !== f.reason || row.preferred_language !== f.language || row.brand !== brand ||
        row.status !== 'open' || row.conversation_id !== f.id || row.scope !== 'demo' || !row.opened ||
        (f.number === '005' && row.owner !== 'human')) throw Error()
  }
}

async function unused(client: PoolClient, config: Config, item: Fixture) {
  const row = await readConversation(client, item)
  if (!row || row.sequence !== '2' || row.hasInbound || row.language !== item.language ||
      row.state !== 'open' || row.proposal !== null || row.ownerRef !== null ||
      row.owner !== (item.number === '005' ? 'human' : 'bot')) return false
  // A session or grant can be pruned. Require exactly the original encrypted greeting as well.
  const { rows: [opening] } = await client.query<{ content_ciphertext: Buffer }>(`SELECT content_ciphertext
    FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=1 AND actor='assistant'
    AND NOT EXISTS (SELECT FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no<>1)
    AND NOT EXISTS (SELECT FROM browser_customer_grants WHERE tenant_id=$1 AND conversation_id=$2
      AND revoked_at IS NULL AND expires_at>clock_timestamp() AND redeemed_at IS NULL)
    AND NOT EXISTS (SELECT FROM browser_customer_sessions WHERE tenant_id=$1 AND conversation_id=$2
      AND revoked_at IS NULL AND expires_at>clock_timestamp())`, [tenant, item.id])
  return !!opening && config.open('message', [tenant, item.id, '1', 'assistant'], opening.content_ciphertext)
    === openingCopy(item.reason, item.language)
}

export function reviewerAdmin({ pool, config }: Store) {
  const fingerprint = config.digest('tenant', 'hosted-reviewer-v1', tenant)
  const fixtures = cases.map(entry => fixture(config, entry))
  const auth = customerAuth({ pool, config })

  async function binding(client: PoolClient) {
    const { rows: [row] } = await client.query<{ disabled: boolean }>(`SELECT disabled_at IS NOT NULL AS disabled
      FROM tenants WHERE tenant_id=$1 AND scope='demo' AND credential_fingerprint=$2 FOR UPDATE`, [tenant, fingerprint])
    if (!row) throw Error()
    return row.disabled ? 'disabled' : 'enabled'
  }

  function seed() {
    return inTransaction(pool, async client => {
      const inserted = await client.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint)
        VALUES ($1,'demo',$2) ON CONFLICT DO NOTHING`, [tenant, fingerprint])
      if (await binding(client) !== 'enabled') throw Error()
      if (inserted.rowCount) {
        for (const item of fixtures) await createFixture(client, config, item)
      }
      await verifyFixtures(client, fixtures)
    })
  }

  function status() {
    return inTransaction(pool, async client => {
      const state = await binding(client)
      await verifyFixtures(client, fixtures)
      return state
    })
  }

  async function issue(number: string) {
    const item = fixtures.find(f => f.number === number)
    if (!item) throw Error()
    return auth.issueGrant(item, async client => {
      if (await binding(client) !== 'enabled') return false
      await verifyFixtures(client, fixtures)
      return unused(client, config, item)
    })
  }

  function disable() {
    return inTransaction(pool, async client => {
      await binding(client)
      await verifyFixtures(client, fixtures)
      for (const item of fixtures) {
        const row = await readConversation(client, item, true)
        if (!row) throw Error()
        await cancelJobs(client, row, 'revoked')
      }
      for (const table of ['browser_customer_grants', 'browser_customer_sessions', 'browser_operator_sessions']) {
        await client.query(`UPDATE ${table} SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND revoked_at IS NULL`, [tenant])
      }
      await client.query('UPDATE browser_operators SET disabled_at=clock_timestamp() WHERE tenant_id=$1 AND disabled_at IS NULL', [tenant])
      await client.query('UPDATE tenants SET disabled_at=clock_timestamp() WHERE tenant_id=$1 AND disabled_at IS NULL', [tenant])
    })
  }

  return { seed, status, issue, disable, revoke: auth.revokeGrant }
}
