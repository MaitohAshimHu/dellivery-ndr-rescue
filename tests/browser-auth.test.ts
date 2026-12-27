import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { browserOrigin, configuredBrowserAuth } from '../server/browser-auth.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'

const publicOrigin = 'https://demo.example.invalid'
const local = {
  BROWSER_AUTH_ORIGIN: 'http://127.0.0.1:5173', BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'true', HOST: '127.0.0.1',
}
const passwords = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}

function fixture(secure = true, sandboxOperatorIds?: string[]) {
  const query = vi.fn(async () => { throw Error('SYNTHETIC-PRIVATE-DATABASE-SENTINEL') })
  const pool = { query } as unknown as Pool
  const loginPath = '/api/ops/auth/login'
  const origin = secure ? publicOrigin : local.BROWSER_AUTH_ORIGIN
  const evaluator = {
    start: vi.fn(async () => ({ conversation_id: 'A'.repeat(43), messages: [] })),
    message: vi.fn(async () => ({ messages: [] })),
  }
  const app = createApp(undefined, { enabled: true, service: evaluator },
    { secure, origin, sandboxOperatorIds, automatedCustomerTurns: true, demoClients: {},
      store: { pool, config: persistenceConfig(passwords), demoCredential: { tenant: 'synthetic', apiKey: 'synthetic-key' } } })
  function send(path: string, value: unknown, headers: HeadersInit = {}) {
    const merged = new Headers({ 'Content-Type': 'application/json', Origin: origin })
    new Headers(headers).forEach((value, name) => merged.set(name, value))
    return app.request(path, { method: 'POST', headers: merged, body: JSON.stringify(value) })
  }
  return { app, send, loginPath, origin, query, evaluator }
}

describe('browser authentication HTTP boundaries', () => {
  it('requires an exact HTTPS origin or explicit numeric-loopback HTTP and loopback bind', () => {
    expect(browserOrigin({ BROWSER_AUTH_ORIGIN: publicOrigin })).toEqual({ origin: publicOrigin, secure: true })
    for (const value of [publicOrigin + '/', publicOrigin + '/path', publicOrigin + '?q=1',
      'https://user@demo.example.invalid', 'http://demo.example.invalid', 'file:///site', 'null']) {
      expect(browserOrigin({ ...local, BROWSER_AUTH_ORIGIN: value })).toBeNull()
    }
    expect(browserOrigin(local)).toEqual({ origin: local.BROWSER_AUTH_ORIGIN, secure: false })
    expect(browserOrigin({ ...local, HOST: '0.0.0.0' })).toBeNull()
    expect(browserOrigin({ ...local, BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: undefined })).toBeNull()
    expect(browserOrigin({ ...local, BROWSER_AUTH_ORIGIN: 'http://localhost:5173' })).toBeNull()
  })

  it('leaves preview and evaluator-disabled behavior available when browser configuration is absent or incomplete', async () => {
    for (const env of [{}, { BROWSER_AUTH_ORIGIN: publicOrigin },
      { BROWSER_AUTH_ORIGIN: publicOrigin, DATABASE_URL: 'postgresql://synthetic@127.0.0.1/rescue_test' },
      { ...passwords, BROWSER_AUTH_ORIGIN: publicOrigin, DATABASE_URL: 'not-a-database' }]) {
      const browser = configuredBrowserAuth(env)
      expect(browser).toBeNull()
      const app = createApp(undefined, { enabled: false }, browser)
      expect((await app.request('/api/health')).status).toBe(200)
      expect((await app.request('/api/window')).status).toBe(200)
      expect((await app.request('/api/ops/auth/session')).status).toBe(404)
      expect((await app.request('/api/eval/conversations', { method: 'POST' })).status).toBe(404)
    }
  })

  it('accepts an explicit UUID list or one legacy UUID and rejects the entire invalid configuration', async () => {
    const a = 'abcdef01-1111-4111-8111-111111111111'
    const b = 'abcdef02-2222-4222-8222-222222222222'
    const allowed = async (overrides: NodeJS.ProcessEnv) => {
      const browser = configuredBrowserAuth({
        ...passwords, ...local, DATABASE_URL: 'postgresql://synthetic@127.0.0.1/rescue_test',
        DEMO_CHAT_ENABLED: 'true', DEMO_TMS_ENABLED: 'true', TMS_API_KEY: 'synthetic-key',
        TMS_DEMO_TENANT_ID: 'synthetic', ...overrides,
      })
      expect(browser).toBeTruthy()
      await browser!.store.pool.end()
      return browser!.sandboxOperatorIds
    }
    expect(await allowed({ SANDBOX_CHAT_OPERATOR_ID: a.toUpperCase() })).toEqual([a])
    const list = { SANDBOX_CHAT_OPERATOR_IDS: a.toUpperCase() + ',' + b }
    expect(await allowed(list)).toEqual([a, b])
    expect(await allowed({ ...list, SANDBOX_CHAT_OPERATOR_ID: '' })).toEqual([a, b])
    expect(await allowed({ SANDBOX_CHAT_OPERATOR_IDS: '', SANDBOX_CHAT_OPERATOR_ID: a })).toEqual([a])
    for (const invalid of ['', '*', a + ',', ',' + a, a + ', ' + b, a + ',bad,' + b, a + ',' + a.toUpperCase()]) {
      expect(await allowed({ SANDBOX_CHAT_OPERATOR_IDS: invalid })).toBeUndefined()
    }
    for (const overrides of [{}, { SANDBOX_CHAT_OPERATOR_ID: a + ',' + b },
      { ...list, SANDBOX_CHAT_OPERATOR_ID: a },
      { ...list, DEMO_CHAT_ENABLED: 'false' }, { ...list, DEMO_TMS_ENABLED: 'false' }, { ...list, TMS_API_KEY: '' },
      ...['', 'demo-ops-local', 'demo-reviewer-synthetic', 'sandbox-desk-' + 'a'.repeat(64)]
        .map(TMS_DEMO_TENANT_ID => ({ ...list, TMS_DEMO_TENANT_ID }))]) {
      expect(await allowed(overrides)).toBeUndefined()
    }
  })

  it('requires the exact origin even at a trusted proxy, and ignores forwarded origin and IP headers', async () => {
    const { app, send, loginPath, query } = fixture()
    const login = { username: 'synthetic.user', password: 'synthetic-test-password' }
    const noOrigin = await app.request(loginPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Host': 'demo.example.invalid',
        'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '127.0.0.1' }, body: JSON.stringify(login),
    })
    expect(noOrigin.status).toBe(403)
    for (const path of [loginPath, '/api/ops/auth/logout', '/api/customer/auth/exchange',
      '/api/customer/auth/logout', '/api/customer/stop']) {
      for (const Origin of ['null', 'http://demo.example.invalid', publicOrigin + '.other.invalid']) {
        const denied = await send(path, login, { Origin })
        expect(denied.status).toBe(403)
        expect(await denied.json()).toEqual({ error: 'origin_denied' })
        expect(denied.headers.get('cache-control')).toBe('no-store')
      }
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects unsafe types, invalid JSON, bad UTF-8, and oversized declared and streamed bodies', async () => {
    const { app, send, loginPath, origin, query } = fixture()
    const body = { username: 'synthetic.user', password: 'synthetic-test-password' }
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      expect((await send(loginPath, body, { 'Content-Type': type })).status).toBe(415)
    }
    expect((await send(loginPath, body, { 'Content-Encoding': 'gzip' })).status).toBe(415)
    const headers = { Origin: origin, 'Content-Type': 'application/json' }
    const request = (value: BodyInit) => app.request(loginPath, { method: 'POST', headers, body: value })
    expect((await request('{invalid')).status).toBe(400)
    expect((await request(new Uint8Array([0x22, 0xff, 0x22]))).status).toBe(400)
    expect((await send(loginPath, body, { 'Content-Length': '4097' })).status).toBe(413)
    expect((await send(loginPath, body, { 'Content-Length': '-1' })).status).toBe(400)
    const streamed = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(2048))
      controller.enqueue(new Uint8Array(2049))
      controller.close()
    } })
    expect((await app.request(new Request(origin + loginPath, {
      method: 'POST', headers: { ...headers, 'Content-Length': '1' }, body: streamed, duplex: 'half',
    } as RequestInit))).status).toBe(413)
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects caller-selected roles, tenants and identities before touching storage', async () => {
    const { send, loginPath, query } = fixture()
    const body = { username: 'synthetic.user', password: 'synthetic-test-password' }
    for (const extra of [{ tenant_id: 'elsewhere' }, { operator_id: 'other' }, { role: 'operator' }]) {
      expect((await send(loginPath, { ...body, ...extra })).status).toBe(400)
    }
    const path = '/api/customer/auth/exchange'
    for (const extra of [{ tenant_id: 'elsewhere' }, { conversation_id: 'other' }, { awb: 'A' }, { role: 'operator' }]) {
      expect((await send(path, { grant: 'A'.repeat(43), ...extra })).status).toBe(400)
    }
    expect((await send(path, { awb: 'A' })).status).toBe(400)
    expect(query).not.toHaveBeenCalled()
  })

  it('uses a separate loopback cookie and sanitizes backend errors', async () => {
    const { send, app } = fixture(false)
    const result = await send('/api/ops/auth/logout', {})
    expect(result.status).toBe(204)
    expect(result.headers.get('set-cookie')).toMatch(/^ndr_operator=;.*Max-Age=0/)
    expect(result.headers.get('set-cookie')).not.toMatch(/; Secure/)
    const failure = await app.request('/api/ops/auth/session', {
      headers: { Cookie: 'ndr_operator=' + 'A'.repeat(43) },
    })
    expect(failure.status).toBe(503)
    expect(failure.headers.get('cache-control')).toBe('no-store')
    expect(await failure.json()).toEqual({ error: 'unavailable' })
  })

  it('keeps the exact evaluator routes accessible without a browser origin or browser session', async () => {
    const { app, evaluator, query } = fixture(true, [
      '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    ])
    const headers = { 'Content-Type': 'application/json', Cookie: '__Host-ndr_operator=unrelated' }
    const start = await app.request('/api/eval/conversations', {
      method: 'POST', headers, body: JSON.stringify({ awb: 'synthetic-awb', tms_api_key: 'synthetic-key' }),
    })
    expect(await start.json()).toEqual({ conversation_id: 'A'.repeat(43), messages: [] })
    const message = await app.request('/api/eval/conversations/' + 'A'.repeat(43) + '/messages', {
      method: 'POST', headers, body: JSON.stringify({ text: 'STOP' }),
    })
    expect(await message.json()).toEqual({ messages: [] })
    expect(evaluator.message).toHaveBeenCalledWith('A'.repeat(43), 'STOP', expect.any(Object))
    expect(query).not.toHaveBeenCalled()
  })

  it('validates X-Customer-Conversation on customer logout and preserves replacement sessions on mismatch', async () => {
    const query = vi.fn(async () => ({ rows: [{ matches: false, live: true, revoked: false }], rowCount: 1 }))
    const pool = { query } as unknown as Pool
    const app = createApp(undefined, { enabled: false },
      { secure: true, origin: publicOrigin, store: { pool, config: persistenceConfig(passwords) } })
    const cookie = '__Host-ndr_customer=' + 'C'.repeat(43)
    const staleId = '11111111-1111-4111-8111-111111111111'

    // Invalid binding header fails closed before touching storage or clearing the cookie.
    const invalid = await app.request('/api/customer/auth/logout', {
      method: 'POST',
      headers: {
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-Customer-Conversation': 'not-a-uuid',
      },
      body: '{}',
    })
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('set-cookie')).toBeNull()
    expect(await invalid.json()).toEqual({ error: 'invalid_input' })
    expect(query).not.toHaveBeenCalled()

    // Bad origin still fails with 403 before binding check or cookie clear.
    const badOrigin = await app.request('/api/customer/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.invalid',
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-Customer-Conversation': staleId,
      },
      body: '{}',
    })
    expect(badOrigin.status).toBe(403)
    expect(badOrigin.headers.get('set-cookie')).toBeNull()
    expect(await badOrigin.json()).toEqual({ error: 'origin_denied' })
    expect(query).not.toHaveBeenCalled()

    // Valid mismatched binding returns 409 conversation_changed and does NOT clear cookie.
    const mismatch = await app.request('/api/customer/auth/logout', {
      method: 'POST',
      headers: {
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-Customer-Conversation': staleId,
      },
      body: '{}',
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get('set-cookie')).toBeNull()
    expect(mismatch.headers.get('cache-control')).toBe('no-store')
    expect(mismatch.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await mismatch.json()).toEqual({ error: 'conversation_changed' })
    expect(query).toHaveBeenCalledTimes(1)

    // Matching binding revokes and clears cookie with 204.
    query.mockResolvedValueOnce({ rows: [{ matches: true, live: true, revoked: true }], rowCount: 1 })
    const matched = await app.request('/api/customer/auth/logout', {
      method: 'POST',
      headers: {
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-Customer-Conversation': staleId,
      },
      body: '{}',
    })
    expect(matched.status).toBe(204)
    expect(matched.headers.get('set-cookie')).toMatch(/^__Host-ndr_customer=;.*Max-Age=0/)

    // Unbound legacy logout still revokes and clears cookie with 204.
    query.mockResolvedValueOnce({ rows: [], rowCount: 1 })
    const legacy = await app.request('/api/customer/auth/logout', {
      method: 'POST',
      headers: {
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      body: '{}',
    })
    expect(legacy.status).toBe(204)
    expect(legacy.headers.get('set-cookie')).toMatch(/^__Host-ndr_customer=;.*Max-Age=0/)
  })
})

it('exposes only non-secret configuration metadata and masks invalid model names', async () => {
  vi.stubEnv('GEMINI_MODEL', 'SECRET')
  vi.stubEnv('GEMINI_ENABLED', 'true')
  vi.stubEnv('DEMO_CHAT_ENABLED', 'true')
  try {
    const res = await createApp(undefined, { enabled: false }, null).request('/api/health')
    expect(await res.json()).toMatchObject({ ok: true, demo_chat_enabled: true, gemini_model: null,
      gemini_configured: false, eval_enabled: false, mode: 'preview' })
  } finally { vi.unstubAllEnvs() }
})
