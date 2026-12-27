import { isSandboxDesk } from './demo-binding.ts'
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { inTransaction, type Store } from './records.ts'

export const operatorUsername = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/).transform(value => value.toLowerCase())
export const operatorPassword = z.string().min(1).max(128)
export const operatorSessionSeconds = 8 * 60 * 60
export const loginRetrySeconds = 300
export const browserTokenPattern = /^[A-Za-z0-9_-]{43}$/
export const newBrowserToken = () => randomBytes(32).toString('base64url')
export type OperatorSession = { operatorId: string; tenant: string; caseIds?: string[] }

function derivePassword(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, hash) => {
      if (error) reject(error)
      else resolve(hash)
    })
  })
}

export async function provisionOperator(pool: Pool, tenant: string, username: string, password: string) {
  if (isSandboxDesk(tenant)) throw Error('Reserved tenant')
  const name = operatorUsername.parse(username)
  if (!operatorPassword.safeParse(password).success || [...password].length < 16 || !password.trim()) {
    throw Error('Invalid operator password')
  }
  const salt = randomBytes(16)
  const hash = await derivePassword(password, salt)
  const id = randomUUID()
  const result = await pool.query(`INSERT INTO browser_operators(operator_id,tenant_id,username,password_salt,password_hash)
    SELECT $2,t.tenant_id,$3,$4,$5 FROM tenants t WHERE t.tenant_id=$1 AND t.scope='demo'
      AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL FOR SHARE OF t
    ON CONFLICT (username) DO NOTHING`, [tenant, id, name, salt, hash])
  if (!result.rowCount) throw Error('Operator could not be provisioned')
  return id
}

async function reserveAttempt(client: PoolClient, bucket: number, windowSeconds: number, limit: number) {
  const result = await client.query(`INSERT INTO browser_login_limits(bucket,reset_at,attempts)
    VALUES ($1,statement_timestamp()+$2 * interval '1 second',1)
    ON CONFLICT (bucket) DO UPDATE SET
      reset_at=CASE WHEN browser_login_limits.reset_at<=statement_timestamp() THEN statement_timestamp()+$2 * interval '1 second'
        ELSE browser_login_limits.reset_at END,
      attempts=CASE WHEN browser_login_limits.reset_at<=statement_timestamp() THEN 1 ELSE browser_login_limits.attempts+1 END
    WHERE browser_login_limits.reset_at<=statement_timestamp() OR browser_login_limits.attempts<$3`,
  [bucket, windowSeconds, limit])
  return result.rowCount === 1
}

type Login = { kind: 'issued'; token: string; session: OperatorSession } | { kind: 'invalid' | 'limited' }

export function operatorAuth({ pool, config }: Store) {
  const dummySalt = randomBytes(16)
  const dummyHash = randomBytes(32)
  let inflight = 0

  const digest = (token: string) => config.digest('browser-operator', token)

  async function logout(token?: string, db: Pool | PoolClient = pool) {
    if (!token || !browserTokenPattern.test(token)) return
    await db.query(`UPDATE browser_operator_sessions SET revoked_at=clock_timestamp()
      WHERE token_digest=$1 AND revoked_at IS NULL`, [digest(token)])
  }

  async function login(username: string, password: string, previous?: string): Promise<Login> {
    const parsed = operatorUsername.safeParse(username)
    if (!parsed.success || !operatorPassword.safeParse(password).success) return { kind: 'invalid' }
    if (inflight >= 2) return { kind: 'limited' }
    inflight++
    try {
      const bucket = config.digest('browser-login', parsed.data).readUInt8(0) + 1
      // Both successful and failed attempts consume capacity. The bounded bucket set contains no usernames.
      const allowed = await inTransaction(pool, async client =>
        (await reserveAttempt(client, 0, 60, 30)) && reserveAttempt(client, bucket, loginRetrySeconds, 5))
      if (!allowed) return { kind: 'limited' }
      const { rows: [account] } = await pool.query<OperatorSession & { salt: Buffer; hash: Buffer }>(
        `SELECT operator_id AS "operatorId",tenant_id AS tenant,password_salt AS salt,password_hash AS hash
        FROM browser_operators WHERE username=$1`, [parsed.data])
      const result = await derivePassword(password, account?.salt ?? dummySalt)
      const valid = timingSafeEqual(result, account?.hash ?? dummyHash)
      if (!valid || !account || isSandboxDesk(account.tenant)) return { kind: 'invalid' }

      const token = newBrowserToken()
      return inTransaction(pool, async client => {
        const result = await client.query(`INSERT INTO browser_operator_sessions(token_digest,tenant_id,operator_id,expires_at)
          SELECT $1,o.tenant_id,o.operator_id,clock_timestamp()+$5 * interval '1 second'
          FROM browser_operators o JOIN tenants t USING (tenant_id,scope)
          WHERE o.operator_id=$2 AND o.password_salt=$3 AND o.password_hash=$4 AND o.disabled_at IS NULL
            AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL FOR SHARE OF t,o`,
        [digest(token), account.operatorId, account.salt, account.hash, operatorSessionSeconds])
        if (!result.rowCount) return { kind: 'invalid' }
        await logout(previous, client)
        return { kind: 'issued', token, session: { operatorId: account.operatorId, tenant: account.tenant } }
      })
    } finally {
      inflight--
    }
  }

  async function resolve(token?: string, db: Pool | PoolClient = pool, lock = false) {
    if (!token || !browserTokenPattern.test(token)) return null
    const { rows } = await db.query<OperatorSession>(`SELECT o.operator_id AS "operatorId",o.tenant_id AS tenant
      FROM browser_operator_sessions s JOIN browser_operators o USING (tenant_id,operator_id)
      JOIN tenants t ON t.tenant_id=o.tenant_id AND t.scope=o.scope
      WHERE s.token_digest=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND o.disabled_at IS NULL AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL
        AND t.scope='demo'
      ${lock ? 'FOR SHARE OF o,s' : ''}`, [digest(token)])
    return rows[0] ?? null
  }

  return { login, logout, resolve: (token?: string) => resolve(token), resolveInTransaction: (client: PoolClient, token?: string, lock = true) => resolve(token, client, lock) }
}
