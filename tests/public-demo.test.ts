import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, test, vi } from 'vitest'
import { configuredBrowserAuth } from '../server/browser-auth.ts'
import { createApp } from '../server/app.ts'
import { configuredDemoCredential } from '../server/persistence/credentials.ts'
import { conversations } from '../server/persistence/conversations.ts'
import { resolveDemoAutomationPlan } from '../server/demo-automation.ts'
import { resolveOptOutWorkerPlan } from '../server/eval.ts'
import type { Config } from '../server/persistence/protection.ts'
import { scanOpenNdrs } from '../server/tms/ingestion.ts'

const tenant = 'demo-public-' + randomUUID()
const apiKey = randomUUID()
const config = {} as Config

test('public exercises cannot become provider targets when all workers are enabled', () => {
  const env = { TMS_DEMO_TENANT_ID: tenant, TMS_API_KEY: apiKey, DEMO_TMS_ENABLED: 'true',
    TMS_POLL_ENABLED: 'true', DEMO_AUTOMATION_ENABLED: 'true', DEMO_CHAT_ENABLED: 'true',
    EVAL_ENABLED: 'true', GEMINI_ENABLED: 'true', DATABASE_URL: 'postgresql://synthetic@db.invalid/rescue',
    IDENTITY_HMAC_KEY: Buffer.alloc(32, 1).toString('base64'), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64') }
  expect(Boolean(configuredDemoCredential(env))).toBe(false)
  const imported = { ...env, TMS_DEMO_TENANT_ID: 'demo-public-imported' }
  expect(configuredDemoCredential(imported)?.tenant).toBe('demo-public-imported')
  expect(resolveDemoAutomationPlan(env).enabled).toBe(false)
  expect(resolveOptOutWorkerPlan(env)).toMatchObject({ demo: false, evaluator: true })
})

test('no lookup or ingestion even with an explicitly supplied credential', async () => {
  let attempts = 0
  const pool = { connect() { attempts++; throw Error() } } as unknown as Pool
  const result = await conversations(pool, config).start({
    lookupNdr: async () => { attempts++; return { kind: 'unavailable' } },
  }, { tenant, apiKey, scope: 'demo', awb: 'SAMPLE001' })
  expect(result).toBeNull()
  expect(attempts).toBe(0)
  const scan = await scanOpenNdrs(pool, { tenant, apiKey, config, maxPages: 1 })
  expect(scan.error).toBe('invalid_configuration')
  expect(attempts).toBe(0)
})

test('without opt-in, browser auth alone cannot start or use guest access', async () => {
  const app = createApp(undefined, { enabled: false }, {
    origin: 'https://example.invalid', secure: true, store: { pool: {} as Pool, config },
  })
  for (const path of ['start', 'end', 'customer/stop', 'ops/conversations']) {
    expect((await app.request('/api/demo/' + path, { method: 'POST' })).status).toBe(404)
  }
  expect((await app.request('/api/demo/session')).status).toBe(404)
  expect(await (await app.request('/api/demo/config')).json()).toEqual({ enabled: false })
})

test('only literal opt-in with valid browser settings advertises the exercise, without opening a pool connection', async () => {
  const env = { BROWSER_AUTH_ORIGIN: 'https://example.invalid', DATABASE_URL: 'postgresql://synthetic@db.invalid/rescue',
    IDENTITY_HMAC_KEY: Buffer.alloc(32, 1).toString('base64'), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64') }
  for (const value of [undefined, '1', 'false', 'true']) {
    const browser = configuredBrowserAuth({ ...env, PUBLIC_DEMO_ENABLED: value })
    expect(browser).toBeTruthy()
    const app = createApp(undefined, { enabled: false }, browser)
    expect(await (await app.request('/api/demo/config')).json()).toEqual({ enabled: value === 'true' })
    expect(browser?.publicDemo?.store.pool.totalCount ?? 0).toBe(0)
    await browser?.publicDemo?.close()
    await browser?.store.pool.end()
  }
  expect(configuredBrowserAuth({ ...env, PUBLIC_DEMO_ENABLED: 'true', BROWSER_AUTH_ORIGIN: 'http://example.invalid' })).toBeNull()
})

test('case URLs accept a single UUID selector, and no arbitrary AWB or nested path', async () => {
  const { isSpaRoute, reviewCaseId } = await import('../shared/ops.ts')
  const id = randomUUID()
  expect(reviewCaseId('/demo/chat/' + id)).toBe(id)
  expect(isSpaRoute('/demo/chat/' + id)).toBe(true)
  for (const path of ['/demo/chat/SAMPLE001', '/demo/chat/' + id + '/edit', '/demo/ops/' + id]) {
    expect(reviewCaseId(path)).toBeUndefined()
    expect(isSpaRoute(path)).toBe(false)
  }
})

test('the guest API rejects stale and foreign selectors before history, write or STOP', async () => {
  const { createPublicDemo } = await import('../server/persistence/public-demo.ts')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const { randomBytes } = await import('node:crypto')
  const config = persistenceConfig({ IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') })
  const demo = createPublicDemo({}, config)
  const origin = 'https://example.invalid'
  const first = randomUUID()
  const selected = randomUUID()
  const token = randomBytes(32).toString('base64url')
  const other = randomBytes(32).toString('base64url')
  expect(demo.caseToken(token, selected) === demo.caseToken(token, first)).toBe(false)
  expect(demo.caseToken(token, selected) === demo.caseToken(other, selected)).toBe(false)
  const guest = {
    ...demo,
    async resolve(value?: string, _db?: unknown, id?: string) {
      if (value !== token || (id && id !== selected && id !== first)) return null
      return { tenant, id: first, operatorId: randomUUID(), expires: new Date(), remaining: 1, fingerprint: Buffer.alloc(32) }
    },
  }
  const app = createApp(undefined, { enabled: false }, { origin, secure: true, store: demo.store, publicDemo: guest })
  try {
    const headers = { Origin: origin, 'Content-Type': 'application/json', Cookie: '__Host-ndr_demo=' + token }
    expect((await app.request('/api/demo/session', { headers: { ...headers, 'X-Review-Case': selected } })).status).toBe(200)
    for (const [cookie, selector, binding] of [[token, selected, first], [token, first, selected],
      [other, selected, selected], [token, randomUUID(), selected]] as const) {
      for (const [path, text] of [['messages', ''], ['messages', 'Hello'], ['stop', 'STOP']] as const) {
        const response = await app.request('/api/demo/customer/' + path, {
          headers: { ...headers, Cookie: '__Host-ndr_demo=' + cookie, 'X-Review-Case': selector, 'X-Customer-Conversation': binding },
          ...(text ? { method: 'POST', body: JSON.stringify({ text }) } : {}),
        })
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: 'unauthorized' })
      }
    }
    expect(demo.store.pool.totalCount).toBe(0)
  } finally {
    await demo.close()
  }
})

test('a customer tab pins a single case independently of desk selection and ends only its original workspace', async () => {
  const workspace = randomUUID()
  const first = randomUUID()
  const second = randomUUID()
  const requests: { url: string; headers: Headers }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, headers: new Headers(init.headers) })
    return Response.json({ conversation_id: workspace, remaining_ms: 5000 })
  })
  vi.stubGlobal('navigator', {})
  async function tab(id: string) {
    vi.resetModules()
    vi.stubGlobal('location', { pathname: '/demo/chat/' + id })
    const view = await import('../web/public-demo.ts')
    await view.currentExercise()
    return view
  }
  try {
    const a = await tab(first)
    const b = await tab(second)
    const path = '/api/customer/messages'
    await a.browserRequest(path, {})
    await b.browserRequest(path, { method: 'POST', headers: { 'X-Customer-Conversation': second } })
    await a.browserRequest('/api/customer/stop', { method: 'POST', headers: { 'X-Customer-Conversation': first } })
    expect(() => a.browserRequest(path, { headers: { 'X-Customer-Conversation': second } })).toThrow()
    expect(() => b.browserRequest('/api/ops/metrics', {})).toThrow()
    expect(() => b.browserRequest('/api/customer/auth/exchange', {})).toThrow()
    await b.changeExercise('end')
    expect(requests.slice(2).map(r => [r.url, r.headers.get('X-Review-Case'), r.headers.get('X-Customer-Conversation')]))
      .toEqual([
        ['/api/demo/customer/messages', first, first],
        ['/api/demo/customer/messages', second, second],
        ['/api/demo/customer/stop', first, first],
        ['/api/demo/end', null, workspace],
      ])
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('saturated guest routes reserve bounded STOP and End slots and release them on completion', async () => {
  const { randomBytes } = await import('node:crypto')
  const { createPublicDemo } = await import('../server/persistence/public-demo.ts')
  const demo = createPublicDemo({}, config)
  const origin = 'https://example.invalid'
  const validFormatCookie = '__Host-ndr_demo=' + randomBytes(32).toString('base64url')
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let count = 0
  const guest = { ...demo, async resolve() { count++; await hold; return null } }
  const app = createApp(undefined, { enabled: false }, { origin, secure: true, store: demo.store, publicDemo: guest })
  const post = (path: string, text?: string, cookie?: string) => app.request('/api/demo/' + path, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ text }),
  })
  const pending = Array.from({ length: 24 }, () => app.request('/api/demo/session'))
  try {
    await vi.waitFor(() => expect(count).toBe(24))
    expect((await post('customer/messages', 'hello', validFormatCookie)).status).toBe(503)
    // Missing, malformed, or duplicate cookies on typed STOP must be rejected
    // before reading the body or consuming reserve slots.
    const noCookieReq = new Request(origin + '/api/demo/customer/messages', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'STOP' }),
    })
    const getReaderSpy = vi.spyOn(noCookieReq.body!, 'getReader')
    const noCookie = await app.request(noCookieReq)
    expect(noCookie.status).toBe(503)
    expect(getReaderSpy).not.toHaveBeenCalled()
    expect(noCookieReq.bodyUsed).toBe(false)
    expect((await post('customer/messages', 'STOP', '__Host-ndr_demo=bad')).status).toBe(503)
    expect((await post('customer/messages', 'STOP', `${validFormatCookie}; ${validFormatCookie}`)).status).toBe(503)
    expect(count).toBe(24)

    // Oversized, unsupported-media-type, malformed-JSON, and non-STOP requests at saturation
    // cancel streams cleanly and release reserve slots so valid STOP traffic still gets through.
    const oversizedReq = new Request(origin + '/api/demo/customer/messages', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: validFormatCookie },
      body: JSON.stringify({ text: 'a'.repeat(5000) }),
    })
    expect((await app.request(oversizedReq)).status).toBe(413)
    let streamCancelled = false
    const chunkedOversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3000).fill(97))
        controller.enqueue(new Uint8Array(3000).fill(97))
      },
      cancel() { streamCancelled = true },
    })
    const streamReq = new Request(origin + '/api/demo/customer/messages', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: validFormatCookie },
      body: chunkedOversized,
      duplex: 'half',
    } as RequestInit)
    expect((await app.request(streamReq)).status).toBe(413)
    expect(streamCancelled).toBe(true)
    expect((await app.request('/api/demo/customer/messages', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'text/plain', Cookie: validFormatCookie },
      body: 'STOP',
    })).status).toBe(415)
    expect((await app.request('/api/demo/customer/messages', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: validFormatCookie },
      body: '{invalid',
    })).status).toBe(400)
    expect((await post('customer/messages', 'hello', validFormatCookie)).status).toBe(503)
    expect(count).toBe(24)

    pending.push(
      post('customer/messages', 'STOP: no more', validFormatCookie),
      post('customer/messages', "don't message me again", validFormatCookie),
    )
    await vi.waitFor(() => expect(count).toBe(26))
    pending.push(post('customer/stop', 'STOP', validFormatCookie), post('end', undefined, validFormatCookie))
    await vi.waitFor(() => expect(count).toBe(28))
    expect((await post('customer/stop', 'STOP', validFormatCookie)).status).toBe(503)
    release()
    expect((await Promise.all(pending)).every(r => r.status === 401)).toBe(true)
    expect((await app.request('/api/demo/session')).status).toBe(401)
  } finally { release(); await demo.close() }
})

test('connected sandbox start accounting separates valid resumes from allocation and bounds invalid-cookie DB work', async () => {
  const { randomBytes } = await import('node:crypto')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const { createSandboxDesk, deskCredential } = await import('../server/persistence/sandbox-desk.ts')
  const cfg = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const cred = deskCredential({ SANDBOX_DESK_API_KEY: randomUUID() }, cfg)!
  const caseIds = Array.from({ length: 6 }, () => randomUUID())
  const operatorId = randomUUID()
  const activeTokens = new Set<string>()
  const assignedBatches: string[] = []
  let readyBatchCount = 0
  let activeCount = 0
  let queries = 0
  let connects = 0
  let tenantLocks = 0
  let locked = Promise.resolve()
  const makeClient = () => {
    let releaseLock = () => {}
    return {
      async query(sql: string, params: unknown[] = []) {
        queries++
        if (sql === 'BEGIN') {
          const prev = locked
          locked = new Promise<void>(resolve => { releaseLock = resolve })
          await prev
          return { rows: [], rowCount: 0 }
        }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          releaseLock()
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('FROM tenants') && sql.includes('FOR UPDATE')) {
          tenantLocks++
          return { rows: [{ '?column?': 1 }], rowCount: 1 }
        }
        if (sql.includes('FROM sandbox_desks d JOIN sandbox_cases f') && sql.includes('token_digest=$2')) {
          const digest = params[1] as Buffer
          if (!activeTokens.has(digest.toString('hex'))) return { rows: [], rowCount: 0 }
          return {
            rows: caseIds.map(id => ({ id, operator: operatorId, expires: new Date(Date.now() + 1_800_000), remaining: 1_800_000 })),
            rowCount: 6,
          }
        }
        if (sql.includes('FROM sandbox_desks WHERE tenant_id=$1 AND ended_at IS NULL')) {
          return { rows: Array.from({ length: activeCount }, () => ({})), rowCount: activeCount }
        }
        if (sql.startsWith('UPDATE sandbox_desks SET check_until=')) return { rows: [{ lease: 'live' }], rowCount: 1 }
        if (sql.includes('HAVING count(*)=6')) {
          if (readyBatchCount <= 0) return { rows: [], rowCount: 0 }
          return { rows: [{ batch_id: params[3] ?? randomUUID(), ids: caseIds, inventory_seal: Buffer.alloc(32) }], rowCount: 1 }
        }
        if (sql.startsWith('UPDATE sandbox_desks SET token_digest=$3')) {
          readyBatchCount--
          activeCount++
          const tokenDigest = (params[2] as Buffer).toString('hex')
          activeTokens.add(tokenDigest)
          assignedBatches.push(params[1] as string)
          return { rows: [{ expires_at: new Date(Date.now() + 1_800_000), assigned_at: new Date().toISOString() }], rowCount: 1 }
        }
        if (sql.startsWith('INSERT INTO browser_customer_sessions')) return { rows: [], rowCount: 6 }
        if (sql.includes('FROM conversations c JOIN tenants t')) {
          return { rows: [{ tenant: cred.tenant, id: params[1], owner: 'bot', reasonCode: 'CUSTOMER_NOT_REACHABLE',
            sequence: '1', state: 'open', authorized: true, closed: false, suppressed: false, identified: true,
            hasInbound: false, version: '2' }], rowCount: 1 }
        }
        if (/^(INSERT|UPDATE)/.test(sql)) return { rows: [], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      },
      release() {},
    }
  }
  const pool = {
    async connect() { connects++; return makeClient() },
    async query(sql: string, params: unknown[] = []) { return makeClient().query(sql, params) },
  } as unknown as Pool
  const desk = createSandboxDesk({ pool, config: cfg, demoCredential: cred }, async () => 'valid')

  // Empty inventory consumes unmatchedAttempts (not allocations) and stops at 24/min.
  for (let i = 0; i < 24; i++) expect((await desk.start()).kind).toBe('busy')
  const beforeLimited = { queries, connects, tenantLocks }
  expect((await desk.start()).kind).toBe('limited')
  expect({ queries, connects, tenantLocks }).toEqual(beforeLimited)

  // Malformed previous cookies are rejected before touching the database.
  expect((await desk.start('not-a-valid-token')).kind).toBe('limited')
  expect({ queries, connects, tenantLocks }).toEqual(beforeLimited)

  // Syntactically valid but invalid previous-session cookies after saturation MUST acquire
  // ZERO tenant locks and at most 12 bounded read-only lookups across 25 attempts.
  const invalidToken = () => randomBytes(32).toString('base64url')
  const beforeInvalidFlood = { queries, connects, tenantLocks }
  for (let i = 0; i < 25; i++) {
    expect((await desk.start(invalidToken())).kind).toBe('limited')
  }
  expect(tenantLocks).toBe(beforeInvalidFlood.tenantLocks)
  expect(connects).toBe(beforeInvalidFlood.connects)
  expect(queries - beforeInvalidFlood.queries).toBe(12)

  // With fresh inventory and a new desk instance, test concurrent invalid cookies
  // and verify admission accounting prevents unbounded tenant-lock acquisition.
  const floodDesk = createSandboxDesk({ pool, config: cfg, demoCredential: cred }, async () => 'valid')
  queries = 0; connects = 0; tenantLocks = 0
  const floodResults = await Promise.all(Array.from({ length: 40 }, () => floodDesk.start(invalidToken())))
  expect(floodResults.filter(r => r.kind === 'limited').length).toBeGreaterThanOrEqual(16)
  expect(tenantLocks).toBeLessThanOrEqual(24)

  // Allocate 1 workspace, resume 30 times, and verify resumes never consume allocation or lock capacity.
  readyBatchCount = 26
  activeCount = 0
  activeTokens.clear()
  assignedBatches.length = 0
  const desk2 = createSandboxDesk({ pool, config: cfg, demoCredential: cred }, async () => 'valid')
  const first = await desk2.start()
  expect(first.kind).toBe('ready')
  if (first.kind !== 'ready' || !first.token) throw Error('expected ready token')
  const locksAfterFirst = tenantLocks
  for (let i = 0; i < 30; i++) {
    const resumed = await desk2.start(first.token)
    expect(resumed).toMatchObject({ kind: 'ready', exercise: { id: first.exercise.id } })
  }
  expect(assignedBatches).toHaveLength(1)
  expect(tenantLocks).toBe(locksAfterFirst)

  // Expired/invalid previous cookie allocates fresh workspace when below caps and inventory exists.
  const replaced = await desk2.start(invalidToken())
  expect(replaced.kind).toBe('ready')
  expect(assignedBatches).toHaveLength(2)

  // Concurrent allocation stays serialized and hits the 16 active-workspace capacity bound.
  const concurrent = await Promise.all(Array.from({ length: 20 }, () => desk2.start()))
  expect(concurrent.filter(r => r.kind === 'ready')).toHaveLength(14)
  expect(concurrent.filter(r => r.kind === 'busy')).toHaveLength(6)
  expect(activeCount).toBe(16)

  // Free active slots and fill the remaining 8 allocations up to 24 total per minute.
  activeCount = 0
  for (let i = 0; i < 8; i++) expect((await desk2.start()).kind).toBe('ready')
  expect(assignedBatches).toHaveLength(24)
  // 25th new allocation is rate-limited, while valid resume still succeeds (0 tenant locks).
  const locksBeforeLimited = tenantLocks
  expect((await desk2.start()).kind).toBe('limited')
  expect((await desk2.start(first.token)).kind).toBe('ready')
  expect(tenantLocks).toBe(locksBeforeLimited)

  // Even when unmatchedAttempts is saturated at 24, a legitimate valid resume still works
  // inside the bounded post-saturation read-only allowance (0 tenant locks).
  const desk3 = createSandboxDesk({ pool, config: cfg, demoCredential: cred }, async () => 'valid')
  readyBatchCount = 1
  activeCount = 0
  const live = await desk3.start()
  if (live.kind !== 'ready' || !live.token) throw Error('expected live token')
  readyBatchCount = 0
  for (let i = 0; i < 24; i++) expect((await desk3.start()).kind).toBe('busy')
  const locksBeforeSatResume = tenantLocks
  expect((await desk3.start(live.token)).kind).toBe('ready')
  expect(tenantLocks).toBe(locksBeforeSatResume)
})

test('connected sandbox config enforces assignment headroom and does not break ordinary browser auth when disabled', async () => {
  const { randomBytes } = await import('node:crypto')
  const { maxSandboxReminderBudgetMs, persistenceConfig } = await import('../server/persistence/protection.ts')
  const { openLockedDemoConversation } = await import('../server/persistence/demo-opening.ts')
  const { createSandboxDesk, deskCredential } = await import('../server/persistence/sandbox-desk.ts')
  const keys = {
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  }
  const defaults = persistenceConfig(keys)
  expect(defaults.reminderMs).toBe(900_000)
  expect(defaults.handoffMs).toBe(900_000)
  expect(defaults.sandboxReminderMs).toBe(600_000)
  expect(defaults.sandboxHandoffMs).toBe(600_000)
  expect(maxSandboxReminderBudgetMs).toBe(1_740_000)
  expect(defaults.sandboxReminderMs + defaults.sandboxHandoffMs).toBeLessThan(1_800_000)

  const custom = persistenceConfig({
    ...keys,
    SANDBOX_DESK_REMINDER_DELAY_MS: '120000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '180000',
  })
  expect(custom.reminderMs).toBe(900_000)
  expect(custom.handoffMs).toBe(900_000)
  expect(custom.sandboxReminderMs).toBe(120_000)
  expect(custom.sandboxHandoffMs).toBe(180_000)
  // Exact boundary accepted; 1 ms above rejected; classic 15+15 min rejected.
  expect(persistenceConfig({
    ...keys,
    SANDBOX_DESK_REMINDER_DELAY_MS: '870000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '870000',
  }).sandboxReminderMs).toBe(870_000)
  for (const invalid of [
    { SANDBOX_DESK_REMINDER_DELAY_MS: '0' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '-1' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '1.5' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: 'NaN' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: 'Infinity' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '99999999999999999' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '870001', SANDBOX_DESK_HANDOFF_DELAY_MS: '870000' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '900000', SANDBOX_DESK_HANDOFF_DELAY_MS: '900000' },
    { SANDBOX_DESK_REMINDER_DELAY_MS: '1800000' },
  ]) {
    expect(() => persistenceConfig({ ...keys, ...invalid }), JSON.stringify(invalid)).toThrow()
    expect(() => persistenceConfig({ ...keys, ...invalid }, 'sandbox'), JSON.stringify(invalid)).toThrow()
  }

  // Disabled connected mode must NOT let malformed sandbox-only durations break ordinary browser auth.
  const baseBrowserEnv = {
    ...keys,
    BROWSER_AUTH_ORIGIN: 'https://synthetic.invalid',
    DATABASE_URL: 'postgresql://synthetic@db.invalid/rescue',
    SANDBOX_DESK_API_KEY: randomUUID(),
    SANDBOX_DESK_REMINDER_DELAY_MS: 'invalid',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '1800000',
  }
  const disabledAuth = configuredBrowserAuth({ ...baseBrowserEnv, SANDBOX_DESK_ENABLED: 'false' })
  expect(disabledAuth).not.toBeNull()
  expect(disabledAuth?.sandboxDesk).toBeUndefined()
  await disabledAuth?.store.pool.end()
  const conflictAuth = configuredBrowserAuth({ ...baseBrowserEnv, SANDBOX_DESK_ENABLED: 'true', PUBLIC_DEMO_ENABLED: 'true' })
  expect(conflictAuth).not.toBeNull()
  expect(conflictAuth?.sandboxDesk).toBeUndefined()
  await conflictAuth?.publicDemo?.close()
  await conflictAuth?.store.pool.end()
  // Enabled connected mode MUST fail closed on malformed or unsafe sandbox timing.
  expect(configuredBrowserAuth({ ...baseBrowserEnv, SANDBOX_DESK_ENABLED: 'true', PUBLIC_DEMO_ENABLED: 'false' })).toBeNull()
  expect(configuredBrowserAuth({
    ...baseBrowserEnv,
    SANDBOX_DESK_ENABLED: 'true',
    PUBLIC_DEMO_ENABLED: 'false',
    SANDBOX_DESK_REMINDER_DELAY_MS: '900000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '900000',
  })).toBeNull()
  // Defense in depth: createSandboxDesk rejects unsafe manually constructed Config objects.
  const badCred = deskCredential({ SANDBOX_DESK_API_KEY: randomUUID() }, defaults)!
  expect(() => createSandboxDesk({
    pool: {} as Pool,
    config: { ...defaults, sandboxReminderMs: 900_000, sandboxHandoffMs: 900_000 },
    demoCredential: badCred,
  })).toThrow()

  // openLockedDemoConversation skips scheduled_jobs insertion for sandbox-desk tenants.
  const queries: string[] = []
  const fakeClient = {
    async query(sql: string) {
      queries.push(sql)
      if (sql.includes('FOR UPDATE OF n')) return { rows: [{ reason: 'CUSTOMER_NOT_REACHABLE', language: 'en' }], rowCount: 1 }
      if (sql.includes('FROM conversations WHERE tenant_id=$1 AND ndr_id=$2')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM conversations c JOIN tenants t')) {
        return {
          rows: [{
            tenant: 'sandbox-desk-' + 'a'.repeat(64), scope: 'demo', id: randomUUID(), ndr: 'ndr-1',
            reasonCode: 'CUSTOMER_NOT_REACHABLE', ndrStatus: 'open', language: 'en', version: '1',
            actionVersion: null, databaseTime: new Date(), state: 'open', owner: 'bot', ownerRef: null,
            proposal: null, sequence: '1', authorized: true, closed: false, hasInbound: false,
            identified: true, suppressed: false, closeReason: null,
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 1 }
    },
  }
  const outcome = await openLockedDemoConversation(
    fakeClient as never,
    { pool: {} as Pool, config: defaults },
    { tenant: 'sandbox-desk-' + 'a'.repeat(64), credentialFingerprint: Buffer.alloc(32) },
    'ndr-1',
  )
  expect(outcome).toBe('created')
  expect(queries.some(sql => sql.includes('INSERT INTO scheduled_jobs'))).toBe(false)

  // claimNextJob filters sandbox-desk jobs to actively assigned, non-ended, non-retired desks
  // and runs inside budgetedTransaction when store.budget is supplied.
  const { claimNextJob, completeJob, scheduleReminder } = await import('../server/persistence/jobs.ts')
  let claimSql = ''
  let claimParams: unknown[] = []
  await claimNextJob({
    pool: {
      async query(sql: string, params: unknown[]) {
        claimSql = sql
        claimParams = params
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool,
    config: defaults,
  }, { tenant: 'sandbox-desk-' + 'a'.repeat(64), scope: 'demo' })
  expect(claimSql).toContain('d.token_digest IS NOT NULL')
  expect(claimSql).toContain('d.retired_at IS NULL')
  expect(claimSql).toContain('d.expires_at>clock_timestamp()')
  expect(claimParams[4]).toBe(false)

  // scheduleReminder with reschedulePending re-anchors both pending and pre-assignment leased rows.
  const schedQueries: string[] = []
  const deskTenant = 'sandbox-desk-' + 'b'.repeat(64)
  const schedConv = randomUUID()
  const schedClient = {
    async query(sql: string) {
      schedQueries.push(sql)
      if (sql.includes('FROM tenants') && sql.includes('FOR UPDATE')) return { rows: [{ '?column?': 1 }], rowCount: 1 }
      if (sql.includes('FROM conversations c JOIN tenants t')) {
        return {
          rows: [{
            tenant: deskTenant, scope: 'demo', id: schedConv, ndr: 'ndr-1',
            reasonCode: 'CUSTOMER_NOT_REACHABLE', ndrStatus: 'open', language: 'en', version: '2',
            actionVersion: null, databaseTime: new Date(), state: 'open', owner: 'bot', ownerRef: null,
            proposal: null, sequence: '2', authorized: true, closed: false, hasInbound: false,
            identified: true, suppressed: false, closeReason: null,
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 1 }
    },
  }
  await scheduleReminder(
    { pool: {} as Pool, config: defaults, transactionClient: schedClient as never },
    { tenant: deskTenant, scope: 'demo', id: schedConv },
    '2',
    { reschedulePending: true, assignedAt: '2026-12-27T10:00:00.000Z' },
  )
  expect(schedQueries.some(sql =>
    sql.includes("state IN ('pending','leased')") &&
    sql.includes('lease_token=NULL') &&
    sql.includes("WHEN state='leased' THEN GREATEST(attempt_count-1,0)"),
  )).toBe(true)

  // completeJob releases a leased unassigned live sandbox desk job back to pending instead of cancelling stale.
  const executed: string[] = []
  const deskId = randomUUID()
  const jobId = randomUUID()
  const leaseId = randomUUID()
  const fakeJobClient = {
    async query(sql: string) {
      executed.push(sql)
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (sql.includes('FROM tenants') && sql.includes('FOR UPDATE')) return { rows: [{ '?column?': 1 }], rowCount: 1 }
      if (sql.includes('FROM conversations c JOIN tenants t')) {
        return {
          rows: [{
            tenant: 'sandbox-desk-' + 'a'.repeat(64), scope: 'demo', id: deskId, ndr: 'ndr-1',
            reasonCode: 'CUSTOMER_NOT_REACHABLE', ndrStatus: 'open', language: 'en', version: '2',
            actionVersion: null, databaseTime: new Date(), state: 'open', owner: 'bot', ownerRef: null,
            proposal: null, sequence: '2', authorized: true, closed: false, hasInbound: false,
            identified: true, suppressed: false, closeReason: null,
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('SELECT kind,expected_version FROM scheduled_jobs')) {
        return { rows: [{ kind: 'reminder', expected_version: '2' }], rowCount: 1 }
      }
      if (sql.includes('unassigned_live')) return { rows: [{ unassigned_live: true }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const completed = await completeJob({
    pool: { async connect() { return fakeJobClient } } as unknown as Pool,
    config: defaults,
  }, { tenant: 'sandbox-desk-' + 'a'.repeat(64), scope: 'demo', id: deskId, job: jobId, lease: leaseId })
  expect(completed).toBe(false)
  expect(executed.some(sql => sql.includes("SET state='pending'") && sql.includes('GREATEST(attempt_count-1,0)'))).toBe(true)
  expect(executed.some(sql => sql.includes("state='cancelled'"))).toBe(false)
})

test('connected access requires a dedicated credential and explicit unmixed server mode', async () => {
  const env = {
    BROWSER_AUTH_ORIGIN: 'https://synthetic.invalid', DATABASE_URL: 'postgresql://synthetic@db.invalid/rescue',
    IDENTITY_HMAC_KEY: Buffer.alloc(32, 1).toString('base64'), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
    TMS_API_KEY: randomUUID(), SANDBOX_DESK_API_KEY: randomUUID(), SANDBOX_DESK_ENABLED: 'true',
  }
  for (const overrides of [{ SANDBOX_DESK_ENABLED: undefined }, { PUBLIC_DEMO_ENABLED: 'true' },
    { TMS_API_KEY: undefined }, { SANDBOX_DESK_API_KEY: undefined }, { SANDBOX_DESK_API_KEY: env.TMS_API_KEY },
    { EVAL_VERIFY_SECOND_TMS_API_KEY: env.SANDBOX_DESK_API_KEY }]) {
    const options = configuredBrowserAuth({ ...env, ...overrides })!
    expect(options.sandboxDesk).toBeUndefined()
    expect(options.publicDemo).toBeUndefined()
    await options.store.pool.end()
  }
  const options = configuredBrowserAuth(env)!
  const desk = options.sandboxDesk!
  const binding = desk.access.store.demoCredential
  expect(binding.apiKey === env.SANDBOX_DESK_API_KEY).toBe(true)
  expect(binding.tenant).toMatch(/^sandbox-desk-[a-f0-9]{64}$/)
  expect(options.store.demoCredential).toBeUndefined()
  expect(options.automatedCustomerTurns).toBe(false)
  expect(desk.interpreter).toBeUndefined()
  expect(configuredDemoCredential({ ...env, TMS_DEMO_TENANT_ID: binding.tenant })).toBeNull()
  const app = createApp(undefined, { enabled: false }, options)
  expect(await (await app.request('/api/demo/config')).json()).toEqual({ enabled: true, sandbox: true })
  expect((await app.request('/api/demo/start', { method: 'POST', headers: {
    Origin: env.BROWSER_AUTH_ORIGIN, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ awb: 'UNASSIGNED' }) })).status).toBe(400)
  expect(options.store.pool.totalCount).toBe(0)
  await options.store.pool.end()
})
