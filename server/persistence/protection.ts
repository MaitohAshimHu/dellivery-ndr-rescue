import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { exerciseSeconds } from './demo-binding.ts'

type Environment = Record<string, string | undefined>
export type ConfigUse = 'all' | 'browser' | 'sandbox' | 'ingestion' | 'quota'
type Purpose = 'credential' | 'message' | 'proposal' | 'action'
type Identity = 'tenant' | 'quota' | 'customer' | 'shipment' | 'ndr' | 'continuation' | 'lookup'
  | 'browser-operator' | 'browser-customer' | 'browser-grant' | 'browser-login'

// Minimum scheduling/completion headroom inside the authoritative 30-minute assignment lifetime
// (4 maintenance intervals at 15 s each for reminder execution, handoff scheduling and handoff).
export const sandboxMinHeadroomMs = 60_000
export const maxSandboxReminderBudgetMs = exerciseSeconds * 1000 - sandboxMinHeadroomMs

export class ConfigurationError extends Error {
  readonly variables: string[]
  readonly kind: 'missing_configuration' | 'invalid_configuration'
  constructor(variables: string[], missing = false) {
    super('Invalid persistence configuration')
    this.variables = variables
    this.kind = missing ? 'missing_configuration' : 'invalid_configuration'
  }
}

function key(env: Environment, name: 'IDENTITY_HMAC_KEY' | 'DATA_ENCRYPTION_KEY') {
  const value = env[name]
  const bytes = Buffer.from(value ?? '', 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== value) throw new ConfigurationError([name], !value)
  return bytes
}

export const policy = 'delivery-chat'

export function persistenceConfig(env: Environment = process.env, use: ConfigUse = 'all') {
  const identity = key(env, 'IDENTITY_HMAC_KEY')
  const encryption = key(env, 'DATA_ENCRYPTION_KEY')
  if (identity.equals(encryption)) throw new ConfigurationError(['IDENTITY_HMAC_KEY', 'DATA_ENCRYPTION_KEY'])

  function duration(name: string, fallback: number, enabled: boolean) {
    if (!enabled) return fallback
    const value = env[name] ?? String(fallback)
    if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) throw new ConfigurationError([name])
    return Number(value)
  }

  const normalDurations = use === 'all' || use === 'browser' || use === 'sandbox'
  const sandboxDurations = use === 'all' || use === 'sandbox'
  const sandboxReminderMs = duration('SANDBOX_DESK_REMINDER_DELAY_MS', 600000, sandboxDurations)
  const sandboxHandoffMs = duration('SANDBOX_DESK_HANDOFF_DELAY_MS', 600000, sandboxDurations)
  if (sandboxDurations && sandboxReminderMs + sandboxHandoffMs > maxSandboxReminderBudgetMs) {
    throw new ConfigurationError(['SANDBOX_DESK_REMINDER_DELAY_MS', 'SANDBOX_DESK_HANDOFF_DELAY_MS'])
  }

  function derive(master: Buffer, purpose: string) {
    return createHmac('sha256', master)
      .update('ndr/v1/' + purpose)
      .digest()
  }

  function digest(domain: Identity, ...parts: string[]) {
    return createHmac('sha256', derive(identity, domain)).update(JSON.stringify(parts)).digest()
  }

  function customer(tenant: string, phone: unknown) {
    // Only complete, explicitly country-qualified Indian mobile numbers are unambiguous here.
    if (typeof phone !== 'string' || phone.length > 32 || !/^\+91(?:[ -]?\d){10}$/.test(phone)) return null
    const normalized = phone.replace(/[ -]/g, '')
    if (!/^\+91[6-9]\d{9}$/.test(normalized) || /^(\d)\1{9}$/.test(normalized.slice(3))) return null
    return digest('customer', tenant, policy, 'mobile', normalized)
  }

  // v1 envelope: version, 96-bit nonce, 128-bit tag, authenticated ciphertext.
  function seal(purpose: Purpose, binding: string[], text: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', derive(encryption, purpose), nonce)
    cipher.setAAD(Buffer.from(JSON.stringify([1, purpose, ...binding])))
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), body])
  }

  function open(purpose: Purpose, binding: string[], data: Buffer) {
    try {
      if (data[0] !== 1 || data.length < 29) throw Error()
      const cipher = createDecipheriv('aes-256-gcm', derive(encryption, purpose), data.subarray(1, 13))
      cipher.setAAD(Buffer.from(JSON.stringify([1, purpose, ...binding])))
      cipher.setAuthTag(data.subarray(13, 29))
      return Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]).toString('utf8')
    } catch {
      throw Error('Protected record unavailable')
    }
  }

  return {
    digest,
    customer,
    seal,
    open,
    credentialSeconds: duration('EVALUATOR_CREDENTIAL_TTL_SECONDS', 3888000, normalDurations),
    sessionSeconds: duration('EVALUATOR_SESSION_TTL_SECONDS', 3888000, normalDurations),
    retentionDays: duration('MESSAGE_RETENTION_DAYS', 45, use !== 'quota'),
    reminderMs: duration('REMINDER_DELAY_MS', 900000, normalDurations),
    handoffMs: duration('HANDOFF_DELAY_MS', 900000, normalDurations),
    sandboxReminderMs,
    sandboxHandoffMs,
  }
}

export type Config = ReturnType<typeof persistenceConfig>
