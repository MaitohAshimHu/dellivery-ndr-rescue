import { createSandboxDesk, deskCredential, deskValidator } from './persistence/sandbox-desk.ts'
import { createGeminiInterpreter, defaultInterpreter, type InterpretationClient } from './gemini.ts'
import { createMiddleware } from 'hono/factory'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { Pool } from 'pg'
import { z } from 'zod'
import { turnOutput } from '../shared/contracts.ts'
import { customerConversationHeader } from '../shared/customer.ts'
import { reviewCaseHeader, opsMessagesQuerySchema, uuidPattern } from '../shared/ops.ts'
import { isStop } from './conversation-intent.ts'
import { createCustomerTurnAdapter, type DemoTurnClients } from './customer-turn.ts'
import { poolOptions } from './db.ts'
import { createDemoClients } from './eval.ts'
import { messagesQueryKeys, opsRoutes, strictQuery } from './ops.ts'
import { customerAuth, customerSessionSeconds } from './persistence/browser-customers.ts'
import { browserTokenPattern, loginRetrySeconds, operatorAuth, operatorPassword, operatorSessionSeconds,
  operatorUsername, type OperatorSession } from './persistence/browser-operators.ts'
import { configuredDemoCredential, demoChatEnabled, demoProviderEnabled } from './persistence/credentials.ts'
import { localSyntheticTenant } from './persistence/demo-binding.ts'
import { createPublicDemo, exerciseSeconds } from './persistence/public-demo.ts'
import { persistenceConfig } from './persistence/protection.ts'
import type { Store } from './persistence/records.ts'
import { createDeliveryClient, type DeliveryClient } from './tms/delivery-actions.ts'
import { isValidApiKey } from './tms/request-values.ts'
import { sharedTmsReliability } from './tms/reliability.ts'
import { sandboxDeliveryEvidence } from './tms/sandbox-delivery.ts'

export type BrowserOrigin = { origin: string; secure: boolean }
export type BrowserOptions = BrowserOrigin & {
  store: Store
  sandboxOperatorId?: string // Legacy single-operator callers.
  sandboxOperatorIds?: readonly string[]
  publicDemo?: ReturnType<typeof createPublicDemo>
  sandboxDesk?: {
    access: ReturnType<typeof createSandboxDesk>
    clients: ReturnType<typeof createDemoClients>
    interpreter?: InterpretationClient
  }
  interpreter?: InterpretationClient
  demoDelivery?: DeliveryClient
  demoClients?: DemoTurnClients
  // Disabled by default (DEMO_CHAT_ENABLED=false) to preserve the Commit 18/19A 204/409 contract.
  automatedCustomerTurns?: boolean
}
type OperatorContext = { Variables: { operator: OperatorSession } }

export function browserOrigin(env: NodeJS.ProcessEnv): BrowserOrigin | null {
  const origin = env.BROWSER_AUTH_ORIGIN
  if (!origin) return null
  let url: URL
  try { url = new URL(origin) } catch { return null }
  if (url.origin !== origin) return null
  if (url.protocol === 'https:') return { origin, secure: true }
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && env.HOST === '127.0.0.1' &&
      env.BROWSER_AUTH_ALLOW_LOOPBACK_HTTP === 'true') return { origin, secure: false }
  return null
}

function sandboxChatOperators(single?: string, list?: readonly string[]) {
  if (single !== undefined && list !== undefined) return undefined
  const ids = list ?? (single ? [single] : [])
  if (!ids.length || !ids.every(id => uuidPattern.test(id))) return undefined
  const normalized = ids.map(id => id.toLowerCase())
  return new Set(normalized).size === ids.length ? normalized : undefined
}

export function configuredBrowserAuth(env = process.env): BrowserOptions | null {
  const single = env.SANDBOX_CHAT_OPERATOR_ID || undefined
  const multiple = env.SANDBOX_CHAT_OPERATOR_IDS || undefined
  if (single && multiple) console.warn('Staff chat disabled. Set only one of SANDBOX_CHAT_OPERATOR_ID and SANDBOX_CHAT_OPERATOR_IDS.')
  const origin = browserOrigin(env)
  if (!origin || !env.DATABASE_URL) {
    if (env.BROWSER_AUTH_ORIGIN || env.DATABASE_URL) console.warn('Browser authentication disabled. Check BROWSER_AUTH_ORIGIN and DATABASE_URL.')
    return null
  }
  try {
    const sandboxEnabled = env.SANDBOX_DESK_ENABLED === 'true' && env.PUBLIC_DEMO_ENABLED !== 'true'
    const config = persistenceConfig(env, sandboxEnabled ? 'sandbox' : 'browser')
    const pool = new Pool({ ...poolOptions(env.DATABASE_URL, env.PG_CA_FILE), max: 4, allowExitOnIdle: true,
      statement_timeout: 8000, lock_timeout: 1500 })
    pool.on('error', () => console.error('Browser authentication database unavailable'))
    const automatedCustomerTurns = demoChatEnabled(env)
    const interpreter = automatedCustomerTurns ? (env === process.env ? defaultInterpreter() : createGeminiInterpreter(env)) : undefined
    const demoCredential = demoProviderEnabled(env) ? configuredDemoCredential(env) : null
    const demoClients = demoCredential && automatedCustomerTurns
      ? createDemoClients(fetch, sharedTmsReliability)
      : undefined
    const demoDelivery = demoClients?.delivery ?? (demoCredential
      ? createDeliveryClient(fetch, sharedTmsReliability, sandboxDeliveryEvidence)
      : undefined)
    const desk = sandboxEnabled ? deskCredential(env, config) : undefined
    const control = env.TMS_API_KEY
    return {
      ...origin,
      sandboxOperatorIds: demoClients && demoCredential && demoCredential.tenant !== localSyntheticTenant
        ? sandboxChatOperators(single, multiple?.split(',')) : undefined,
      sandboxDesk: desk && isValidApiKey(control) ? {
        access: createSandboxDesk({ pool, config, demoCredential: desk }, deskValidator({
          control, request: fetch, transport: sharedTmsReliability,
        })),
        clients: createDemoClients(fetch, sharedTmsReliability),
        interpreter: env.SANDBOX_DESK_GEMINI === 'true' && env === process.env ? defaultInterpreter() : undefined,
      } : undefined,
      publicDemo: env.PUBLIC_DEMO_ENABLED === 'true' && env.SANDBOX_DESK_ENABLED !== 'true'
        ? createPublicDemo(poolOptions(env.DATABASE_URL, env.PG_CA_FILE), config) : undefined,
      store: { pool, config, ...(demoCredential ? { demoCredential } : {}) },
      demoDelivery, interpreter,
      ...(demoClients ? { demoClients } : {}),
      automatedCustomerTurns,
    }
  } catch {
    console.warn('Browser authentication disabled. Check database, TLS and persistence key configuration.')
    return null
  }
}

function cookieToken(c: Context, name: string) {
  const header = c.req.header('Cookie')
  if (!header || header.length > 8192) return undefined
  // Reject ambiguous cookies instead of accepting the first or last value.
  const matching = header.split(';').map(part => part.trim()).filter(part => part.startsWith(name + '='))
  const value = matching[0]?.slice(name.length + 1)
  return matching.length === 1 && value && browserTokenPattern.test(value) ? value : undefined
}

export function requireOperator(resolve: ReturnType<typeof operatorAuth>['resolve'], name: string) {
  return createMiddleware<OperatorContext>(async (c, next) => {
    const operator = await resolve(cookieToken(c, name))
    if (!operator) return c.json({ error: 'unauthorized' }, 401)
    c.set('operator', operator)
    await next()
  })
}

class InputError extends Error {
  readonly status: 400 | 403 | 413 | 415 | 429
  readonly code: string
  constructor(status: InputError['status'], code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

async function readBrowserJson(request: Request) {
  const maxBytes = 4096
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      (request.headers.has('Content-Encoding') && request.headers.get('Content-Encoding') !== 'identity')) {
    throw new InputError(415, 'unsupported_media_type')
  }
  const length = request.headers.get('Content-Length')
  if (length !== null && !/^\d+$/.test(length)) throw new InputError(400, 'invalid_input')
  if (length !== null && Number(length) > maxBytes) throw new InputError(413, 'too_large')
  const reader = request.body?.getReader()
  if (!reader) throw new InputError(400, 'invalid_input')
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
  const cancel = () => { void reader.cancel().catch(() => {}) }
  const buffer = new Uint8Array(maxBytes)
  let size = 0
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) break
      if (size + part.value.length > maxBytes) {
        cancel()
        throw new InputError(413, 'too_large')
      }
      buffer.set(part.value, size)
      size += part.value.length
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))) as unknown
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError(400, 'invalid_input')
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

const loginInput = z.strictObject({ username: operatorUsername, password: operatorPassword })
const grantInput = z.strictObject({ grant: z.string().regex(browserTokenPattern) })
const stopInput = z.strictObject({ text: z.string().min(1).max(1024).refine(isStop) })
const customerMessageInput = z.strictObject({
  text: z.string().min(1).max(2000).refine(
    value => value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/.test(value),
  ),
})
const emptyInput = z.strictObject({})

export function browserAuthRoutes({ origin, secure, store, interpreter, demoDelivery, demoClients, automatedCustomerTurns, publicDemo, sandboxDesk, sandboxOperatorId, sandboxOperatorIds }: BrowserOptions) {
  const app = new Hono<OperatorContext>()
  const operators = operatorAuth(store)
  const customers = customerAuth(store)
  const operatorCookie = secure ? '__Host-ndr_operator' : 'ndr_operator'
  const customerCookie = secure ? '__Host-ndr_customer' : 'ndr_customer'
  const operatorGuard = requireOperator(operators.resolve, operatorCookie)

  const sensitive = createMiddleware(async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
  })
  app.use('/ops/*', sensitive)
  app.use('/customer/*', sensitive)
  app.onError((error, c) => error instanceof InputError
    ? c.json({ error: error.code }, error.status) : c.json({ error: 'unavailable' }, 503))

  const emergencyBodies = new WeakMap<Request, unknown>()
  async function input<T>(c: Context, schema: z.ZodType<T>) {
    if (c.req.header('Origin') !== origin) throw new InputError(403, 'origin_denied')
    const value = schema.safeParse(emergencyBodies.get(c.req.raw) ?? await readBrowserJson(c.req.raw))
    if (!value.success) throw new InputError(400, 'invalid_input')
    return value.data
  }

  function cookie(c: Context, name: string, value: string, maxAge: number) {
    setCookie(c, name, value, { path: '/', secure, httpOnly: true, sameSite: 'Strict', maxAge })
  }

  function customerBinding(c: Context) {
    const value = c.req.header(customerConversationHeader)
    if (value === undefined) return undefined
    if (!uuidPattern.test(value)) throw new InputError(400, 'invalid_input')
    return value.toLowerCase()
  }
  const operatorView = (value: OperatorSession) => ({ operator_id: value.operatorId, tenant_id: value.tenant })

  app.post('/ops/auth/login', async c => {
    const body = await input(c, loginInput)
    const result = await operators.login(body.username, body.password, cookieToken(c, operatorCookie))
    if (result.kind === 'limited') {
      c.header('Retry-After', String(loginRetrySeconds))
      return c.json({ error: 'rate_limited' }, 429)
    }
    if (result.kind !== 'issued') return c.json({ error: 'invalid_credentials' }, 401)
    cookie(c, operatorCookie, result.token, operatorSessionSeconds)
    return c.json(operatorView(result.session))
  })
  app.get('/ops/auth/session', operatorGuard, c => c.json(operatorView(c.get('operator'))))
  app.post('/ops/auth/logout', async c => {
    await input(c, emptyInput)
    await operators.logout(cookieToken(c, operatorCookie))
    cookie(c, operatorCookie, '', 0)
    return c.body(null, 204)
  })
  const staffChat = demoClients && store.demoCredential && automatedCustomerTurns
    ? sandboxChatOperators(sandboxOperatorId, sandboxOperatorIds) : undefined
  if (staffChat) {
    app.use('/ops/sandbox-chat/*', async (c, next) => {
      if (!customerBinding(c)) throw new InputError(400, 'invalid_input')
      if (c.req.method === 'POST' && !strictQuery(c, [])) throw new InputError(400, 'invalid_input')
      await next()
    })
    app.route('/ops/sandbox-chat', messages(store, c => cookieToken(c, operatorCookie),
      { demoClients, interpreter, automatedCustomerTurns: true, sandboxOperatorIds: staffChat }))
  }
  app.route('/ops', opsRoutes({
    sandboxOperatorIds: staffChat,
    store,
    operatorCookie,
    resolveOperator: operators.resolve,
    resolveOperatorInTransaction: operators.resolveInTransaction,
    cookieToken,
    parseJsonInput: input,
    invalidInputError: () => new InputError(400, 'invalid_input'),
    requireOperatorMiddleware: operatorGuard,
  }))
  app.post('/customer/auth/exchange', async c => {
    const body = await input(c, grantInput)
    const result = await customers.exchange(body.grant, cookieToken(c, customerCookie))
    if (!result) return c.json({ error: 'invalid_grant' }, 401)
    cookie(c, customerCookie, result.token, customerSessionSeconds)
    return c.json({ conversation_id: result.ref.id })
  })
  app.get('/customer/auth/session', async c => {
    const ref = await customers.resolve(cookieToken(c, customerCookie))
    return ref ? c.json({ conversation_id: ref.id }) : c.json({ error: 'unauthorized' }, 401)
  })
  app.post('/customer/auth/logout', async c => {
    await input(c, emptyInput)
    const binding = customerBinding(c)
    const result = await customers.logout(cookieToken(c, customerCookie), undefined, binding)
    if (result === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
    cookie(c, customerCookie, '', 0)
    return c.body(null, 204)
  })
  app.route('/customer', messages(store, c => cookieToken(c, customerCookie), { demoDelivery, demoClients, automatedCustomerTurns, interpreter }))
  if (sandboxDesk) app.route('/demo', demoRoutes(sandboxDesk.access, sandboxDesk))
  else if (publicDemo) app.route('/demo', demoRoutes(publicDemo))
  return app

  function demoRoutes(demo: ReturnType<typeof createPublicDemo | typeof createSandboxDesk>,
    connected?: BrowserOptions['sandboxDesk']) {
    const routes = new Hono<OperatorContext>()
    const name = (secure ? '__Host-' : '') + (connected ? 'ndr_sandbox' : 'ndr_demo')
    const token = (c: Context) => cookieToken(c, name)
    const view = (row: { id: string; expires: Date; remaining: number }) => ({
      conversation_id: row.id, ...(connected ? { sandbox: true } : {}), expires_at: row.expires.toISOString(), remaining_ms: row.remaining,
    })
    const limited = (c: Context, busy = false) => {
      c.header('Retry-After', '60')
      return c.json({ error: busy ? 'busy' : 'rate_limit' }, busy ? 503 : 429)
    }
    let running = 0
    routes.use('*', sensitive)
    routes.use('*', async (c, next) => {
      const source = c.req.header('Origin')
      if ((source || c.req.method === 'POST') && source !== origin) throw new InputError(403, 'origin_denied')
      if ((c.req.method === 'POST' || c.req.path.endsWith('/session')) && !strictQuery(c, []))
        throw new InputError(400, 'invalid_input')
      // Bound the queue on the single offline connection too. Two of four
      // reserve slots remain available even while message bodies are parsed.
      const direct = c.req.method === 'POST' && /\/(?:end|customer\/stop)$/.test(c.req.path)
      const checkMessage = running >= 24 && c.req.method === 'POST' && c.req.path.endsWith('/customer/messages')
      if (running >= (direct ? 28 : checkMessage ? 26 : 24)) return limited(c, true)
      // Require a syntactically valid guest session cookie before consuming a reserve slot or parsing the body.
      // Full server-side authorization still runs before any customer operation.
      if (checkMessage && !token(c)) return limited(c, true)
      running++
      try {
        if (checkMessage) {
          const body = await input(c, customerMessageInput)
          if (!isStop(body.text)) return limited(c, true)
          emergencyBodies.set(c.req.raw, body)
        }
        await next()
      } finally { running-- }
    })
    routes.post('/start', async c => {
      await input(c, emptyInput)
      const result = await demo.start(token(c))
      if (result.kind !== 'ready') return limited(c, result.kind === 'busy')
      if (result.token) cookie(c, name, result.token, exerciseSeconds)
      return c.json(view(result.exercise))
    })
    function selectedCase(c: Context) {
      const value = c.req.header(reviewCaseHeader)
      if (value === undefined) return
      if (!uuidPattern.test(value)) throw new InputError(400, 'invalid_input')
      return value.toLowerCase()
    }
    routes.get('/session', async c => {
      const row = await demo.resolve(token(c), demo.store.pool, selectedCase(c))
      const binding = customerBinding(c)
      if (!row || (binding && row.id !== binding)) return c.json({ error: 'unauthorized' }, 401)
      return c.json(view(row))
    })
    const verifyExercise = createMiddleware<OperatorContext>(async (c, next) => {
      const row = await demo.resolve(token(c))
      if (!row || customerBinding(c) !== row.id) return c.json({ error: 'unauthorized' }, 401)
      c.set('operator', { tenant: row.tenant, operatorId: row.operatorId })
      await next()
    })
    routes.post('/end', verifyExercise, async c => {
      await input(c, emptyInput)
      if (!await demo.end(token(c)!, customerBinding(c)!)) return c.json({ error: 'unauthorized' }, 401)
      cookie(c, name, '', 0)
      return c.body(null, 204)
    })
    async function charge(c: Context) {
      if (!await demo.spend(token(c)!)) {
        c.header('Retry-After', '60')
        throw new InputError(429, 'rate_limit')
      }
    }
    routes.use('/customer/*', async (c, next) => {
      const selected = selectedCase(c)
      const row = await demo.resolve(token(c), demo.store.pool, selected)
      // A legacy tab without a selector can access only the original first case.
      if (!row || customerBinding(c) !== (selected ?? row.id)) return c.json({ error: 'unauthorized' }, 401)
      await next()
    })
    routes.route('/customer', messages(demo.store, c => demo.caseToken(token(c)!, customerBinding(c)!),
      { automatedCustomerTurns: true, demoClients: connected?.clients, interpreter: connected?.interpreter }, charge))
    routes.route('/ops', opsRoutes({
      store: demo.store, operatorCookie: name, cookieToken,
      resolveOperator: token => demo.resolve(token),
      resolveOperatorInTransaction: (db, value) => demo.resolve(value, db),
      requireOperatorMiddleware: verifyExercise,
      invalidInputError: () => new InputError(400, 'invalid_input'),
      async parseJsonInput(c, schema) {
        const body = await input(c, schema)
        await charge(c)
        return body
      },
    }))
    return routes
  }

  function messages(store: Store, sessionToken: (c: Context) => string | undefined, options: Parameters<typeof createCustomerTurnAdapter>[1],
    charge?: (c: Context) => Promise<void>) {
    const app = new Hono()
    const customers = customerAuth(store, options?.sandboxOperatorIds)
    const customerTurns = createCustomerTurnAdapter(store, options)
    const automatedCustomerTurns = options?.automatedCustomerTurns
    app.post('/stop', async c => {
      const body = await input(c, stopInput)
      const result = await customerTurns.stop(sessionToken(c), body.text, customerBinding(c))
      if (result.kind === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
      return result.kind === 'suppressed' ? c.body(null, 204) : c.json({ error: 'unauthorized' }, 401)
    })
    app.get('/messages', async c => {
      const parsed = opsMessagesQuerySchema.safeParse(strictQuery(c, messagesQueryKeys))
      const binding = customerBinding(c)
      if (!parsed.success || (!binding && (parsed.data.after_seq || parsed.data.before_seq))) {
        throw new InputError(400, 'invalid_input')
      }
      const result = await customers.history(sessionToken(c), binding, parsed.data, automatedCustomerTurns === true)
      if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
      if (result.kind === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
      return c.json(result.data)
    })
    app.post('/messages', async c => {
      const body = await input(c, customerMessageInput)
      if (charge && !isStop(body.text)) await charge(c)
      const outcome = await customerTurns.message(sessionToken(c), body.text, customerBinding(c))
      if (outcome.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
      if (outcome.kind === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
      if (outcome.kind === 'human_required') return c.json({ error: 'human_ownership_required' }, 409)
      if (outcome.kind === 'conflict') return c.json({ error: 'conflict' }, 409)
      if (outcome.kind === 'rate_limit') {
        if (outcome.retryAfter !== undefined) c.header('Retry-After', String(outcome.retryAfter))
        return c.json({ error: 'rate_limit' }, 429)
      }
      if (outcome.kind === 'timeout') return c.json({ error: 'timeout' }, 504)
      if (outcome.kind === 'provider') return c.json({ error: 'provider' }, 502)
      if (outcome.kind === 'unavailable') return c.json({ error: 'unavailable' }, 503)
      if (!automatedCustomerTurns) return c.body(null, 204)
      return c.json(turnOutput.parse({ messages: outcome.kind === 'suppressed' ? [] : outcome.messages }), 200)
    })
    return app
  }
}
