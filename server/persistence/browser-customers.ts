import { isSandboxDesk, localSyntheticTenant, providerExcluded } from './demo-binding.ts'
import type { Pool, PoolClient } from 'pg'
import type { CustomerHistory, CustomerMessage } from '../../shared/customer.ts'
import { defaultMessagesLimit } from '../../shared/ops.ts'
import { openingReasons } from '../ndr-policy.ts'
import { isStop, storedLanguage } from '../conversation-intent.ts'
import { browserTokenPattern, newBrowserToken } from './browser-operators.ts'
import { conversations } from './conversations.ts'
import { policy } from './protection.ts'
import { conversationSuppressionSql, inTransaction, readConversation, type Ref, type Store } from './records.ts'
import { recordStop } from './suppressions.ts'

const grantSeconds = 5 * 60
export const customerSessionSeconds = 2 * 60 * 60
type Target = { tenant: string; id: string }
const demoRef = (target: Target): Ref => ({ ...target, scope: 'demo' })
const liveSessionSql = `FROM browser_customer_sessions s JOIN tenants t USING (tenant_id,scope)
  JOIN conversations c USING (tenant_id,scope,conversation_id)`
const liveSessionFilter = `s.token_digest=$1 AND s.scope='demo' AND s.expires_at>clock_timestamp()
  AND s.revoked_at IS NULL AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL AND c.revoked_at IS NULL`

type HistoryInput = { after_seq?: string; before_seq?: string; limit?: number }
type HistoryRow = {
  tenant_id: string
  conversation_id: string
  awb: string
  language: string | null
  preferred_language: string | null
  state: string
  owner: 'bot' | 'human'
  assigned: boolean
  closed: boolean
  suppressed: boolean
  matches: boolean
  sequence: string | null
  sender: CustomerMessage['sender'] | null
  created_at: Date | null
  content: Buffer | null
}
type HistoryResult = { kind: 'ok'; data: CustomerHistory } | { kind: 'unauthorized' } | { kind: 'conversation_changed' }

function customerSupport(row: HistoryRow, automated: boolean): CustomerHistory['support'] {
  if (row.closed) return null
  if (row.owner === 'human') return row.assigned ? 'human' : 'waiting'
  return automated ? 'automated' : 'unavailable'
}

function customerMessage(store: Store, row: HistoryRow): CustomerMessage | null {
  if (!row.sequence || !row.sender || !row.created_at) return null
  const base = { sequence: row.sequence, sender: row.sender, created_at: row.created_at.toISOString() }
  if (!row.content) return { ...base, text: null, retention: 'expired' }
  try {
    const text = store.config.open('message', [row.tenant_id, row.conversation_id, row.sequence, row.sender], row.content)
    return { ...base, text, retention: 'available' }
  } catch {
    return { ...base, text: null, retention: 'unavailable' }
  }
}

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

// Only the separately configured staff sandbox route supplies this capability.
// Normal customer sessions and the anonymous desk never accept operator tokens.
export function customerAuth(store: Store, sandboxOperatorIds?: readonly string[]) {
  const { pool, config } = store
  // The normal session check also runs under the tenant lock at pre-dispatch.
  // A desk turn additionally needs its original registered shipment and live assignment.
  const assigned = store.demoCredential && isSandboxDesk(store.demoCredential.tenant)
    ? ` AND EXISTS (SELECT FROM sandbox_cases f JOIN sandbox_desks d USING(tenant_id,batch_id)
        JOIN ndr_events e USING(tenant_id,ndr_id)
        WHERE f.tenant_id=s.tenant_id AND f.conversation_id=s.conversation_id AND f.ndr_id=c.ndr_id
          AND f.awb=e.awb AND f.customer_ref=e.customer_ref AND d.ended_at IS NULL AND d.retired_at IS NULL
          AND d.expires_at>clock_timestamp() AND d.operator_id IS NOT NULL)` : ''
  const binding = store.demoCredential
  const staff = sandboxOperatorIds !== undefined
  const staffAllowed = binding && !isSandboxDesk(binding.tenant) && !providerExcluded(binding.tenant) &&
    binding.tenant !== localSyntheticTenant
  const staffFilter = (offset: number) => `s.token_digest=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND o.disabled_at IS NULL AND o.operator_id=ANY($${offset}::uuid[]) AND s.tenant_id=$${offset + 1}
    AND t.scope='demo' AND t.disabled_at IS NULL AND t.credential_fingerprint=$${offset + 2}
    AND c.revoked_at IS NULL AND n.customer_ref IS NOT NULL AND n.reason_code=ANY($${offset + 3}::text[])
    AND lower(n.status)='open' AND n.awb !~* '^SAMPLE[0-9]+$'`
  const staffParams = staff && staffAllowed
    ? [sandboxOperatorIds, binding.tenant, config.digest('tenant', binding.apiKey), openingReasons] : []
  const staffSql = `FROM browser_operator_sessions s JOIN browser_operators o USING (tenant_id,operator_id)
    JOIN tenants t ON t.tenant_id=o.tenant_id AND t.scope=o.scope
    JOIN conversations c ON c.tenant_id=t.tenant_id AND c.scope=t.scope AND c.conversation_id=$2::uuid`
  const sessionDigest = (token: string) => config.digest('browser-customer', token)
  const grantDigest = (token: string) => config.digest('browser-grant', token)

  // Internal only. The caller must already have verified the recipient and delivery channel.
  async function issueGrant(ref: Ref, verifyTarget?: (client: PoolClient) => Promise<boolean>) {
    if (ref.scope !== 'demo' || isSandboxDesk(ref.tenant)) return null
    return inTransaction(pool, async client => {
      if (!await lockDemoTenant(client, ref.tenant) || !await activeConversation(client, ref, true)) return null
      if (verifyTarget && !await verifyTarget(client)) return null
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

  async function logout(
    token?: string,
    db: Pool | PoolClient = pool,
    binding?: string,
  ): Promise<'logged_out' | 'conversation_changed'> {
    if (!token || !browserTokenPattern.test(token)) return 'logged_out'
    if (binding === undefined) {
      await db.query(`UPDATE browser_customer_sessions SET revoked_at=clock_timestamp()
        WHERE token_digest=$1 AND revoked_at IS NULL`, [sessionDigest(token)])
      return 'logged_out'
    }
    const { rows: [row] } = await db.query<{ matches: boolean; live: boolean }>(
      `WITH candidate AS MATERIALIZED (
        SELECT s.token_digest,
          (s.conversation_id=$2::uuid) AS matches,
          (s.expires_at>clock_timestamp()
            AND t.disabled_at IS NULL
            AND t.credential_fingerprint IS NOT NULL
            AND c.revoked_at IS NULL) AS live
        FROM browser_customer_sessions s
        LEFT JOIN tenants t USING (tenant_id,scope)
        LEFT JOIN conversations c USING (tenant_id,scope,conversation_id)
        WHERE s.token_digest=$1 AND s.scope='demo' AND s.revoked_at IS NULL
        FOR UPDATE OF s
      ), revoked AS (
        UPDATE browser_customer_sessions s
        SET revoked_at=clock_timestamp()
        FROM candidate ctx
        WHERE s.token_digest=ctx.token_digest AND ctx.matches
        RETURNING s.token_digest
      )
      SELECT ctx.matches,ctx.live,EXISTS(SELECT 1 FROM revoked) AS revoked
      FROM candidate ctx`,
      [sessionDigest(token), binding],
    )
    if (row && !row.matches && row.live) return 'conversation_changed'
    return 'logged_out'
  }

  async function exchange(grant: string, previous?: string) {
    if (!browserTokenPattern.test(grant)) return null
    const digest = grantDigest(grant)
    return inTransaction(pool, async client => {
      const { rows: [target] } = await client.query<Target>(`SELECT tenant_id AS tenant,conversation_id AS id
        FROM browser_customer_grants WHERE token_digest=$1 AND expires_at>clock_timestamp()
          AND revoked_at IS NULL AND redeemed_at IS NULL`, [digest])
      if (!target || isSandboxDesk(target.tenant) || !await lockDemoTenant(client, target.tenant)) return null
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

  async function findSession(db: Pool | PoolClient, token: string, lock = false, caseId?: string) {
    if (staff) {
      if (!caseId || !staffAllowed) return null
      const { rows } = await db.query<Target>(`SELECT s.tenant_id AS tenant,c.conversation_id AS id
        ${staffSql} JOIN ndr_events n ON n.tenant_id=c.tenant_id AND n.ndr_id=c.ndr_id
        WHERE ${staffFilter(3)} ${lock ? 'FOR SHARE OF s,o' : ''}`,
      [config.digest('browser-operator', token), caseId, ...staffParams])
      return rows[0] ? demoRef(rows[0]) : null
    }
    const { rows } = await db.query<Target>(`SELECT s.tenant_id AS tenant,s.conversation_id AS id
      ${liveSessionSql} WHERE ${liveSessionFilter}${assigned}
      ${lock ? 'FOR UPDATE OF s' : ''}`, [sessionDigest(token)])
    return rows[0] ? demoRef(rows[0]) : null
  }

  async function resolve(token?: string) {
    if (!token || !browserTokenPattern.test(token)) return null
    const ref = await findSession(pool, token)
    if (!ref || !await activeConversation(pool, ref)) return null
    return ref
  }

  async function history(token: string | undefined, binding: string | undefined, input: HistoryInput,
    automated: boolean): Promise<HistoryResult> {
    if (!token || !browserTokenPattern.test(token)) return { kind: 'unauthorized' }
    if (staff && (!binding || !staffAllowed)) return { kind: 'unauthorized' }
    const limit = input.limit ?? defaultMessagesLimit
    const cursor = input.after_seq ?? input.before_seq
    const direction = input.after_seq ? 'ASC' : 'DESC'
    const boundary = input.after_seq ? 'AND m.sequence_no>$5::bigint'
      : input.before_seq ? 'AND m.sequence_no<$5::bigint' : ''
    // Authorization, suppression, state, and messages share one PostgreSQL statement snapshot.
    // The index reads at most one page of visible message rows plus a lookahead.
    const { rows } = await pool.query<HistoryRow>(`WITH customer_context AS MATERIALIZED (
      SELECT c.tenant_id,c.conversation_id,n.awb,c.language,n.preferred_language,c.state,c.owner,
        c.owner_ref IS NOT NULL AS assigned,c.closed_at IS NOT NULL AS closed,
        (c.close_reason IS NOT DISTINCT FROM 'stop' OR ${conversationSuppressionSql('$4')}) AS suppressed,
        ($2::uuid IS NULL OR c.conversation_id=$2::uuid) AS matches
      ${staff ? staffSql : liveSessionSql}
      JOIN ndr_events n ON n.tenant_id=c.tenant_id AND n.ndr_id=c.ndr_id
      WHERE ${staff ? staffFilter(cursor ? 6 : 5) : liveSessionFilter + assigned} AND n.customer_ref IS NOT NULL
    )
    SELECT ctx.*,page.sequence_no::text AS sequence,page.sender,page.created_at,page.content
    FROM customer_context ctx
    LEFT JOIN LATERAL (
      SELECT m.sequence_no,m.actor AS sender,m.created_at,
        CASE WHEN m.purge_after IS NULL OR m.purge_after>clock_timestamp()
          THEN m.content_ciphertext END AS content
      FROM messages m
      WHERE ctx.matches AND NOT ctx.suppressed
        AND m.tenant_id=ctx.tenant_id AND m.conversation_id=ctx.conversation_id
        AND m.actor IN ('customer','assistant','human') ${boundary}
      ORDER BY m.sequence_no ${direction} LIMIT $3
    ) page ON true
    ORDER BY page.sequence_no ${direction}`,
    [staff ? config.digest('browser-operator', token) : sessionDigest(token), binding ?? null,
      limit + 1, policy, ...(cursor ? [cursor] : []), ...staffParams])
    const context = rows[0]
    if (!context || context.suppressed) return { kind: 'unauthorized' }
    if (!context.matches) return { kind: 'conversation_changed' }
    const hasExtra = rows.length > limit
    const messages = rows.slice(0, limit).flatMap(row => customerMessage(store, row) ?? [])
    if (!input.after_seq) messages.reverse()
    const support = customerSupport(context, automated)
    const state = context.closed ? 'closed' : context.state === 'awaiting_confirmation' ? 'awaiting_confirmation'
      : context.state === 'action_pending' || context.state === 'needs_review' ? 'processing' : 'open'
    return { kind: 'ok', data: {
      conversation_id: context.conversation_id,
      shipment: { awb: context.awb },
      language: storedLanguage(context.language) ?? storedLanguage(context.preferred_language) ?? null,
      state,
      support,
      can_send: !context.closed && (context.owner === 'human' || automated),
      messages,
      has_older: !input.after_seq && hasExtra,
      has_more: !!input.after_seq && hasExtra,
      oldest_seq: messages[0]?.sequence ?? null,
      newest_seq: messages.at(-1)?.sequence ?? null,
    } }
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

  async function resolveInTransaction(db: Pool | PoolClient, token?: string, lock = false, caseId?: string) {
    if (!token || !browserTokenPattern.test(token)) return null
    return findSession(db, token, lock, caseId)
  }

  return { issueGrant, revokeGrant, exchange, resolve, resolveInTransaction, history, logout, stop, inbound }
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
