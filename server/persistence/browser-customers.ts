import type { Pool, PoolClient } from 'pg'
import { isStop } from '../conversation-intent.ts'
import { browserTokenPattern, newBrowserToken } from './browser-operators.ts'
import { conversations } from './conversations.ts'
import { inTransaction, readConversation, type Ref, type Store } from './records.ts'
import { recordStop } from './suppressions.ts'

const grantSeconds = 5 * 60
export const customerSessionSeconds = 2 * 60 * 60
type Target = { tenant: string; id: string }
const demoRef = (target: Target): Ref => ({ ...target, scope: 'demo' })

async function lockDemoTenant(client: PoolClient, tenant: string) {
  // Follow the conversation lifecycle order. No auth row lock may precede this lock.
  const result = await client.query(`SELECT 1 FROM tenants WHERE tenant_id=$1 AND scope='demo'
    AND disabled_at IS NULL AND credential_fingerprint IS NOT NULL FOR UPDATE`, [tenant])
  return result.rowCount === 1
}

async function activeConversation(db: Pool | PoolClient, ref: Ref, lock = false) {
  const row = await readConversation(db, ref, lock)
  return !!row?.authorized && row.identified && !row.closed && !row.suppressed
}

export function customerAuth(store: Store) {
  const { pool, config } = store
  const sessionDigest = (token: string) => config.digest('browser-customer', token)
  const grantDigest = (token: string) => config.digest('browser-grant', token)

  // Internal only. The caller must already have verified the recipient and delivery channel.
  async function issueGrant(ref: Ref) {
    if (ref.scope !== 'demo') return null
    return inTransaction(pool, async client => {
      if (!await lockDemoTenant(client, ref.tenant) || !await activeConversation(client, ref, true)) return null
      const token = newBrowserToken()
      await client.query(`INSERT INTO browser_customer_grants(token_digest,tenant_id,conversation_id,expires_at)
        VALUES ($1,$2,$3,clock_timestamp()+$4 * interval '1 second')`, [grantDigest(token), ref.tenant, ref.id, grantSeconds])
      return token
    })
  }

  async function revokeGrant(token: string) {
    if (!browserTokenPattern.test(token)) return false
    const result = await pool.query(`UPDATE browser_customer_grants SET revoked_at=clock_timestamp()
      WHERE token_digest=$1 AND revoked_at IS NULL AND redeemed_at IS NULL`, [grantDigest(token)])
    return result.rowCount === 1
  }

  async function logout(token?: string, db: Pool | PoolClient = pool) {
    if (!token || !browserTokenPattern.test(token)) return
    await db.query(`UPDATE browser_customer_sessions SET revoked_at=clock_timestamp()
      WHERE token_digest=$1 AND revoked_at IS NULL`, [sessionDigest(token)])
  }

  async function exchange(grant: string, previous?: string) {
    if (!browserTokenPattern.test(grant)) return null
    const digest = grantDigest(grant)
    return inTransaction(pool, async client => {
      const { rows: [target] } = await client.query<Target>(`SELECT tenant_id AS tenant,conversation_id AS id
        FROM browser_customer_grants WHERE token_digest=$1 AND expires_at>clock_timestamp()
          AND revoked_at IS NULL AND redeemed_at IS NULL`, [digest])
      if (!target || !await lockDemoTenant(client, target.tenant)) return null
      const ref = demoRef(target)
      if (!await activeConversation(client, ref, true)) return null
      const consumed = await client.query(`UPDATE browser_customer_grants SET redeemed_at=clock_timestamp()
        WHERE token_digest=$1 AND tenant_id=$2 AND conversation_id=$3 AND expires_at>clock_timestamp()
          AND revoked_at IS NULL AND redeemed_at IS NULL`, [digest, ref.tenant, ref.id])
      if (!consumed.rowCount) return null
      const token = newBrowserToken()
      await client.query(`INSERT INTO browser_customer_sessions(token_digest,tenant_id,conversation_id,expires_at)
        VALUES ($1,$2,$3,clock_timestamp()+$4 * interval '1 second')`, [sessionDigest(token), ref.tenant, ref.id, customerSessionSeconds])
      await logout(previous, client)
      return { token, ref }
    })
  }

  async function findSession(db: Pool | PoolClient, token: string, lock = false) {
    const { rows } = await db.query<Target>(`SELECT s.tenant_id AS tenant,s.conversation_id AS id
      FROM browser_customer_sessions s JOIN tenants t USING (tenant_id,scope)
      JOIN conversations c USING (tenant_id,scope,conversation_id)
      WHERE s.token_digest=$1 AND s.expires_at>clock_timestamp() AND s.revoked_at IS NULL
        AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL AND c.revoked_at IS NULL
      ${lock ? 'FOR UPDATE OF s' : ''}`, [sessionDigest(token)])
    return rows[0] ? demoRef(rows[0]) : null
  }

  async function resolve(token?: string) {
    if (!token || !browserTokenPattern.test(token)) return null
    const ref = await findSession(pool, token)
    if (!ref || !await activeConversation(pool, ref)) return null
    return ref
  }

  async function stop(token: string | undefined, text: string) {
    if (!token || !browserTokenPattern.test(token) || !isStop(text)) return false
    return inTransaction(pool, async client => {
      const candidate = await findSession(client, token)
      if (!candidate || !await lockDemoTenant(client, candidate.tenant)) return false
      // Recheck expiry and revocation after waiting. Keep the session row locked through STOP.
      const ref = await findSession(client, token, true)
      if (!ref) return false
      return (await recordStop({ ...store, transactionClient: client }, ref))?.suppressed === true
    })
  }

  // Limited human-owned inbound flow (plus STOP). Automated customer write-back stays disabled.
  async function inbound(token: string | undefined, text: string): Promise<'suppressed' | 'accepted' | 'human_required' | 'unauthorized'> {
    if (!token || !browserTokenPattern.test(token)) return 'unauthorized'
    if (isStop(text)) return await stop(token, text) ? 'suppressed' : 'unauthorized'
    return inTransaction(pool, async client => {
      const candidate = await findSession(client, token)
      if (!candidate || !await lockDemoTenant(client, candidate.tenant)) return 'unauthorized'
      const ref = await findSession(client, token, true)
      if (!ref) return 'unauthorized'
      const row = await readConversation(client, ref, true)
      if (!row?.authorized || !row.identified || row.closed || row.suppressed) return 'unauthorized'
      if (row.owner !== 'human') return 'human_required'
      const result = await conversations(pool, config, { ...store, transactionClient: client }).inbound(ref, text)
      if (result.suppressed) return 'suppressed'
      return result.accepted ? 'accepted' : 'unauthorized'
    })
  }

  async function resolveInTransaction(db: Pool | PoolClient, token?: string, lock = false) {
    if (!token || !browserTokenPattern.test(token)) return null
    return findSession(db, token, lock)
  }

  return { issueGrant, revokeGrant, exchange, resolve, resolveInTransaction, logout, stop, inbound }
}

export async function pruneBrowserAuth(pool: Pool) {
  const tables = ['browser_operator_sessions', 'browser_customer_sessions', 'browser_customer_grants'] as const
  return inTransaction(pool, async client => {
    let removed = 0
    for (const table of tables) {
      // Table names are fixed by this module. Keep each maintenance invocation bounded.
      const result = await client.query(`WITH expired AS (SELECT token_digest FROM ${table}
        WHERE expires_at<=statement_timestamp() ORDER BY expires_at,token_digest LIMIT 100 FOR UPDATE SKIP LOCKED)
        DELETE FROM ${table} USING expired WHERE ${table}.token_digest=expired.token_digest`)
      removed += result.rowCount ?? 0
    }
    return removed
  })
}
