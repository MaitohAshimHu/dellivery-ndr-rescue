import { startPolling } from '../server/tms/poll.ts'
import { serve } from '@hono/node-server'
import { createServer } from 'vite'
import { createApp } from '../server/app.ts'
import { startEvaluatorOptOutWorker } from '../server/eval.ts'
import { isSpaRoute } from '../shared/ops.ts'

const devAssetPrefixes = ['/web/', '/shared/', '/node_modules/', '/@vite/', '/@id/']
const port = Number(process.env.PORT || 3000)
const api = serve({ fetch: createApp().fetch, port, hostname: '127.0.0.1' })
const vite = await createServer({
  plugins: [{
    name: 'explicit-spa-routes',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname.startsWith('/api/') || pathname === '/api' ||
            devAssetPrefixes.some(prefix => pathname.startsWith(prefix)) ||
            isSpaRoute(pathname)) {
          return next()
        }
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Not Found')
      })
    },
  }],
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
