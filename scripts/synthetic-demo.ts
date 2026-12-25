import type { Config } from '../server/persistence/protection.ts'

export const localSyntheticTenant = 'demo-ops-local'

export function syntheticDemoDatabase(env: NodeJS.ProcessEnv = process.env) {
  if (env.DEMO_SEED_ALLOW_SYNTHETIC !== 'true') {
    throw Error('Set DEMO_SEED_ALLOW_SYNTHETIC=true explicitly')
  }
  if (!env.DATABASE_URL) throw Error('Missing DATABASE_URL')
  const url = new URL(env.DATABASE_URL)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid database protocol')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Refusing non-loopback database host')
  if (url.search || url.hash) throw Error('Refusing database URL with query or fragment')
  if (!/^\/rescue_(?:demo|test)(?:_[a-z0-9_]+)?$/.test(url.pathname)) {
    throw Error('Database name must match rescue_demo* or rescue_test*')
  }
  return url
}

export function syntheticDemoFingerprint(config: Config, tenant: string) {
  return config.digest('tenant', 'synthetic-demo-tenant:' + tenant)
}

export function syntheticDemoCase(config: Config, tenant: string, number: string, sharedStop = false) {
  return {
    ndrId: 'demo-ndr-' + number,
    awb: 'AWBDEMO' + number,
    customerRef: config.digest('customer', tenant, sharedStop ? 'synthetic-shared-stop-customer' : 'synthetic-customer-' + number),
  }
}
