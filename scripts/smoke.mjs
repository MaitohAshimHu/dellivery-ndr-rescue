// Start the production build on a temporary loopback port, then stop it.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const host = '127.0.0.1'
const probe = createServer().listen(0, host)
await once(probe, 'listening')
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))
const child = spawn(process.execPath, ['server/index.ts'], {
  env: { HOST: host, PORT: String(port), NODE_ENV: 'production' }, stdio: 'inherit',
})
const url = 'http://' + host + ':' + port
try {
  for (let n = 0; n < 60; n++) {
    if (child.exitCode !== null) throw Error('Server exited early')
    if ((await fetch(url + '/api/health').catch(() => null))?.ok) break
    await delay(100)
  }
  const html = await (await fetch(url)).text()
  assert.match(html, /id="root"/)
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(asset && (await fetch(url + asset)).ok)
  for (const route of ['/chat', '/ops', '/ops/login', '/preview', '/ops/conversations/11111111-1111-4111-8111-111111111111']) {
    const page = await fetch(url + route)
    assert.equal(page.status, 200, route)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff', route)
    assert.equal(page.headers.get('x-frame-options'), 'DENY', route)
    assert.match(await page.text(), /id="root"/, route)
  }
  const days = await (await fetch(url + '/api/window')).json()
  assert.equal(days.length, 4)
  const res = await fetch(url + '/api/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: days.find(d => d.eligible).date, slot: 'evening' }),
  })
  assert.equal((await res.json()).kind, 'preview')
  for (const path of [
    '/.env',
    '/package.json',
    '/server/app.ts',
    '/private/pilot/ndr_events.jsonl',
    '/demo/ops',
    '/demo/chat',
    '/demo/chat/11111111-1111-4111-8111-111111111111',
    '/api/demo/session',
    '/chat/unknown',
    '/chat/11111111-1111-4111-8111-111111111111',
    '/ops/unknown',
    '/ops/sandbox-chat/11111111-1111-4111-8111-111111111111',
    '/ops/conversations/not-a-uuid',
    '/api/ops/unknown',
  ]) {
    assert.equal((await fetch(url + path)).status, 404, path)
  }
  console.log('Production smoke passed: UI, SPA routes, asset, API, preview and private path checks.')
} finally {
  child.kill()
}
