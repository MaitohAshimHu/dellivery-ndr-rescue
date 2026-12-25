import { createMiddleware } from 'hono/factory'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { Pool } from 'pg'
import { z } from 'zod'
import { turnOutput } from '../shared/contracts.ts'
import { customerConversationHeader } from '../shared/customer.ts'
import { opsMessagesQuerySchema, uuidPattern } from '../shared/ops.ts'
import { isStop } from './conversation-intent.ts'
import { createCustomerTurnAdapter, type DemoTurnClients } from './customer-turn.ts'
import { poolOptions } from './db.ts'
import { createDemoClients } from './eval.ts'
import { messagesQueryKeys, opsRoutes, strictQuery } from './ops.ts'
import { customerAuth, customerSessionSeconds } from './persistence/browser-customers.ts'
import { browserTokenPattern, loginRetrySeconds, operatorAuth, operatorPassword, operatorSessionSeconds,
  operatorUsername, type OperatorSession } from './persistence/browser-operators.ts'
import { configuredDemoCredential, demoChatEnabled, demoProviderEnabled } from './persistence/credentials.ts'
import { persistenceConfig } from './persistence/protection.ts'
import type { Store } from './persistence/records.ts'
import { createDeliveryClient, type DeliveryClient } from './tms/delivery-actions.ts'
import { sharedTmsReliability } from './tms/reliability.ts'
import { sandboxDeliveryEvidence } from './tms/sandbox-delivery.ts'

export type BrowserOrigin = { origin: string; secure: boolean }
export type BrowserOptions = BrowserOrigin & {
  store: Store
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

export function configuredBrowserAuth(env = process.env): BrowserOptions | null {
  const origin = browserOrigin(env)
  if (!origin || !env.DATABASE_URL) return null
  try {
    const config = persistenceConfig(env)
    const pool = new Pool({ ...poolOptions(env.DATABASE_URL, env.PG_CA_FILE), max: 4, allowExitOnIdle: true,
      statement_timeout: 2500, lock_timeout: 1500 })
    pool.on('error', () => console.error('Browser authentication database unavailable'))
    const automatedCustomerTurns = demoChatEnabled(env)
    const demoCredential = demoProviderEnabled(env) ? configuredDemoCredential(env) : null
    const demoClients = demoCredential && automatedCustomerTurns
      ? createDemoClients(fetch, sharedTmsReliability)
      : undefined
    const demoDelivery = demoClients?.delivery ?? (demoCredential
      ? createDeliveryClient(fetch, sharedTmsReliability, sandboxDeliveryEvidence)
      : undefined)
    return {
      ...origin,
      store: { pool, config, ...(demoCredential ? { demoCredential } : {}) },
      demoDelivery,
      ...(demoClients ? { demoClients } : {}),
      automatedCustomerTurns,
    }
  } catch {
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
  readonly status: 400 | 403 | 413 | 415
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

export function browserAuthRoutes({ origin, secure, store, demoDelivery, demoClients, automatedCustomerTurns }: BrowserOptions) {
  const app = new Hono<OperatorContext>()
  const operators = operatorAuth(store)
  const customers = customerAuth(store)
  const customerTurns = createCustomerTurnAdapter(store, { demoDelivery, demoClients, automatedCustomerTurns })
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

  async function input<T>(c: Context, schema: z.ZodType<T>) {
    if (c.req.header('Origin') !== origin) throw new InputError(403, 'origin_denied')
    const value = schema.safeParse(await readBrowserJson(c.req.raw))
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
  app.route('/ops', opsRoutes({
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
  app.post('/customer/stop', async c => {
    const body = await input(c, stopInput)
    const result = await customerTurns.stop(cookieToken(c, customerCookie), body.text, customerBinding(c))
    if (result.kind === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
    return result.kind === 'suppressed' ? c.body(null, 204) : c.json({ error: 'unauthorized' }, 401)
  })
  app.get('/customer/messages', async c => {
    const parsed = opsMessagesQuerySchema.safeParse(strictQuery(c, messagesQueryKeys))
    const binding = customerBinding(c)
    if (!parsed.success || (!binding && (parsed.data.after_seq || parsed.data.before_seq))) {
      throw new InputError(400, 'invalid_input')
    }
    const result = await customers.history(cookieToken(c, customerCookie), binding, parsed.data, automatedCustomerTurns === true)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'conversation_changed') return c.json({ error: 'conversation_changed' }, 409)
    return c.json(result.data)
  })
  app.post('/customer/messages', async c => {
    const body = await input(c, customerMessageInput)
    const outcome = await customerTurns.message(cookieToken(c, customerCookie), body.text, customerBinding(c))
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
