import { readFile } from 'node:fs/promises'
import { startPolling } from './tms/poll.ts'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { configuredBrowserAuth } from './browser-auth.ts'
import { createApp } from './app.ts'
import { startDemoAutomation, startSandboxMaintenance } from './demo-automation.ts'
import { startOptOutWorkers, stopOptOutWorkers } from './eval.ts'
import { isSpaRoute, operatorChatId } from '../shared/ops.ts'

const browser = configuredBrowserAuth()
const app = createApp(undefined, undefined, browser)
const indexHtml = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8')
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

app.use('/assets/*', serveStatic({ root: './dist' }))
app.get('*', c => {
  const pathname = new URL(c.req.url).pathname
  if (!isSpaRoute(pathname) || (operatorChatId(pathname) && !browser?.sandboxOperatorIds) ||
      (pathname.startsWith('/demo/') && !browser?.publicDemo && !browser?.sandboxDesk)) return c.text('Not Found', 404)
  c.header('Content-Type', 'text/html; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Content-Security-Policy', csp)
  return c.body(indexHtml)
})

const port = Number(process.env.PORT || 3000)
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST || '0.0.0.0' },
  () => console.log('Serving built client and API on port', port))

const pollTimer = startPolling()
startOptOutWorkers()
const demoAutomation = startDemoAutomation()
const stopSandbox = startSandboxMaintenance(browser?.sandboxDesk)

let shuttingDown = false
const shutdown = () => {
  if (shuttingDown) return
  shuttingDown = true
  if (pollTimer) clearInterval(pollTimer)
  stopOptOutWorkers()
  if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections()
  }
  const failsafe = setTimeout(() => process.exit(0), 5000)
  failsafe.unref()
  void Promise.allSettled([
    demoAutomation?.stop(),
    stopSandbox?.(),
    new Promise<void>(resolve => server.close(() => resolve())),
  ]).finally(() => {
    clearTimeout(failsafe)
    process.exit(0)
  })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
