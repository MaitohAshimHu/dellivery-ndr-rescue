import { startPolling } from './tms/poll.ts'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from './app.ts'
import { startEvaluatorOptOutWorker } from './eval.ts'

const app = createApp()
app.use('/*', serveStatic({ root: './dist' }))
const port = Number(process.env.PORT || 3000)
serve({ fetch: app.fetch, port, hostname: process.env.HOST || '0.0.0.0' },
  () => console.log('Serving built client and API on port', port))

startPolling()
startEvaluatorOptOutWorker()
