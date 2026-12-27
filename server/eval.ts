import type { Context, Hono } from 'hono'
import { messageInput, startInput, startOutput, turnOutput } from '../shared/contracts.ts'
import { conversationService, ConversationError } from './conversation.ts'
import type { TurnBudget } from './conversation.ts'
import { deliveryWorkerPass, startOptOutWorker } from './delivery-dispatch.ts'
import { defaultInterpreter, type InterpretationClient } from './gemini.ts'
import { createDeliveryClient } from './tms/delivery-actions.ts'
import { createPool } from './db.ts'
import { configuredDemoCredential, demoProviderEnabled, type DemoCredentialBinding } from './persistence/credentials.ts'
import { ConfigurationError, persistenceConfig } from './persistence/protection.ts'
import type { Store } from './persistence/records.ts'
import { createAddressClient } from './tms/address.ts'
import { sandboxAddressEvidence, sandboxDeliveryEvidence } from './tms/sandbox-delivery.ts'
import { sharedTmsReliability, type SandboxReliability } from './tms/reliability.ts'
import { createTmsClient } from './tms/client.ts'
import { createReattemptClient } from './tms/reattempt.ts'
import { sandboxEvidence } from './tms/sandbox.ts'
import { isValidApiKey, isValidAwb } from './tms/request-values.ts'
import { databaseFailure } from './tms/postgres-rate-limiter.ts'

type Service = Pick<ReturnType<typeof conversationService>, 'start' | 'message'>
export interface EvalOptions {
  enabled: boolean
  service?: Service
  timeoutMs?: number
}

const statuses = {
  missing: 404, conflict: 409, authentication: 401, rate_limit: 429,
  timeout: 504, provider: 502, unavailable: 503,
} as const

function defaultStore() {
  const config = persistenceConfig(
    process.env,
    process.env.SANDBOX_DESK_ENABLED === 'true' && process.env.PUBLIC_DEMO_ENABLED !== 'true'
      ? 'sandbox'
      : 'browser',
  )
  if (!process.env.DATABASE_URL?.trim()) throw new ConfigurationError(['DATABASE_URL'], true)
  let pool
  try {
    pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
  } catch {
    throw new ConfigurationError(['DATABASE_URL', 'PG_CA_FILE'])
  }
  pool.on('error', () => console.error('Conversation database unavailable'))
  return { pool, config }
}

function createDefaultDeliveryRuntime() {
  const store = defaultStore()
  const delivery = createDeliveryClient(fetch, sharedTmsReliability, sandboxDeliveryEvidence)
  return { store, delivery }
}

function createDefaultRuntime() {
  const { store, delivery } = defaultDeliveryRuntime()
  return { ...createEvaluatorRuntime(store, fetch, sharedTmsReliability, defaultInterpreter()), delivery }
}

export function createDemoClients(request: typeof fetch, reliability: SandboxReliability) {
  return {
    reattempt: createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence, report: diagnostic }),
    address: createAddressClient(request, reliability, { evidence: sandboxAddressEvidence, reportPin: diagnostic }),
    delivery: createDeliveryClient(request, reliability, sandboxDeliveryEvidence),
  }
}

export function createEvaluatorRuntime(store: Store, request: typeof fetch, reliability: SandboxReliability,
  interpreter?: InterpretationClient) {
  const delivery = createDeliveryClient(request, reliability, sandboxDeliveryEvidence)
  const service = conversationService(store,
    createTmsClient({ fetch: request, reliability, reportFailure: (result, status) => diagnostic('ndr_lookup', result, status) }),
    createReattemptClient({ fetch: request, reliability, evidence: sandboxEvidence, report: diagnostic }),
    createAddressClient(request, reliability, { evidence: sandboxAddressEvidence, reportPin: diagnostic }),
    delivery,
    interpreter)
  return { store, service, delivery }
}

let deliveryRuntime: ReturnType<typeof createDefaultDeliveryRuntime> | undefined
function defaultDeliveryRuntime() {
  return deliveryRuntime ??= createDefaultDeliveryRuntime()
}

let runtime: ReturnType<typeof createDefaultRuntime> | undefined
function defaultRuntime() {
  return runtime ??= createDefaultRuntime()
}

export interface OptOutWorkerPlan {
  evaluator: boolean
  demo: boolean
  demoCredential: DemoCredentialBinding | null
  demoConfigError?: 'missing_configuration' | 'invalid_configuration'
}

export function resolveOptOutWorkerPlan(
  env: Record<string, string | undefined> = process.env,
): OptOutWorkerPlan {
  const evaluator = env.EVAL_ENABLED === 'true'
  if (!demoProviderEnabled(env)) return { evaluator, demo: false, demoCredential: null }
  const missingDemo = !env.TMS_DEMO_TENANT_ID?.trim() || !env.TMS_API_KEY?.trim()
  const demoCredential = configuredDemoCredential(env)
  if (!demoCredential) {
    return {
      evaluator,
      demo: false,
      demoCredential: null,
      demoConfigError: missingDemo ? 'missing_configuration' : 'invalid_configuration',
    }
  }
  return { evaluator, demo: true, demoCredential }
}

let optOutWorker: ReturnType<typeof startOptOutWorker> | undefined
export function startOptOutWorkers(env: Record<string, string | undefined> = process.env) {
  if (optOutWorker) return
  const plan = resolveOptOutWorkerPlan(env)
  if (plan.demoConfigError) {
    console.warn(JSON.stringify({ worker: 'demo_opt_out', result: plan.demoConfigError }))
  }
  if (!plan.evaluator && !plan.demo) return
  optOutWorker = startOptOutWorker(async () => {
    const { store, delivery } = plan.evaluator ? defaultRuntime() : defaultDeliveryRuntime()
    const timeout = 12000
    const signal = AbortSignal.timeout(timeout)
    const deadlineMs = Date.now() + timeout
    const budget = { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() }
    await deliveryWorkerPass(
      { ...store, demoCredential: plan.demo ? plan.demoCredential : undefined, signal, budget },
      delivery,
      { evaluator: plan.evaluator, demo: plan.demo },
    )
  }, () => {
    if (plan.evaluator) diagnostic('delivery_worker', 'unavailable')
    else console.warn(JSON.stringify({ worker: 'demo_opt_out', result: 'unavailable' }))
  })
}
export const startEvaluatorOptOutWorker = startOptOutWorkers

export function stopOptOutWorkers() {
  if (!optOutWorker) return
  clearInterval(optOutWorker)
  optOutWorker = undefined
}

function diagnostic(stage: string, result: string, httpStatus?: number, details?: object) {
  console.warn(JSON.stringify({ evaluator: stage, result, ...(httpStatus === undefined ? {} : { upstream_status: httpStatus }),
    ...(details ? { details } : {}) }))
}
async function readBody(request: Request, signal: AbortSignal) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const bytes = new Uint8Array(65536)
  let used = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      if (used + part.value.length > bytes.length) {
        cancel()
        return undefined
      }
      bytes.set(part.value, used)
      used += part.value.length
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used))) as unknown
  } catch {
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export function registerEvaluator(app: Hono, options: EvalOptions) {
  let service = options.service
  async function handle(c: Context, budget: TurnBudget, id?: string) {
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      return c.json({ error: 'unsupported_media_type' }, 415)
    if (id !== undefined && !/^[\w-]{43}$/.test(id)) throw new ConversationError('missing')
    const body = await readBody(c.req.raw, budget.signal)
    budget.signal.throwIfAborted()
    if (body === undefined) return c.json({ error: 'too_large' }, 413)
    if (id !== undefined) {
      const parsed = messageInput.safeParse(body)
      if (!parsed.success) return c.json({ error: 'invalid_input' }, 400)
      service ??= defaultRuntime().service
      return c.json(turnOutput.parse(await service.message(id, parsed.data.text, budget)))
    }
    const parsed = startInput.safeParse(body)
    if (!parsed.success || !isValidAwb(parsed.data.awb) || !isValidApiKey(parsed.data.tms_api_key))
      return c.json({ error: 'invalid_input' }, 400)
    service ??= defaultRuntime().service
    return c.json(startOutput.parse(await service.start(parsed.data, budget)))
  }

  async function request(c: Context, id?: string) {
    const timeout = options.timeoutMs ?? 22000
    const controller = new AbortController()
    const signal = AbortSignal.any([c.req.raw.signal, controller.signal])
    const end = performance.now() + timeout
    const budget = { signal, deadlineMs: Date.now() + timeout, remainingMs: () => end - performance.now() }
    const timer = setTimeout(() => controller.abort(), timeout)
    let onAbort: (() => void) | undefined
    try {
      signal.throwIfAborted()
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new ConversationError('timeout'))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return await Promise.race([handle(c, budget, id), aborted])
    } catch (error) {
      if (signal.aborted) return c.json({ error: 'timeout' }, 504)
      if (error instanceof ConversationError) {
        if (error.diagnostic) diagnostic(id ? 'message' : 'start', error.diagnostic)
        if (error.retryAfter !== undefined) c.header('Retry-After', String(error.retryAfter))
        return c.json({ error: error.code }, statuses[error.code])
      }
      const category = databaseFailure(error)
      diagnostic(id ? 'message' : 'start', error instanceof ConfigurationError ? error.kind :
        category !== 'quota_coordination_unavailable' ? category : service ? 'application_or_persistence_failure' : 'service_initialization_failure')
      return c.json({ error: 'unavailable' }, 503)
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
  app.post('/api/eval/conversations', c => request(c))
  app.post('/api/eval/conversations/:id/messages', c => request(c, c.req.param('id')))
}
