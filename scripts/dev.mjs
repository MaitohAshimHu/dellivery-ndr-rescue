import { startPolling } from '../server/tms/poll.ts'
import { serve } from '@hono/node-server'
import { createServer } from 'vite'
import { createApp } from '../server/app.ts'
import { startEvaluatorOptOutWorker } from '../server/eval.ts'

const port = Number(process.env.PORT || 3000)
const api = serve({ fetch: createApp().fetch, port, hostname: '127.0.0.1' })
const vite = await createServer({
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:' + port },
    fs: { strict: true, allow: [process.cwd()] },
  },
})
try {
  await vite.listen()
  vite.printUrls()
} catch (error) {
  api.close()
  await vite.close()
  throw error
}

startPolling()
startEvaluatorOptOutWorker()
