import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient, type PoolConfig } from 'pg'
import { openingCopy } from '../conversation-copy.ts'
import { newBrowserToken } from './browser-operators.ts'
import { openingMessage, takeOver } from './conversations.ts'
import { exerciseSeconds, isPublicDemoTenant, publicDemoTenant } from './demo-binding.ts'
import type { Config } from './protection.ts'
import { event, inTransaction, readConversation } from './records.ts'

export { exerciseSeconds }
export const exerciseCapacity = 16
const tables = ['browser_customer_sessions', 'messages', 'proposals', 'timeline_events',
  'suppressions', 'conversations', 'ndr_events', 'tenants'] as const

// One session-private workspace per server process. Copy structure only. No connection
// in any ordinary pool can see these rows. Never fall back to the permanent search path.
function exercisePool(options: PoolConfig) {
  const pool = new Pool({
    ...options, max: 1, allowExitOnIdle: true, idleTimeoutMillis: exerciseSeconds * 1000,
    statement_timeout: 2500, lock_timeout: 1500, connectionTimeoutMillis: 3000,
    async onConnect(client) {
      await client.query(`
        ${[...tables, 'actions', 'scheduled_jobs'].map(table =>
          `CREATE TEMP TABLE ${table} (LIKE ${table} INCLUDING ALL);`).join('\n')}
        ALTER TABLE actions ADD CHECK (false);
        ALTER TABLE scheduled_jobs ADD CHECK (false);
        ALTER TABLE tenants ADD CHECK (scope='demo' AND credential_fingerprint IS NOT NULL);
        ALTER TABLE browser_customer_sessions ADD COLUMN operator_id uuid NOT NULL,
          ADD COLUMN writes integer NOT NULL DEFAULT 0, ADD COLUMN recent integer NOT NULL DEFAULT 0,
          ADD COLUMN reset_at timestamptz NOT NULL DEFAULT now() + interval '60 seconds',
          ADD COLUMN workspace_id uuid NOT NULL, ADD COLUMN workspace_digest bytea NOT NULL,
          ADD UNIQUE (workspace_digest, conversation_id), ADD UNIQUE (tenant_id, conversation_id);
        CREATE TRIGGER guard_revision BEFORE UPDATE ON proposals
          FOR EACH ROW EXECUTE FUNCTION guard_proposal();
        SET search_path TO pg_temp, pg_catalog;
      `)
    },
  })
  pool.on('error', () => console.warn('Public demo session disconnected'))
  return pool
}

const cases = [
  ['SAMPLE001', 'CUSTOMER_NOT_REACHABLE', 'en'],
  ['SAMPLE002', 'ADDRESS_ISSUE', 'hi'],
  ['SAMPLE003', 'COD_NOT_READY', 'ta'],
  ['SAMPLE004', 'FUTURE_DELIVERY_REQUESTED', 'hinglish'],
  ['SAMPLE005', 'CUSTOMER_REFUSED', 'en'],
  ['SAMPLE006', 'CUSTOMER_NOT_REACHABLE', 'en'],
] as const

async function seed(client: PoolClient, config: Config, tenant: string, firstId: string) {
  const ids: string[] = []
  for (const [awb, reason, language] of cases) {
    const ref = { tenant, scope: 'demo' as const, ndr: awb, id: awb === 'SAMPLE001' ? firstId : randomUUID() }
    await client.query(`INSERT INTO ndr_events
      (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
      VALUES ($1,$2,$2,$3,now(),'Sample deliveries','open',$4,$5)`,
    [tenant, awb, reason, language, config.digest('customer', tenant, awb)])
    await client.query(`INSERT INTO conversations (tenant_id,scope,conversation_id,ndr_id,language)
      VALUES ($1,'demo',$2,$3,$4)`, [tenant, ref.id, ref.ndr, language])
    await event(client, ref, 'conversation_started')
    const row = await readConversation(client, ref, true)
    if (!row || !await openingMessage(client, config, row, openingCopy(reason, language), false)) throw Error()
    if (awb === 'SAMPLE006') await takeOver(client, row, null)
    ids.push(ref.id)
  }
  return ids
}

type Exercise = { tenant: string; id: string; operatorId: string; expires: Date; remaining: number; fingerprint: Buffer }

async function retire(db: PoolClient, tenants: string[]) {
  if (!tenants.length) return
  for (const table of tables) await db.query(`DELETE FROM pg_temp.${table} WHERE tenant_id=ANY($1::text[])`, [tenants])
}

async function prune(db: PoolClient) {
  const expired = await db.query('SELECT tenant_id FROM pg_temp.browser_customer_sessions WHERE conversation_id=workspace_id AND expires_at<=clock_timestamp()')
  await retire(db, expired.rows.map(row => row.tenant_id))
  return (await db.query('SELECT FROM pg_temp.browser_customer_sessions WHERE conversation_id=workspace_id')).rowCount ?? 0
}

export function createPublicDemo(options: PoolConfig, config: Config) {
  const pool = exercisePool(options)
  const store = { pool, config }
  const digest = (token: string) => config.digest('browser-customer', token)
  // Only the workspace cookie leaves the server. Each tab uses a different
  // server-side customer session, rechecked by the normal history and turn paths.
  const caseToken = (token: string, id: string) =>
    config.digest('browser-customer', 'public-case-v1', token, id).toString('base64url')
  const fingerprint = (token: string, tenant: string, id: string, operator: string) =>
    config.digest('tenant', 'public-demo-v1', tenant, id, operator, token)
  let starts: number[] = []
  let cleanup: NodeJS.Timeout | undefined

  // PostgreSQL does not autovacuum temporary tables. Reuse dead space during sustained
  // traffic and remove expired data even when no one starts another exercise.
  function scheduleCleanup() {
    if (cleanup || pool.ending) return
    cleanup = setTimeout(async () => {
      cleanup = undefined
      if (!pool.totalCount || pool.ending) return
      let active = true
      try {
        active = (await inTransaction(pool, prune)) > 0
        await pool.query('VACUUM ' + tables.map(name => 'pg_temp.' + name).join(','))
      } catch {
        // Every request checks expiry independently. Retry maintenance next minute.
      } finally {
        if (active) scheduleCleanup()
      }
    }, 60_000)
    cleanup.unref()
  }

  async function resolve(token?: string, db: Pool | PoolClient = pool, caseId?: string) {
    if (!token || (db === pool && !pool.totalCount)) return null
    const { rows: [row] } = await db.query<Exercise>(`SELECT s.tenant_id AS tenant,
        s.workspace_id AS id,s.operator_id AS "operatorId",s.expires_at AS expires,
        ceil(extract(epoch FROM s.expires_at - clock_timestamp()) * 1000)::int AS remaining,
        t.credential_fingerprint AS fingerprint
      FROM pg_temp.browser_customer_sessions s JOIN pg_temp.tenants t USING (tenant_id,scope)
      JOIN pg_temp.conversations c USING (tenant_id,scope,conversation_id)
      WHERE s.workspace_digest=$1 AND s.conversation_id=coalesce($2::uuid,s.workspace_id)
        AND s.scope='demo' AND s.revoked_at IS NULL
        AND s.expires_at>clock_timestamp() AND t.disabled_at IS NULL AND c.revoked_at IS NULL`, [digest(token), caseId])
    if (!row || !isPublicDemoTenant(row.tenant) ||
        !row.fingerprint.equals(fingerprint(token, row.tenant, row.id, row.operatorId))) return null
    return row
  }

  async function start(previous?: string) {
    const result = await inTransaction(pool, async db => {
      const existing = await resolve(previous, db)
      if (existing) return { kind: 'ready', exercise: existing } as const
      if (await prune(db) >= exerciseCapacity) return { kind: 'busy' } as const
      starts = starts.filter(at => performance.now() - at < 60_000)
      if (starts.length >= 24) return { kind: 'limited' } as const
      starts.push(performance.now())
      const token = newBrowserToken()
      const tenant = publicDemoTenant(randomUUID())
      const id = randomUUID()
      const operatorId = randomUUID()
      await db.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint)
        VALUES ($1,'demo',$2)`, [tenant, fingerprint(token, tenant, id, operatorId)])
      const ids = await seed(db, config, tenant, id)
      const digests = ids.map(caseId => digest(caseToken(token, caseId)))
      await db.query(`INSERT INTO browser_customer_sessions
        (token_digest,tenant_id,conversation_id,operator_id,expires_at,workspace_id,workspace_digest)
        SELECT d,$1,c,$2,statement_timestamp()+$3 * interval '1 second',$4,$5
        FROM unnest($6::uuid[], $7::bytea[]) AS cases(c,d)`,
      [tenant, operatorId, exerciseSeconds, id, digest(token), ids, digests])
      const exercise = await resolve(token, db)
      if (!exercise) throw Error()
      return { kind: 'ready', exercise, token } as const
    })
    if (result.kind === 'ready') scheduleCleanup()
    return result
  }

  async function spend(token: string) {
    const result = await pool.query(`UPDATE pg_temp.browser_customer_sessions SET writes=writes+1,
      recent=CASE WHEN reset_at<=now() THEN 1 ELSE recent+1 END,
      reset_at=CASE WHEN reset_at<=now() THEN now()+interval '60 seconds' ELSE reset_at END
      WHERE workspace_digest=$1 AND conversation_id=workspace_id AND expires_at>clock_timestamp()
        AND writes<120 AND (reset_at<=now() OR recent<20)`, [digest(token)])
    return result.rowCount === 1
  }

  async function end(token: string, id: string) {
    return inTransaction(pool, async db => {
      const row = await resolve(token, db)
      if (row?.id !== id) return false
      await retire(db, [row.tenant])
      return true
    })
  }

  return { store, start, resolve, caseToken, spend, end,
    async close() {
      clearTimeout(cleanup)
      await pool.end()
    },
  }
}
