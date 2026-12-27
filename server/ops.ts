import { Hono } from 'hono'
import type { Context } from 'hono'
import type { z } from 'zod'
import {
  opsListQuerySchema,
  opsMessagesQuerySchema,
  opsReplyBodySchema,
  opsTakeoverBodySchema, opsUnassignBodySchema, opsSyncBodySchema,
  opsTimelineQuerySchema,
  uuidPattern,
} from '../shared/ops.ts'
import { checkOperatorMessagePolicy, getOperatorTemplateText } from '../shared/ops-templates.ts'
import type { OperatorSession } from './persistence/browser-operators.ts'
import { customerAuth } from './persistence/browser-customers.ts'
import { decodeCursor, opsStore } from './persistence/ops.ts'
import type { Store } from './persistence/records.ts'
import { syncDemo } from './tms/poll.ts'
import type { PoolClient } from 'pg'

export type OpsRouteOptions = {
  store: Store
  sandboxOperatorIds?: readonly string[]
  operatorCookie: string
  resolveOperator: (token?: string) => Promise<OperatorSession | null>
  resolveOperatorInTransaction: (client: PoolClient, token?: string, lock?: boolean) => Promise<OperatorSession | null>
  cookieToken: (c: Context, name: string) => string | undefined
  parseJsonInput: <T>(c: Context, schema: z.ZodType<T>) => Promise<T>
  invalidInputError: () => Error
  requireOperatorMiddleware: ReturnType<typeof import('./browser-auth.ts').requireOperator>
}

type OpsContext = { Variables: { operator: OperatorSession } }

export function strictQuery(c: Context, keys: readonly string[]) {
  const url = new URL(c.req.url)
  const record: Record<string, string> = {}
  const allowed = new Set(keys)
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.has(key) || Object.hasOwn(record, key)) return null
    record[key] = value
  }
  return record
}

const listQueryKeys = ['queue', 'awb', 'brand', 'reason', 'state', 'language', 'owner', 'limit', 'cursor'] as const
export const messagesQueryKeys = ['after_seq', 'before_seq', 'limit'] as const
const timelineQueryKeys = ['after_event_id', 'limit'] as const

export function boundedSync(run = syncDemo) {
  let next = 0
  let running = false
  return async () => {
    if (running || performance.now() < next) return null
    running = true
    next = performance.now() + 60_000
    try {
      const summary = await run({ maxPages: 2, wait: false })
      return { status: summary.status, inserted: summary.inserted }
    } finally { running = false }
  }
}
const sync = boundedSync()

export function opsRoutes(options: OpsRouteOptions) {
  const app = new Hono<OpsContext>()
  const ops = opsStore(options.store, options.resolveOperatorInTransaction)
  const auth = options.requireOperatorMiddleware

  const checkId = (c: Context) => {
    const id = c.req.param('id')
    return id && uuidPattern.test(id) ? id.toLowerCase() : null
  }

  app.get('/metrics', auth, async c => {
    if (!strictQuery(c, [])) throw options.invalidInputError()
    const data = await ops.metrics(options.cookieToken(c, options.operatorCookie))
    if (!data) return c.json({ error: 'unauthorized' }, 401)
    return c.json(data)
  })

  app.get('/conversations', auth, async c => {
    const rawQuery = strictQuery(c, listQueryKeys)
    if (!rawQuery) throw options.invalidInputError()
    const parsed = opsListQuerySchema.safeParse(rawQuery)
    if (!parsed.success) throw options.invalidInputError()
    const cursor = parsed.data.cursor ? decodeCursor(parsed.data.cursor) : undefined
    if (parsed.data.cursor && !cursor) throw options.invalidInputError()
    const token = options.cookieToken(c, options.operatorCookie)
    const data = await ops.list(token, { ...parsed.data, cursor: cursor ?? undefined })
    if (!data) return c.json({ error: 'unauthorized' }, 401)
    return c.json(data)
  })

  app.get('/conversations/:id', auth, async c => {
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const result = await ops.detail(options.cookieToken(c, options.operatorCookie), id)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    if (options.sandboxOperatorIds && !result.conversation.suppressed && !result.conversation.closed_at) {
      const token = options.cookieToken(c, options.operatorCookie)
      const authorized = await customerAuth(options.store, options.sandboxOperatorIds)
        .resolveInTransaction(options.store.pool, token, false, id)
      if (authorized) result.conversation.permissions.can_open_sandbox_chat = true
    }
    return c.json({ conversation: result.conversation })
  })

  app.get('/conversations/:id/messages', auth, async c => {
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const rawQuery = strictQuery(c, messagesQueryKeys)
    if (!rawQuery) throw options.invalidInputError()
    const parsed = opsMessagesQuerySchema.safeParse(rawQuery)
    if (!parsed.success) throw options.invalidInputError()
    const result = await ops.messages(options.cookieToken(c, options.operatorCookie), id, parsed.data)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    return c.json(result.data)
  })

  app.get('/conversations/:id/timeline', auth, async c => {
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const rawQuery = strictQuery(c, timelineQueryKeys)
    if (!rawQuery) throw options.invalidInputError()
    const parsed = opsTimelineQuerySchema.safeParse(rawQuery)
    if (!parsed.success) throw options.invalidInputError()
    const result = await ops.timeline(options.cookieToken(c, options.operatorCookie), id, parsed.data)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    return c.json(result.data)
  })

  app.post('/sync', auth, async c => {
    await options.parseJsonInput(c, opsSyncBodySchema)
    if (!await ops.canSync(options.cookieToken(c, options.operatorCookie), c.get('operator')))
      return c.json({ error: 'forbidden' }, 403)
    const summary = await sync()
    if (!summary || summary.status === 'rate_limit') {
      c.header('Retry-After', '60')
      return c.json({ error: 'rate_limited' }, 429)
    }
    if (summary.status === 'busy') return c.json({ error: 'sync_busy' }, 409)
    if (!['complete', 'limited'].includes(summary.status)) return c.json({ error: 'sync_failed' }, 503)
    return c.json(summary)
  })

  app.post('/conversations/:id/reconcile', auth, async c => {
    const body = await options.parseJsonInput(c, opsTakeoverBodySchema)
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const result = await ops.reconcile(options.cookieToken(c, options.operatorCookie), c.get('operator'), id, body.expected_version)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'forbidden') return c.json({ error: 'forbidden' }, 403)
    if (result.kind !== 'ok') return c.json({ error: 'action_changed' }, 409)
    return c.json({ results: result.results })
  })

  app.post('/conversations/:id/unassign', auth, async c => {
    const body = await options.parseJsonInput(c, opsUnassignBodySchema)
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const result = await ops.unassign(options.cookieToken(c, options.operatorCookie), c.get('operator'), id,
      body.expected_version, body.target)
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    if (result.kind === 'forbidden') return c.json({ error: result.reason }, 403)
    if (result.kind === 'conflict') return c.json({ error: result.reason }, 409)
    return c.json({ changed: result.changed, conversation: result.conversation })
  })

  app.post('/conversations/:id/takeover', auth, async c => {
    const body = await options.parseJsonInput(c, opsTakeoverBodySchema)
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)
    const result = await ops.takeover(
      options.cookieToken(c, options.operatorCookie),
      c.get('operator'),
      id,
      body.expected_version,
    )
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    if (result.kind === 'conflict') return c.json({ error: result.reason }, 409)
    return c.json({ changed: result.changed, conversation: result.conversation })
  })

  app.post('/conversations/:id/messages', auth, async c => {
    const body = await options.parseJsonInput(c, opsReplyBodySchema)
    const id = checkId(c)
    if (!id) return c.json({ error: 'missing' }, 404)

    let text: string
    let language: 'en' | 'hinglish' | 'hi' | 'ta' | undefined
    if (body.mode === 'template') {
      const resolved = getOperatorTemplateText(body.template_id, body.language)
      if (!resolved) throw options.invalidInputError()
      text = resolved
      language = body.language
    } else {
      const policyResult = checkOperatorMessagePolicy(body.text)
      if (!policyResult.allowed) {
        return c.json({ error: 'policy_rejected', reason: policyResult.reason }, 422)
      }
      text = body.text
    }

    const result = await ops.reply(
      options.cookieToken(c, options.operatorCookie),
      c.get('operator'),
      id,
      body.expected_version,
      text,
      language,
    )
    if (result.kind === 'unauthorized') return c.json({ error: 'unauthorized' }, 401)
    if (result.kind === 'missing') return c.json({ error: 'missing' }, 404)
    if (result.kind === 'forbidden') return c.json({ error: result.reason }, 403)
    if (result.kind === 'conflict') return c.json({ error: result.reason }, 409)
    return c.json({
      message: result.message,
      conversation_version: result.conversation_version,
      conversation_state: result.conversation_state,
    }, 201)
  })

  return app
}
