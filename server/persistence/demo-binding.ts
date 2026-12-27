import type { Config } from './protection.ts'

export const localSyntheticTenant = 'demo-ops-local'
export const reviewerTenant = 'demo-reviewer-synthetic'
export const exerciseSeconds = 1800
const publicDemoPrefix = 'demo-public-'
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

export function publicDemoTenant(id: string) {
  if (!uuidV4.test(id)) throw Error('Invalid exercise identity')
  return publicDemoPrefix + id
}

export function isPublicDemoTenant(tenant: string) {
  return tenant.startsWith(publicDemoPrefix) && uuidV4.test(tenant.slice(publicDemoPrefix.length))
}

// A reserved name can only *deny* remote capabilities. Guest authorization separately
// requires a live session and a verified fingerprint in the private temporary store.
export function providerExcluded(tenant?: string) {
  return tenant === reviewerTenant || (typeof tenant === 'string' && isPublicDemoTenant(tenant))
}

const disposableDatabasePattern = /^\/rescue_(?:demo|test)(?:_[a-z0-9_]+)?$/

export function validateSyntheticDatabaseUrl(raw: string | undefined, requireNumericLoopback = false): URL {
  if (!raw) throw Error('Missing DATABASE_URL')
  const url = new URL(raw)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid database protocol')
  const allowedHosts = requireNumericLoopback ? ['127.0.0.1', '[::1]'] : ['127.0.0.1', 'localhost', '[::1]']
  if (!allowedHosts.includes(url.hostname)) throw Error('Refusing non-loopback database host')
  if (url.search || url.hash) throw Error('Refusing database URL with query or fragment')
  if (!disposableDatabasePattern.test(url.pathname)) {
    throw Error('Database name must match rescue_demo* or rescue_test*')
  }
  return url
}

export function syntheticDemoFingerprint(config: Config, tenant: string = localSyntheticTenant) {
  return config.digest('tenant', 'synthetic-demo-tenant:' + tenant)
}

export function syntheticAutoCase(config: Config, tenant: string, number: string) {
  return {
    ndrId: 'demo-ndr-auto-' + number,
    awb: 'AWBAUTO' + number,
    customerRef: config.digest('customer', tenant, 'synthetic-auto-customer-' + number),
  }
}

export function isSandboxDesk(tenant: string) {
  return /^sandbox-desk-[a-f0-9]{64}$/.test(tenant)
}
