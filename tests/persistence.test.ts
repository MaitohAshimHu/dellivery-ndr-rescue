import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { postgresLimiter } from '../server/tms/postgres-rate-limiter.ts'
import type { Pool } from 'pg'

const env = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}
const config = persistenceConfig(env)

it('requires distinct canonical 256-bit keys and positive lifetimes', () => {
  for (const value of [
    '',
    'wrong',
    env.IDENTITY_HMAC_KEY,
    env.DATA_ENCRYPTION_KEY + ' ',
    randomBytes(31).toString('base64'),
  ]) {
    expect(() => persistenceConfig({ ...env, DATA_ENCRYPTION_KEY: value })).toThrow()
  }
  expect(() => persistenceConfig({ ...env, REMINDER_DELAY_MS: '-1' })).toThrow()
  expect(config).toMatchObject({
    sessionSeconds: 3888000,
    credentialSeconds: 3888000,
    retentionDays: 45,
    reminderMs: 900000,
    handoffMs: 900000,
  })
  expect(persistenceConfig({ ...env, MESSAGE_RETENTION_DAYS: '1' }).retentionDays).toBe(1)
})

it('binds ciphertext to its version, purpose, tenant and record through restart', () => {
  const context = ['tenant', 'record']
  const sealed = config.seal('credential', context, 'SENTINEL')
  expect(sealed.includes('SENTINEL')).toBe(false)
  expect(sealed.equals(config.seal('credential', context, 'SENTINEL'))).toBe(false)
  expect(persistenceConfig(env).open('credential', context, sealed)).toBe('SENTINEL')
  expect(() => config.open('message', context, sealed)).toThrow()
  expect(() => config.open('credential', ['tenant', 'other'], sealed)).toThrow()
  expect(() => config.open('credential', ['other', 'record'], sealed)).toThrow()
  for (const offset of [0, 1, 14, 30]) {
    const copy = Buffer.from(sealed)
    copy[offset] = copy[offset]! ^ 1
    expect(() => config.open('credential', context, copy)).toThrow()
  }
  expect(config.digest('tenant', 'x').equals(config.digest('quota', 'x'))).toBe(false)
})

it('rejects ambiguous customer identifiers and scopes normalized references', () => {
  for (const value of [
    null,
    undefined,
    42,
    '',
    'masked',
    '+91-9XXX',
    '+91',
    '9'.repeat(10),
    '+91' + '8'.repeat(10),
  ]) {
    expect(config.customer('a', value)).toBeNull()
  }
  const synthetic = '98'.repeat(5)
  const ref = config.customer('a', '+91 ' + synthetic)
  expect(ref?.length).toBe(32)
  expect(ref?.equals(config.customer('a', '+91-' + synthetic)!)).toBe(true)
  expect(ref?.equals(config.customer('b', '+91-' + synthetic)!)).toBe(false)
})

it('fails closed on a quota outage and bounds stalled admission', async () => {
  for (const query of [
    async () => {
      throw Error('PRIVATE')
    },
    async () => new Promise(() => {}),
  ]) {
    const limiter = postgresLimiter({ query } as unknown as Pool, config)
    let dispatched = false
    const response = await createTmsReliability({ limiter }).read(
      async () => {
        dispatched = true
        return new Response()
      },
      'synthetic',
      {},
      { timeoutMs: 15 },
    )
    expect(['timeout', 'quota_coordination_unavailable']).toContain(response.kind)
    expect(dispatched).toBe(false)
  }
})

it('keeps the upstream 429 and delay even when recording the cooldown fails', async () => {
  for (const maxAttempts of [1, 3] as const) {
    let calls = 0
    const limiter = {
      tryAcquire: () => ({ kind: 'admitted' as const }),
      imposeCooldown: async () => {
        throw Error('PRIVATE')
      },
    }
    const response = await createTmsReliability({ limiter }).read(
      async () => {
        calls++
        return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
      },
      'synthetic',
      {},
      { maxAttempts },
    )
    expect(response).toMatchObject({
      kind: 'http_failure',
      status: 429,
      rateLimitSource: 'upstream',
      retryAfterSeconds: 20,
      cooldownError: 'quota_coordination_unavailable',
    })
    expect(JSON.stringify(response)).not.toContain('PRIVATE')
    expect(calls).toBe(1)
  }
})

it('blocks additional attempts until an outstanding PostgreSQL cooldown is saved', async () => {
  let outage = false
  let persisted = false
  let calls = 0
  const limiter = postgresLimiter(
    {
      query: async (sql: string, params: unknown[]) => {
        if (outage) throw Error('PRIVATE')
        if (sql.includes('INSERT INTO')) {
          persisted = Number(params[1]) > 0
          return { rows: [] }
        }
        return { rows: [persisted ? { source: 'upstream', delay_ms: '20000' } : { source: 'admitted' }] }
      },
    } as unknown as Pool,
    config,
  )
  const retry = () =>
    createTmsReliability({ limiter }).read(
      async () => {
        calls++
        outage = true
        return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
      },
      'synthetic',
      {},
      { maxAttempts: 3 },
    )
  expect(await retry()).toMatchObject({ kind: 'http_failure', status: 429, retryAfterSeconds: 20 })
  expect(await retry()).toMatchObject({ kind: 'quota_coordination_unavailable' })
  outage = false
  expect(await retry()).toMatchObject({ kind: 'rate_limit', rateLimitSource: 'upstream', retryAfterSeconds: 20 })
  expect(persisted).toBe(true)
  expect(calls).toBe(1)
})

it('retains Retry-After when a cooldown write outlives the attempt deadline', async () => {
  let calls = 0
  let rejectWrite!: (error: Error) => void
  const write = new Promise<void>((_, reject) => {
    rejectWrite = reject
  })
  const limiter = { tryAcquire: () => ({ kind: 'admitted' as const }), imposeCooldown: () => write }
  const result = await createTmsReliability({ limiter }).read(
    async () => {
      calls++
      return new Response(null, { status: 429, headers: { 'Retry-After': '20' } })
    },
    'synthetic',
    {},
    { timeoutMs: 25, deadlineMs: Date.now() + 5000 },
  )
  rejectWrite(Error('PRIVATE'))
  await new Promise(resolve => setImmediate(resolve))
  expect(result).toMatchObject({
    kind: 'http_failure',
    status: 429,
    rateLimitSource: 'upstream',
    retryAfterSeconds: 20,
    cooldownError: 'quota_coordination_unavailable',
  })
  expect(calls).toBe(1)
})

it('distinguishes database connection failures from missing quota functions using safe codes', async () => {
  for (const [code, kind] of [
    ['ECONNREFUSED', 'database_unavailable'],
    ['42883', 'migration_required'],
    ['55P03', 'quota_coordination_unavailable'],
  ]) {
    const limiter = postgresLimiter(
      {
        query: async () => {
          throw Object.assign(Error('PRIVATE'), { code })
        },
      } as unknown as Pool,
      config,
    )
    let attempted = false
    const response = await createTmsReliability({ limiter }).read(
      async () => {
        attempted = true
        return new Response()
      },
      'synthetic',
      {},
    )
    expect(response).toEqual({ kind })
    expect(attempted).toBe(false)
  }
})
