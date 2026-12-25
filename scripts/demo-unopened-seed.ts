// Explicit local-only helper that inserts unopened eligible synthetic NDRs
// so automatic demo opening, reminder persistence and silence handoff can be demonstrated.
import { Pool } from 'pg'
import { poolOptions } from '../server/db.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import {
  localSyntheticTenant,
  syntheticAutoCase,
  syntheticDemoDatabase,
  syntheticDemoFingerprint,
} from './synthetic-demo.ts'

const fixtures = [
  { number: '001', reason: 'CUSTOMER_NOT_REACHABLE', language: 'en', brand: 'Kora Apparel' },
  { number: '002', reason: 'FUTURE_DELIVERY_REQUESTED', language: 'hinglish', brand: 'Meridian Home' },
  { number: '003', reason: 'COD_NOT_READY', language: 'hi', brand: 'Surya Electronics' },
  { number: '004', reason: 'ADDRESS_ISSUE', language: 'ta', brand: 'Nila Essentials' },
] as const

function parseArgs(argv: string[]) {
  let allowLocalDemo = false
  let selected: string | undefined
  let seedAll = false
  for (const arg of argv) {
    if (arg === '--allow-local-demo') allowLocalDemo = true
    else if (arg === '--all') seedAll = true
    else if (/^--case=auto-00[1-4]$/.test(arg)) selected = arg.slice('--case=auto-'.length)
    else throw Error(`Unsupported argument: ${arg}`)
  }
  if (!allowLocalDemo) throw Error('Pass --allow-local-demo explicitly')
  if (seedAll && selected) throw Error('Choose either --all or --case=auto-001..004')
  return seedAll ? [...fixtures] : fixtures.filter(item => item.number === (selected ?? '001'))
}

async function seedUnopened() {
  const env = process.env
  if ((env.NODE_ENV && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
      || env.EVAL_ENABLED === 'true' || env.DEMO_TMS_ENABLED === 'true'
      || env.TMS_POLL_ENABLED === 'true' || env.PG_CA_FILE?.trim()) {
    throw Error('Refusing unsafe environment for synthetic unopened NDR fixture')
  }
  const db = syntheticDemoDatabase(env, true)
  const chosen = parseArgs(process.argv.slice(2))
  const config = persistenceConfig(env)
  const tenant = localSyntheticTenant
  const fingerprint = syntheticDemoFingerprint(config, tenant)
  const pool = new Pool({ ...poolOptions(db.toString()), max: 1, statement_timeout: 5000, lock_timeout: 2000 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw Error('Network disabled for synthetic unopened NDR fixture') }

  try {
    await pool.query(
      `INSERT INTO tenants(tenant_id,scope,credential_fingerprint)
       VALUES ($1,'demo',$2)
       ON CONFLICT (tenant_id) DO NOTHING`,
      [tenant, fingerprint],
    )
    const { rows: [tenantRow] } = await pool.query<{
      scope: string
      disabled_at: Date | null
      credential_fingerprint: Buffer | null
    }>('SELECT scope,disabled_at,credential_fingerprint FROM tenants WHERE tenant_id=$1', [tenant])
    if (!tenantRow || tenantRow.scope !== 'demo' || tenantRow.disabled_at
        || !tenantRow.credential_fingerprint?.equals(fingerprint)) {
      throw Error('Target tenant must be an enabled synthetic demo tenant')
    }

    let inserted = 0
    let existing = 0
    for (const item of chosen) {
      const fixture = syntheticAutoCase(config, tenant, item.number)
      const result = await pool.query(
        `INSERT INTO ndr_events
         (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
         VALUES ($1,$2,$3,$4,clock_timestamp()-interval '5 minutes',$5,'open',$6,$7)
         ON CONFLICT (tenant_id,ndr_id) DO NOTHING`,
        [tenant, fixture.ndrId, fixture.awb, item.reason, item.brand, item.language, fixture.customerRef],
      )
      if (result.rowCount === 1) inserted++
      else existing++
    }
    console.log(JSON.stringify({
      ok: true,
      tenant,
      inserted,
      existing,
      cases: chosen.map(item => 'auto-' + item.number),
      note: 'Unopened synthetic NDRs only. No conversations, messages, jobs, or external calls were created.',
    }))
  } finally {
    globalThis.fetch = originalFetch
    await pool.end()
  }
}

seedUnopened().catch(() => {
  console.error('Synthetic unopened NDR seed refused.')
  process.exitCode = 1
})
