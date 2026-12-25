import type { Config } from '../server/persistence/protection.ts'
import {
  localSyntheticTenant,
  syntheticAutoCase,
  syntheticDemoFingerprint,
  validateSyntheticDatabaseUrl,
} from '../server/persistence/demo-binding.ts'

export { localSyntheticTenant, syntheticAutoCase, syntheticDemoFingerprint }

export function syntheticDemoDatabase(env: NodeJS.ProcessEnv = process.env, requireNumericLoopback = false) {
  if (env.DEMO_SEED_ALLOW_SYNTHETIC !== 'true') {
    throw Error('Set DEMO_SEED_ALLOW_SYNTHETIC=true explicitly')
  }
  return validateSyntheticDatabaseUrl(env.DATABASE_URL, requireNumericLoopback)
}

export function syntheticDemoCase(config: Config, tenant: string, number: string, sharedStop = false) {
  return {
    ndrId: 'demo-ndr-' + number,
    awb: 'AWBDEMO' + number,
    customerRef: config.digest('customer', tenant, sharedStop ? 'synthetic-shared-stop-customer' : 'synthetic-customer-' + number),
  }
}
