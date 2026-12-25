import { readFile } from 'node:fs/promises'
import { startPolling } from './tms/poll.ts'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from './app.ts'
import { startEvaluatorOptOutWorker } from './eval.ts'
import { isSpaRoute } from '../shared/ops.ts'

const app = createApp()
const indexHtml = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8')
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

app.use('/assets/*', serveStatic({ root: './dist' }))
app.get('*', c => {
  const pathname = new URL(c.req.url).pathname
  if (!isSpaRoute(pathname)) return c.text('Not Found', 404)
  c.header('Content-Type', 'text/html; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Content-Security-Policy', csp)
  return c.body(indexHtml)
})

const port = Number(process.env.PORT || 3000)
serve({ fetch: app.fetch, port, hostname: process.env.HOST || '0.0.0.0' },
  () => console.log('Serving built client and API on port', port))

startPolling()
startEvaluatorOptOutWorker()
