import { timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { isValidApiKey } from '../tms/request-values.ts'
import { recoverCredential } from './conversations.ts'
import { isSandboxDesk, providerExcluded } from './demo-binding.ts'
import type { Config } from './protection.ts'
import type { Ref, Tenant } from './records.ts'

export interface DemoCredentialBinding {
  readonly tenant: string
  readonly apiKey: string
}

export type CredentialResolution =
  | { kind: 'resolved'; key: string; source: 'evaluator_grant' | 'demo_tenant' }
  | { kind: 'missing' }
  | { kind: 'invalid' }

export function validDemoBinding(binding: DemoCredentialBinding | null | undefined): DemoCredentialBinding | null {
  if (!binding || providerExcluded(binding.tenant)) return null
  const { tenant, apiKey } = binding
  if (!tenant || !tenant.trim() || tenant !== tenant.trim() || tenant === apiKey) return null
  if (!isValidApiKey(apiKey)) return null
  return { tenant, apiKey }
}

export function configuredDemoCredential(
  env: Record<string, string | undefined> = process.env,
): DemoCredentialBinding | null {
  const tenant = env.TMS_DEMO_TENANT_ID
  const apiKey = env.TMS_API_KEY
  if (!tenant || !apiKey || isSandboxDesk(tenant)) return null
  return validDemoBinding({ tenant, apiKey })
}

export function demoProviderEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.DEMO_TMS_ENABLED === 'true'
}

export function demoChatEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.DEMO_CHAT_ENABLED === 'true'
}

export async function resolveDemoCredential(
  tenant: Tenant,
  db: Pool | PoolClient,
  config: Config,
  binding: DemoCredentialBinding | null | undefined,
): Promise<CredentialResolution> {
  if (tenant.scope !== 'demo') return { kind: 'missing' }
  const valid = validDemoBinding(binding)
  if (!valid) return { kind: 'missing' }
  if (tenant.tenant !== valid.tenant) return { kind: 'invalid' }
  const { rows: [row] } = await db.query<{ credential_fingerprint: Buffer | null }>(
    `SELECT credential_fingerprint FROM tenants
     WHERE tenant_id=$1 AND scope='demo' AND disabled_at IS NULL`,
    [tenant.tenant],
  )
  if (!row?.credential_fingerprint || row.credential_fingerprint.length !== 32) return { kind: 'invalid' }
  const expected = config.digest('tenant', valid.apiKey)
  if (expected.length !== 32 || !timingSafeEqual(expected, row.credential_fingerprint)) {
    return { kind: 'invalid' }
  }
  return { kind: 'resolved', key: valid.apiKey, source: 'demo_tenant' }
}

export async function resolveConversationCredential(
  ref: Ref,
  db: Pool | PoolClient,
  config: Config,
  demoBinding?: DemoCredentialBinding | null,
): Promise<CredentialResolution> {
  if (providerExcluded(ref.tenant)) return { kind: 'missing' }
  if (ref.scope === 'evaluator') {
    // Evaluator scope strictly uses per-conversation protected credential recovery.
    // Never falls back to a demo credential under any circumstance.
    try {
      const key = await recoverCredential(ref, db, config)
      if (!key) return { kind: 'missing' }
      return isValidApiKey(key) ? { kind: 'resolved', key, source: 'evaluator_grant' } : { kind: 'invalid' }
    } catch (error) {
      if (error instanceof Error && ['Protected record unavailable', 'Credential unavailable'].includes(error.message)) {
        return { kind: 'invalid' }
      }
      throw error
    }
  }
  // Demo scope additionally verifies the conversation belongs to this demo tenant and is not revoked.
  const { rows } = await db.query(
    `SELECT 1 FROM conversations c JOIN tenants t USING (tenant_id, scope)
     WHERE c.tenant_id=$1 AND c.scope='demo' AND c.conversation_id=$2
       AND t.disabled_at IS NULL AND c.revoked_at IS NULL`,
    [ref.tenant, ref.id],
  )
  if (!rows.length) return { kind: 'missing' }
  return resolveDemoCredential(ref, db, config, demoBinding)
}
