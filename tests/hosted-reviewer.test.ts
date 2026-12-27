import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { configuredDemoCredential } from '../server/persistence/credentials.ts'
import { resolveOptOutWorkerPlan } from '../server/eval.ts'
import { resolveDemoAutomationPlan } from '../server/demo-automation.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'
import type { Pool } from 'pg'
import type { Config } from '../server/persistence/protection.ts'

const tenant = 'demo-reviewer-synthetic'
const allow = '--allow-hosted-reviewer'
const env = {
  HOSTED_REVIEWER_ADMIN_ENABLED: 'true',
  BROWSER_AUTH_ORIGIN: 'https://reviewer.example.invalid',
  DATABASE_URL: 'postgresql://synthetic@db.example.invalid/rescue',
}
const grant = ['grant', allow, '--case=001']

test('only explicit operations and eight fixed grant selectors are accepted', async () => {
  const { reviewerCommand } = await import('../scripts/hosted-reviewer.ts')
  for (const action of ['seed', 'status', 'disable']) {
    expect(reviewerCommand([action, allow], env)).toEqual({ action })
  }
  for (let i = 1; i <= 8; i++) {
    expect(reviewerCommand(['grant', allow, '--case=00' + i], env)).toEqual({ action: 'grant', number: '00' + i })
  }
  for (const args of [[], ['seed'], ['reset', allow], ['grant', allow], ['seed', allow, allow],
    ['status', allow, '--case=001'], ['grant', '--case=001', allow], [...grant, '--case=002'],
    ...['1', '000', '009', '001\n', 'auto-001', '001 '].map(n => ['grant', allow, '--case=' + n]),
    ...['--tenant=x', '--conversation=x', '--awb=x', '--ndr=x', '--customer=x', '--output=/tmp/x', allow]
      .map(flag => [...grant, flag])]) {
    expect(() => reviewerCommand(args, env)).toThrow()
  }
})

test('requires CLI opt-in, exact HTTPS and a TLS database with trusted CA configuration', async () => {
  const { reviewerCommand } = await import('../scripts/hosted-reviewer.ts')
  for (const override of [
    { HOSTED_REVIEWER_ADMIN_ENABLED: undefined }, { HOSTED_REVIEWER_ADMIN_ENABLED: '1' },
    { BROWSER_AUTH_ORIGIN: undefined }, { BROWSER_AUTH_ORIGIN: 'https://example.invalid/' },
    { BROWSER_AUTH_ORIGIN: 'http://127.0.0.1', HOST: '127.0.0.1', BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'true' },
    { DATABASE_URL: undefined }, { DATABASE_URL: 'postgres:///rescue' },
    { DATABASE_URL: 'postgresql://synthetic@127.0.0.1/rescue' },
    { DATABASE_URL: env.DATABASE_URL + '?host=/tmp' },
    { PG_CA_FILE: '/nonexistent/reviewer-ca.pem' }, { TMS_DEMO_TENANT_ID: tenant },
  ]) expect(() => reviewerCommand(grant, { ...env, ...override })).toThrow()
})

test('no demo credential, automation or opt-out worker may select the reserved name', () => {
  const settings = { ...env, TMS_DEMO_TENANT_ID: tenant, TMS_API_KEY: 'synthetic',
    DEMO_CHAT_ENABLED: 'true', DEMO_TMS_ENABLED: 'true', DEMO_AUTOMATION_ENABLED: 'true',
    IDENTITY_HMAC_KEY: Buffer.alloc(32, 1).toString('base64'), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
    EVAL_ENABLED: 'true', GEMINI_ENABLED: 'true', TMS_POLL_ENABLED: 'true' }
  expect(configuredDemoCredential(settings)).toBeNull()
  expect(resolveOptOutWorkerPlan(settings)).toMatchObject({ demo: false, evaluator: true })
  expect(resolveDemoAutomationPlan(settings).enabled).toBe(false)
})

test('rejects raw ingestion and direct demo lookup before connecting or sending', async () => {
  let requests = 0
  const pool = { connect() { requests++; throw Error() } } as unknown as Pool
  const config = {} as Config
  const apiKey = 'synthetic'
  const scan = await scanOpenNdrs(pool, { tenant, apiKey, config, maxPages: 1 })
  const result = await conversations(pool, config).start({
    lookupNdr: async () => { requests++; return { kind: 'unavailable' } },
  }, { scope: 'demo', tenant, apiKey, awb: 'SYNTHETIC' })
  expect(result).toBeNull()
  expect(requests).toBe(0)
  expect(scan.error).toBe('invalid_configuration')
})

test('CLI never reflects an invalid selector or a configuration error', () => {
  for (const args of [[...grant, '--secret=sentinel'], grant]) {
    // Restricted runners can deny the socket pairs Node uses for child pipes.
    const directory = mkdtempSync(join(tmpdir(), 'ndr-cli-test-'))
    const stdout = join(directory, 'out')
    const stderr = join(directory, 'err')
    const files: number[] = []
    try {
      for (const file of [stdout, stderr]) files.push(openSync(file, 'wx', 0o600))
      const result = spawnSync(process.execPath, ['scripts/hosted-reviewer.ts', ...args], {
        env: { ...env, IDENTITY_HMAC_KEY: 'sentinel' }, stdio: ['ignore', ...files],
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(readFileSync(stdout, 'utf8')).toBe('')
      expect(readFileSync(stderr, 'utf8')).toBe('Hosted reviewer operation refused.\n')
    } finally {
      for (const fd of files) closeSync(fd)
      rmSync(directory, { recursive: true, force: true })
    }
  }
})
