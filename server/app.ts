import { tmsWebhook } from './tms/webhook.ts'
import { configuredGeminiModel, defaultInterpreter } from './gemini.ts'
import { registerEvaluator } from './eval.ts'
import type { EvalOptions } from './eval.ts'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { proposal } from '../shared/contracts.ts'
import { deliveryWindow } from './window.ts'
import { browserAuthRoutes, configuredBrowserAuth } from './browser-auth.ts'

export function createApp(now = () => new Date(), evaluator: EvalOptions = { enabled: process.env.EVAL_ENABLED === 'true' },
  browser = configuredBrowserAuth()) {
  const app = new Hono()
  app.onError((_error, c) => c.json({ error: 'Request failed' }, 500))
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })
  app.get('/api/health', c => c.json({
    ok: true, mode: browser || (evaluator.enabled && process.env.DATABASE_URL) ? 'live' : 'preview',
    db_configured: !!process.env.DATABASE_URL, browser_auth_configured: !!browser, eval_enabled: evaluator.enabled,
    tms_webhook_enabled: process.env.TMS_WEBHOOK_ENABLED === 'true',
    tms_poll_enabled: process.env.TMS_POLL_ENABLED === 'true',
    demo_chat_enabled: process.env.DEMO_CHAT_ENABLED === 'true', demo_tms_enabled: process.env.DEMO_TMS_ENABLED === 'true',
    gemini_enabled: process.env.GEMINI_ENABLED === 'true', gemini_configured: !!defaultInterpreter(),
    gemini_model: configuredGeminiModel() ?? null,
  }))
  app.get('/api/demo/config', c => c.json(browser?.sandboxDesk ? { enabled: true, sandbox: true } : { enabled: !!browser?.publicDemo }))
  app.get('/api/window', c => c.json(deliveryWindow(now())))
  app.post('/api/preview', bodyLimit({ maxSize: 2048 }), async c => {
    if (c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return c.json({ error: 'Send JSON.' }, 415)
    }
    const result = proposal.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: 'Check the date and slot.' }, 400)
    const { date, slot } = result.data
    const day = deliveryWindow(now()).find(item => item.date === date)
    if (!day) return c.json({ error: 'Choose today or the next three days in IST.' }, 422)
    if (!day.eligible) return c.json({ error: 'Sunday is unavailable.' }, 422)
    return c.json({ date, slot, kind: 'preview' })
  })
  app.route('/api/webhooks', tmsWebhook())
  if (evaluator.enabled) registerEvaluator(app, evaluator)
  if (browser) app.route('/api', browserAuthRoutes(browser))
  app.all('/api/*', c => c.json({ error: 'Unknown API route' }, 404))
  return app
}
