import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import { browserOrigin } from '../server/browser-auth.ts'
import { poolOptions } from '../server/db.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import {
  localSyntheticTenant,
  syntheticAutoCase,
  syntheticDemoCase,
  syntheticDemoDatabase,
  syntheticDemoFingerprint,
} from './synthetic-demo.ts'

async function issue() {
  const env = process.env
  const [allow, selected, ...extra] = process.argv.slice(2)
  const match = /^--case=(0(?:0[1-9]|[12][0-9]|3[0-2])|auto-00[1-4])$/.exec(selected ?? '')
  const number = match?.[1]
  if (allow !== '--allow-local-demo' || !number || extra.length ||
      (env.NODE_ENV && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') ||
      env.EVAL_ENABLED === 'true' || env.DEMO_TMS_ENABLED === 'true' ||
      browserOrigin(env)?.secure !== false) throw Error()

  const db = syntheticDemoDatabase(env, true)
  const config = persistenceConfig(env)
  const tenant = localSyntheticTenant
  const fixture = number.startsWith('auto-')
    ? syntheticAutoCase(config, tenant, number.slice('auto-'.length))
    : syntheticDemoCase(config, tenant, number, number === '009' || number === '010')
  const fingerprint = syntheticDemoFingerprint(config, tenant)
  const pool = new Pool({ ...poolOptions(db.toString()), max: 1, statement_timeout: 2000, lock_timeout: 1500 })
  globalThis.fetch = async () => { throw Error('Network disabled for synthetic customer grants') }

  try {
    const targetSql = `SELECT c.conversation_id AS id
      FROM tenants t JOIN conversations c USING (tenant_id,scope)
      JOIN ndr_events n ON n.tenant_id=c.tenant_id AND n.ndr_id=c.ndr_id
      WHERE t.tenant_id=$1 AND t.scope='demo' AND t.disabled_at IS NULL AND t.credential_fingerprint=$2
        AND c.closed_at IS NULL AND c.revoked_at IS NULL AND n.ndr_id=$3 AND n.awb=$4 AND n.customer_ref=$5`
    const params = [tenant, fingerprint, fixture.ndrId, fixture.awb, fixture.customerRef]
    const { rows } = await pool.query<{ id: string }>(targetSql, params)
    if (rows.length !== 1 || !rows[0]) throw Error()
    const { id } = rows[0]
    const auth = customerAuth({ pool, config })
    const directory = await mkdtemp('/tmp/ndr-customer-grant-')
    const file = join(directory, 'grant')
    let grant: string | null = null
    try {
      // issueGrant holds the tenant, NDR and conversation locks during this check and insertion.
      grant = await auth.issueGrant({ tenant, scope: 'demo', id }, async client => {
        const verified = await client.query(targetSql + ' AND c.conversation_id=$6', [...params, id])
        return verified.rowCount === 1
      })
      if (!grant) throw Error()
      await writeFile(file, grant + '\n', { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (grant) await auth.revokeGrant(grant).catch(() => {})
      await rm(directory, { recursive: true, force: true })
      throw error
    }
    console.log(file)
  } finally {
    await pool.end()
  }
}

issue().catch(() => {
  console.error('Synthetic customer grant refused.')
  process.exitCode = 1
})
