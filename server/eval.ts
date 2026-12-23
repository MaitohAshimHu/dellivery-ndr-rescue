import type { Context, Hono } from 'hono'
import { messageInput, startInput, startOutput, turnOutput } from '../shared/contracts.ts'
import { conversationService, ConversationError } from './conversation.ts'
import type { TurnBudget } from './conversation.ts'
import { createPool } from './db.ts'
import { persistenceConfig } from './persistence/protection.ts'
import { createTmsClient } from './tms/client.ts'
import { createReattemptClient } from './tms/reattempt.ts'
import { isValidApiKey, isValidAwb } from './tms/request-values.ts'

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

function defaultService() {
  const config = persistenceConfig()
  const pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
  pool.on('error', () => console.error('Conversation database unavailable'))
  // Provider evidence is intentionally absent until the write and reconciliation contract is verified.
  return conversationService({ pool, config }, createTmsClient(), createReattemptClient())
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
      service ??= defaultService()
      return c.json(turnOutput.parse(await service.message(id, parsed.data.text, budget)))
    }
    const parsed = startInput.safeParse(body)
    if (!parsed.success || !isValidAwb(parsed.data.awb) || !isValidApiKey(parsed.data.tms_api_key))
      return c.json({ error: 'invalid_input' }, 400)
    service ??= defaultService()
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
        if (error.retryAfter !== undefined) c.header('Retry-After', String(error.retryAfter))
        return c.json({ error: error.code }, statuses[error.code])
      }
      return c.json({ error: 'unavailable' }, 503)
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
  app.post('/api/eval/conversations', c => request(c))
  app.post('/api/eval/conversations/:id/messages', c => request(c, c.req.param('id')))
}
