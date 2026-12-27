// Reusable headless Chromium CDP acceptance harness for the Phase 04 Commit 20B customer chat.
// Uses only Node 24 built-ins, installed Chromium, synthetic fixtures and a disposable PostgreSQL schema.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { getRequestListener } from '@hono/node-server'
import { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { migrate } from './db-init.ts'
import { customerAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { takeOver } from '../server/persistence/conversations.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { append, close, locked } from '../server/persistence/records.ts'
import { isSpaRoute } from '../shared/ops.ts'

const chromeCandidates = [
  process.env.CHROMIUM_BIN,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
].filter(Boolean)

const viewports = [
  [320, 568],
  [360, 800],
  [390, 844],
  [430, 932],
  [768, 1024],
  [1366, 768],
  [1920, 1080],
]

async function findChrome() {
  for (const candidate of chromeCandidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // try next
    }
  }
  throw Error('No installed Chromium binary found; set CHROMIUM_BIN')
}

function validateDisposableDbUrl(raw) {
  if (!raw) throw Error('Set TEST_DATABASE_URL to a disposable loopback PostgreSQL 17 database (rescue_test or rescue_demo*)')
  const url = new URL(raw)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid DB protocol')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Refusing non-loopback DB host')
  if (url.search || url.hash) throw Error('Refusing DB URL with query or fragment')
  if (!/^\/rescue_(?:test|demo)(?:_[a-z0-9_]+)?$/.test(url.pathname)) {
    throw Error('Database name must be rescue_test or rescue_demo*')
  }
  return url
}

function parseArgs(argv) {
  let screenshotDir = null
  let keepScreenshots = false
  for (const arg of argv) {
    if (arg.startsWith('--screenshot-dir=')) screenshotDir = arg.slice('--screenshot-dir='.length)
    else if (arg === '--keep-screenshots') keepScreenshots = true
    else throw Error(`Unsupported argument: ${arg}`)
  }
  return { screenshotDir, keepScreenshots }
}

class CdpClient {
  #ws
  #nextId = 1
  #pending = new Map()
  #listeners = new Map()

  constructor(ws) {
    this.#ws = ws
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id) {
        const entry = this.#pending.get(msg.id)
        if (!entry) return
        this.#pending.delete(msg.id)
        if (msg.error) entry.reject(Error(`CDP ${entry.method}: ${msg.error.message}`))
        else entry.resolve(msg.result)
        return
      }
      const key = `${msg.sessionId ?? ''}:${msg.method}`
      for (const fn of this.#listeners.get(key) ?? []) fn(msg.params)
      for (const fn of this.#listeners.get(`*:${msg.method}`) ?? []) fn(msg.params, msg.sessionId)
    })
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    return new CdpClient(ws)
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  on(sessionId, method, fn) {
    const key = `${sessionId ?? ''}:${method}`
    const list = this.#listeners.get(key) ?? []
    list.push(fn)
    this.#listeners.set(key, list)
    return () => {
      const next = (this.#listeners.get(key) ?? []).filter(item => item !== fn)
      this.#listeners.set(key, next)
    }
  }

  close() {
    this.#ws.close()
  }
}

async function createPage(cdp, browserContextId, existingTarget) {
  const targetId = existingTarget ?? (await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })).targetId
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Network.enable', {}, sessionId)
  await cdp.send('DOM.enable', {}, sessionId)
  const runtimeErrors = []
  const consoleErrors = []
  const networkEvents = []
  const requestHeadersById = new Map()
  cdp.on(sessionId, 'Runtime.exceptionThrown', params => {
    runtimeErrors.push(params.exceptionDetails?.text ?? 'exception')
  })
  cdp.on(sessionId, 'Runtime.consoleAPICalled', params => {
    if (params.type === 'error') {
      consoleErrors.push(params.args?.map(a => a.value ?? a.description ?? '').join(' ') ?? 'console.error')
    }
  })
  cdp.on(sessionId, 'Network.requestWillBeSent', params => {
    requestHeadersById.set(params.requestId, {
      url: params.request.url,
      method: params.request.method,
      headers: params.request.headers,
    })
  })
  cdp.on(sessionId, 'Network.responseReceived', params => {
    const req = requestHeadersById.get(params.requestId)
    networkEvents.push({
      url: params.response.url,
      method: req?.method ?? 'GET',
      status: params.response.status,
      reqHeaders: req?.headers ?? {},
      requestId: params.requestId,
      loaderId: params.loaderId,
      resourceType: params.type,
    })
  })
  return {
    targetId,
    sessionId,
    runtimeErrors,
    consoleErrors,
    networkEvents,
    clearLogs() {
      runtimeErrors.length = 0
      consoleErrors.length = 0
      networkEvents.length = 0
    },
    async navigate(url) {
      await cdp.send('Page.navigate', { url }, sessionId)
      await waitFor(async () => evalJs(cdp, sessionId, 'document.readyState === "complete"'), 'page load')
    },
    async setViewport(width, height, mobile = width < 768) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: mobile ? 2 : 1,
        mobile,
      }, sessionId)
    },
    async eval(expression) {
      return evalJs(cdp, sessionId, expression)
    },
    async screenshot(filePath) {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(filePath, Buffer.from(data, 'base64'), { mode: 0o600 })
    },
  }
}

async function evalJs(cdp, sessionId, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId)
  if (result.exceptionDetails) {
    throw Error(`Page JS error: ${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`)
  }
  return result.result?.value
}

async function waitFor(fn, label, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(100)
  }
  throw Error(`Timed out waiting for: ${label}`)
}

async function setInputValue(page, selector, value) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) throw Error('Missing input: ' + ${JSON.stringify(selector)})
    el.focus()
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return el.value.length
  })()`)
}

async function clickSelector(page, selector) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) throw Error('Missing clickable element: ' + ${JSON.stringify(selector)})
    if (el.disabled) throw Error('Element is disabled: ' + ${JSON.stringify(selector)})
    el.click()
  })()`)
}

async function clickButtonByText(page, text) {
  await page.eval(`(() => {
    const buttons = [...document.querySelectorAll('button, a')]
    const btn = buttons.find(el => (el.textContent || '').trim() === ${JSON.stringify(text)})
    if (!btn) throw Error('Missing button: ' + ${JSON.stringify(text)})
    if (btn.disabled) throw Error('Button disabled: ' + ${JSON.stringify(text)})
    btn.click()
  })()`)
}

async function assertCleanStorageAndUrl(page, expectedPath, grantValues = []) {
  const state = await page.eval(`(async () => {
    let idbCount = 0
    try {
      if (indexedDB.databases) idbCount = (await indexedDB.databases()).length
    } catch {}
    return {
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      href: location.href,
      localLen: localStorage.length,
      sessionLen: sessionStorage.length,
      idbCount,
      xss: window.__xss ?? null,
    }
  })()`)
  assert.equal(state.pathname, expectedPath, `expected pathname ${expectedPath}, got ${state.pathname}`)
  assert.equal(state.search, '', `unexpected query string on ${expectedPath}`)
  assert.equal(state.hash, '', `unexpected hash on ${expectedPath}`)
  assert.equal(state.localLen, 0, 'localStorage must remain empty')
  assert.equal(state.sessionLen, 0, 'sessionStorage must remain empty')
  assert.equal(state.idbCount, 0, 'IndexedDB must remain empty')
  assert.equal(state.xss, null, 'XSS payload must never execute')
  for (const grant of grantValues) {
    assert(!state.href.includes(grant), 'grant must never appear in URL')
  }
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.eval(`({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    clientWidth: document.documentElement.clientWidth,
  })`)
  assert(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `Horizontal overflow at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  )
  assert(
    metrics.scrollHeight <= metrics.innerHeight + 1,
    `Unexpected document vertical overflow at ${label}: scrollHeight=${metrics.scrollHeight} > innerHeight=${metrics.innerHeight}`,
  )
  return metrics
}

async function startStaticAndApiServer(apiApp, distDir, port, origin) {
  const indexHtml = await readFile(join(distDir, 'index.html'), 'utf8')
  const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
  const honoListener = getRequestListener(apiApp.fetch)
  const mime = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', origin).pathname
    if (pathname.startsWith('/api/')) return honoListener(req, res)
    if (pathname.startsWith('/assets/')) {
      const safeName = pathname.slice('/assets/'.length)
      if (!safeName || safeName.includes('..') || safeName.includes('/')) {
        res.statusCode = 404
        return res.end('Not Found')
      }
      try {
        const content = await readFile(join(distDir, 'assets', safeName))
        const ext = safeName.slice(safeName.lastIndexOf('.'))
        res.setHeader('Content-Type', mime[ext] ?? 'application/octet-stream')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        return res.end(content)
      } catch {
        res.statusCode = 404
        return res.end('Not Found')
      }
    }
    if (!isSpaRoute(pathname)) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      return res.end('Not Found')
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', csp)
    res.end(indexHtml)
  })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  return server
}

async function seedFixtureCase(pool, config, tenant, fingerprint, opts) {
  await pool.query(
    `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
     VALUES ($1,$2,$3,$4,clock_timestamp(),'Synthetic Brand','open',$5,$6)`,
    [tenant, opts.ndrId, opts.awb, opts.reason ?? 'CUSTOMER_NOT_REACHABLE', opts.lang ?? 'en',
      config.digest('customer', tenant, opts.ndrId)],
  )
  assert.equal(await openDemoConversation({ pool, config }, { tenant, credentialFingerprint: fingerprint }, opts.ndrId), 'created')
  const { rows: [row] } = await pool.query(
    'SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1 AND ndr_id=$2',
    [tenant, opts.ndrId],
  )
  return { tenant, scope: 'demo', id: row.id }
}

async function launchBrowser(chromeBin, userDataDir) {
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(Error('Timed out waiting for Chromium DevTools URL')), 15_000)
      chrome.stderr.on('data', chunk => {
        if (buf === null) return
        buf += String(chunk)
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(buf)
        if (match) {
          clearTimeout(timer)
          buf = null
          resolve(match[1])
        }
      })
      chrome.once('exit', code => {
        clearTimeout(timer)
        reject(Error(`Chromium exited early with code ${code}`))
      })
    })
    const cdp = await CdpClient.connect(wsUrl)
    return { chrome, cdp }
  } catch (error) {
    chrome.kill('SIGTERM')
    throw error
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dbUrl = validateDisposableDbUrl(process.env.TEST_DATABASE_URL)
  const chromeBin = await findChrome()
  const distDir = new URL('../dist', import.meta.url).pathname
  const schema = 'ndr_browser_' + randomUUID().replaceAll('-', '')
  const screenshotDir = args.screenshotDir ?? await mkdtemp(join(tmpdir(), 'ndr-customer-screenshots-'))
  const userDataDir = await mkdtemp(join(tmpdir(), 'ndr-chromium-profile-'))
  const poolOpts = {
    host: dbUrl.hostname === '[::1]' ? '::1' : '127.0.0.1',
    port: Number(dbUrl.port || 5432),
    database: dbUrl.pathname.slice(1),
    user: decodeURIComponent(dbUrl.username),
    password: decodeURIComponent(dbUrl.password),
    options: '-c search_path=' + schema,
    max: 6,
  }
  const pool = new Pool(poolOpts)
  const keys = {
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  }
  const config = persistenceConfig(keys)
  const store = { pool, config, businessClock: () => new Date('2026-12-25T21:22:00+05:30') }
  const auth = customerAuth(store)
  const tenant = 'demo-ops-local'
  const operatorPass = 'Synthetic-Browser-Op-20B!'
  const originalFetch = globalThis.fetch
  let server = null
  let chrome = null
  let cdp = null
  let createdSchema = false
  const issuedGrants = []
  const matrix = {}

  try {
    await pool.query('CREATE SCHEMA ' + schema)
    createdSchema = true
    await migrate(pool)
    const fingerprint = config.digest('tenant', 'synthetic-demo-tenant:' + tenant)
    await pool.query(`INSERT INTO tenants(tenant_id,scope,credential_fingerprint) VALUES ($1,'demo',$2)`, [tenant, fingerprint])
    await provisionOperator(pool, tenant, 'ops.alice', operatorPass)

    const caseA = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-a', awb: 'AWBBRW001', lang: 'en' })
    const caseB = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-b', awb: 'AWBBRW002', lang: 'en' })
    const caseLong = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-long', awb: 'AWBBRW004', lang: 'en' })
    const caseHi = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-hi', awb: 'AWBBRW005', lang: 'hi' })
    const caseTa = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-ta', awb: 'AWBBRW006', lang: 'ta' })

    // Populate Case Long with 130 messages, expired sentinel, unavailable row, XSS, unbroken token, emoji, multiline.
    await locked(store, caseLong, async (client, row) => {
      let seq = BigInt(row.sequence)
      for (let i = 1; i <= 122; i++) {
        const actor = i % 3 === 0 ? 'human' : i % 2 === 0 ? 'customer' : 'assistant'
        await append(client, config, { ...row, sequence: String(seq) }, actor, `Synthetic history message #${i}`)
        seq++
      }
      await append(client, config, { ...row, sequence: String(seq) }, 'assistant', 'EXPIRED-SENTINEL-20B')
      await client.query(`UPDATE messages SET purge_after=clock_timestamp()-interval '1 second' WHERE conversation_id=$1 AND sequence_no=$2`, [caseLong.id, String(seq)])
      seq++
      await append(client, config, { ...row, sequence: String(seq) }, 'human', 'CORRUPT-SENTINEL-20B')
      await client.query(`UPDATE messages SET content_ciphertext=decode('00','hex') WHERE conversation_id=$1 AND sequence_no=$2`, [caseLong.id, String(seq)])
      seq++
      await append(client, config, { ...row, sequence: String(seq) }, 'customer', '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>\nLine 2 📦 ' + 'X'.repeat(160))
      seq++
      await append(client, config, { ...row, sequence: String(seq) }, 'human', 'Literal check received — stay safe.')
      seq++
      await client.query('UPDATE conversations SET next_message_seq=$2 WHERE conversation_id=$1', [caseLong.id, String(seq)])
    })

    // Populate Hindi and Tamil cases with localized messages.
    await locked(store, caseHi, async (client, row) => {
      await append(client, config, row, 'customer', 'कल सुबह डिलीवरी ठीक रहेगी, कृपया देखें।')
      await append(client, config, { ...row, sequence: String(BigInt(row.sequence) + 1n) }, 'human', 'जी, मैं आपकी डिलीवरी जानकारी देख रहा हूँ।')
    })
    await locked(store, caseTa, async (client, row) => {
      await append(client, config, row, 'customer', 'நாளை காலை டெலிவரி வசதியாக இருக்கும்.')
      await append(client, config, { ...row, sequence: String(BigInt(row.sequence) + 1n) }, 'human', 'வணக்கம், உங்கள் டெலிவரி விவரங்களைச் சரிபார்க்கிறேன்.')
    })

    // Start app server on ephemeral loopback port.
    globalThis.fetch = async (input, init) => {
      const target = String(input)
      if (target.startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      throw Error(`External network blocked in browser verifier: ${target}`)
    }

    const tempProbe = createServer()
    await new Promise(resolve => tempProbe.listen(0, '127.0.0.1', resolve))
    const chosenPort = tempProbe.address().port
    await new Promise(resolve => tempProbe.close(resolve))
    const origin = `http://127.0.0.1:${chosenPort}`
    const apiApp = createApp(undefined, { enabled: false }, {
      store,
      origin,
      secure: false,
      automatedCustomerTurns: true,
    })
    server = await startStaticAndApiServer(apiApp, distDir, chosenPort, origin)

    // Launch headless Chromium.
    ;({ chrome, cdp } = await launchBrowser(chromeBin, userDataDir))

    // Create separate browser contexts: customerCtx (primary), opCtx (operator), extraCtx (closed/long/i18n).
    const { browserContextId: customerCtx } = await cdp.send('Target.createBrowserContext')
    const { browserContextId: opCtx } = await cdp.send('Target.createBrowserContext')
    const { browserContextId: extraCtx } = await cdp.send('Target.createBrowserContext')

    const custPage = await createPage(cdp, customerCtx)
    const opPage = await createPage(cdp, opCtx)
    const extraPage = await createPage(cdp, extraCtx)
    await custPage.setViewport(390, 844, true)
    await opPage.setViewport(1366, 768, false)
    await extraPage.setViewport(390, 844, true)

    // Verify public entry links to /chat and /chat/unknown is 404.
    const unknownChatStatus = (await originalFetch(`${origin}/chat/unknown`)).status
    assert.equal(unknownChatStatus, 404)
    await custPage.navigate(`${origin}/`)
    await waitFor(() => custPage.eval('document.body.innerText.includes("Customer delivery chat")'), 'public entry customer link')
    await clickButtonByText(custPage, 'Customer delivery chat')
    await waitFor(() => custPage.eval('location.pathname === "/chat" && !!document.querySelector("#customer-access-code")'), 'chat access screen')
    await custPage.screenshot(join(screenshotDir, '01-access-mobile-390x844.png'))
    matrix.entry_and_access_screen = 'pass'

    // 2. Invalid grant handling & immediate input clear.
    const invalidGrant = 'Z'.repeat(43)
    issuedGrants.push(invalidGrant)
    await setInputValue(custPage, '#customer-access-code', invalidGrant)
    await clickSelector(custPage, 'button[type="submit"]')
    const clearedImmediately = await custPage.eval('document.querySelector("#customer-access-code")?.value === ""')
    assert.equal(clearedImmediately, true, 'access code input must clear immediately on submit')
    await waitFor(() => custPage.eval('document.body.innerText.includes("invalid, expired, or has already been used")'), 'invalid grant error')
    await assertCleanStorageAndUrl(custPage, '/chat', issuedGrants)

    // 1. Valid grant exchange.
    const grantA = await auth.issueGrant(caseA)
    assert(grantA)
    issuedGrants.push(grantA)
    custPage.clearLogs()
    await setInputValue(custPage, '#customer-access-code', grantA)
    await clickSelector(custPage, 'button[type="submit"]')
    await waitFor(() => custPage.eval('document.body.innerText.includes("AWBBRW001") && !!document.querySelector("#customer-message-input")'), 'customer chat A loaded')
    await assertCleanStorageAndUrl(custPage, '/chat', issuedGrants)
    const firstBoundGet = custPage.networkEvents.find(e => e.url.includes('/api/customer/messages') && e.method === 'GET' && e.status === 200)
    assert(firstBoundGet, 'bound GET /api/customer/messages must follow exchange')
    const bindingHeaderVal = Object.entries(firstBoundGet.reqHeaders).find(([k]) => k.toLowerCase() === 'x-customer-conversation')?.[1]
    assert.equal(bindingHeaderVal?.toLowerCase(), caseA.id, 'history request after exchange must carry pinned conversation header')
    matrix['1_valid_grant_exchange'] = 'pass'

    // 2b. Reused grant rejection in extra context.
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('!!document.querySelector("#customer-access-code")'), 'extra access screen')
    await setInputValue(extraPage, '#customer-access-code', grantA)
    await clickSelector(extraPage, 'button[type="submit"]')
    await waitFor(() => extraPage.eval('document.body.innerText.includes("invalid, expired, or has already been used")'), 'reused grant error')
    matrix['2_invalid_and_reused_grant'] = 'pass'

    // 3. Refresh and history restoration.
    await custPage.navigate(`${origin}/chat`)
    await waitFor(() => custPage.eval('document.body.innerText.includes("AWBBRW001") && !!document.querySelector("#customer-message-input")'), 'refresh restores chat A')
    await assertCleanStorageAndUrl(custPage, '/chat', issuedGrants)
    matrix['3_refresh_and_restore'] = 'pass'

    await setInputValue(custPage, '#customer-message-input', 'Can you deliver my parcel tomorrow evening?')
    await clickSelector(custPage, '.customer-send-btn')
    await waitFor(() => custPage.eval('document.body.innerText.includes("Would you like another delivery attempt on Saturday, 26 December in the evening (IST)? Reply “confirm 2026-12-26 evening”.")'),
      'Saturday evening proposal at the reproduced IST time')
    assert.equal((await pool.query('SELECT 1 FROM actions WHERE conversation_id=$1', [caseA.id])).rowCount, 0)
    matrix.natural_delivery_question = 'pass'

    // 4. Customer-to-operator communication.
    await setInputValue(custPage, '#customer-message-input', 'Tomorrow morning works for me')
    await clickSelector(custPage, '.customer-send-btn')
    await waitFor(() => custPage.eval('document.body.innerText.includes("Tomorrow morning works for me")'), 'customer message rendered')
    // Ensure no duplicate message text nodes.
    const dupCount = await custPage.eval('[...document.querySelectorAll(".customer-msg-text")].filter(el => el.textContent.trim() === "Tomorrow morning works for me").length')
    assert.equal(dupCount, 1, 'sent message must appear once (canonical reconcile)')

    // Operator logs into separate browser context.
    await opPage.navigate(`${origin}/ops/login`)
    await waitFor(() => opPage.eval('!!document.querySelector("#ops-username")'), 'ops login form')
    await setInputValue(opPage, '#ops-username', 'ops.alice')
    await setInputValue(opPage, '#ops-password', operatorPass)
    await clickSelector(opPage, 'button[type="submit"]')
    await waitFor(() => opPage.eval('location.pathname === "/ops"'), 'ops console home')
    await opPage.navigate(`${origin}/ops/conversations/${caseA.id}`)
    await waitFor(() => opPage.eval('document.body.innerText.includes("Tomorrow morning works for me")'), 'operator sees customer message')
    matrix['4_customer_to_operator'] = 'pass'

    // 5. Human takeover & customer ownership update with zero new message.
    await clickButtonByText(opPage, 'Take over')
    await waitFor(() => opPage.eval('document.body.innerText.includes("You now own this conversation")'), 'operator takeover confirmation')
    await waitFor(() => custPage.eval('document.body.innerText.includes("A support executive is handling this conversation")'), 'customer sees human takeover', 8000)
    matrix['5_human_takeover'] = 'pass'

    // 6. Human operator response and attribution.
    await setInputValue(opPage, '#ops-reply-input', 'I am reviewing your preferred delivery slot now.')
    await clickButtonByText(opPage, 'Send reply')
    await waitFor(() => custPage.eval('document.body.innerText.includes("I am reviewing your preferred delivery slot now.")'), 'customer receives operator reply', 8000)
    const humanAttr = await custPage.eval(`(() => {
      const node = [...document.querySelectorAll('.customer-msg-human')].find(el => el.innerText.includes('I am reviewing your preferred delivery slot now.'))
      return !!node && node.innerText.includes('Support executive')
    })()`)
    assert.equal(humanAttr, true, 'operator reply must be attributed to Support executive')
    await custPage.screenshot(join(screenshotDir, '02-chat-human-mobile-390x844.png'))
    matrix['6_human_reply_attribution'] = 'pass'

    // 12. Network failure & safe uncertain send reconciliation (intercept one POST after forwarding to server!).
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: `${origin}/api/customer/messages`, requestStage: 'Response' }],
    }, custPage.sessionId)
    let interceptedOnce = false
    const offPaused = cdp.on(custPage.sessionId, 'Fetch.requestPaused', async params => {
      if (!interceptedOnce && params.request.method === 'POST') {
        interceptedOnce = true
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 503,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'unavailable' })).toString('base64'),
        }, custPage.sessionId)
        return
      }
      await cdp.send('Fetch.continueResponse', { requestId: params.requestId }, custPage.sessionId).catch(() =>
        cdp.send('Fetch.continueRequest', { requestId: params.requestId }, custPage.sessionId).catch(() => {}),
      )
    })
    await setInputValue(custPage, '#customer-message-input', 'Please confirm my afternoon request')
    await clickSelector(custPage, '.customer-send-btn')
    await waitFor(() => custPage.eval('document.body.innerText.includes("matching text appears below")'), 'uncertain send reconciled matched_text', 10_000)
    const draftPreserved = await custPage.eval('document.querySelector("#customer-message-input")?.value === "Please confirm my afternoon request"')
    assert.equal(draftPreserved, true, 'draft must stay preserved after ambiguous send failure')
    offPaused()
    await cdp.send('Fetch.disable', {}, custPage.sessionId)
    await clickButtonByText(custPage, 'Clear draft')

    // 12b. Simulate dropped request before server commit -> not_observed guidance.
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: `${origin}/api/customer/messages`, requestStage: 'Request' }],
    }, custPage.sessionId)
    let droppedOnce = false
    const offDrop = cdp.on(custPage.sessionId, 'Fetch.requestPaused', async params => {
      if (!droppedOnce && params.request.method === 'POST') {
        droppedOnce = true
        await cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'ConnectionReset' }, custPage.sessionId)
        return
      }
      await cdp.send('Fetch.continueRequest', { requestId: params.requestId }, custPage.sessionId).catch(() => {})
    })
    await setInputValue(custPage, '#customer-message-input', 'Dropped before server note')
    await clickSelector(custPage, '.customer-send-btn')
    await waitFor(() => custPage.eval('document.body.innerText.includes("no matching message appeared yet")'), 'uncertain send reconciled not_observed', 10_000)
    assert.equal(await custPage.eval('document.querySelector("#customer-message-input")?.value === "Dropped before server note"'), true)
    offDrop()
    await cdp.send('Fetch.disable', {}, custPage.sessionId)
    await clickButtonByText(custPage, 'Clear draft')
    matrix['12_network_failure_reconciliation'] = 'pass'

    // 7. STOP during human takeover.
    await clickButtonByText(custPage, 'Stop messages')
    await waitFor(() => custPage.eval('document.body.innerText.includes("Messages stopped")'), 'STOP acknowledgement screen')
    assert.equal(await custPage.eval('document.querySelector("#customer-message-input") === null'), true, 'composer removed after STOP')
    await waitFor(() => opPage.eval('document.body.innerText.includes("Suppressed after customer STOP")'), 'operator sees STOP suppression', 8000)
    await assertCleanStorageAndUrl(custPage, '/chat', issuedGrants)
    await custPage.screenshot(join(screenshotDir, '03-stopped-mobile-390x844.png'))
    matrix['7_stop_during_human_takeover'] = 'pass'

    const handoff = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-waiting', awb: 'AWBBRW010' })
    await locked(store, handoff, (client, row) => takeOver(client, row, null))
    const waitingGrant = await auth.issueGrant(handoff)
    assert(waitingGrant)
    issuedGrants.push(waitingGrant)
    await setInputValue(extraPage, '#customer-access-code', waitingGrant)
    await clickSelector(extraPage, 'button[type="submit"]')
    await waitFor(() => extraPage.eval('document.body.innerText.includes("Your request is waiting for a support executive.") && document.body.innerText.includes("Waiting for support")'),
      'customer sees unassigned handoff')
    assert.equal(await extraPage.eval('document.body.innerText.includes("is handling this conversation")'), false)
    assert.equal(await extraPage.eval('document.body.innerText.includes("ops.alice")'), false)
    const beforeClaim = await extraPage.eval('document.querySelectorAll(".customer-msg").length')
    await opPage.navigate(`${origin}/ops/conversations/${handoff.id}`)
    await waitFor(() => opPage.eval('document.body.innerText.includes("AWBBRW010")'), 'unassigned case in ops')
    await clickButtonByText(opPage, 'Take over')
    await waitFor(() => extraPage.eval('document.body.innerText.includes("A support executive is handling this conversation.") && document.body.innerText.includes("Support executive")'),
      'customer sees claim via polling', 12000)
    assert.equal(await extraPage.eval('document.body.innerText.includes("waiting for a support executive")'), false)
    assert.equal(await extraPage.eval('document.body.innerText.includes("ops.alice")'), false)
    assert.equal(await extraPage.eval('document.querySelectorAll(".customer-msg").length'), beforeClaim)
    await clickButtonByText(extraPage, 'Sign out')
    await waitFor(() => extraPage.eval('!!document.querySelector("#customer-access-code")'), 'waiting case signed out')
    matrix.unassigned_to_assigned_poll = 'pass'

    // 8. Session logout.
    const freshA2 = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-a2', awb: 'AWBBRW007', lang: 'en' })
    const grantLogout = await auth.issueGrant(freshA2)
    issuedGrants.push(grantLogout)
    await clickButtonByText(custPage, 'Open another conversation')
    await waitFor(() => custPage.eval('!!document.querySelector("#customer-access-code")'), 'back to access screen')
    await setInputValue(custPage, '#customer-access-code', grantLogout)
    await clickSelector(custPage, 'button[type="submit"]')
    await waitFor(() => custPage.eval('document.body.innerText.includes("AWBBRW007")'), 'fresh chat loaded for logout')
    await clickButtonByText(custPage, 'Sign out')
    await waitFor(() => custPage.eval('document.body.innerText.includes("You have signed out")'), 'signed out notice')
    await custPage.navigate(`${origin}/chat`)
    await waitFor(() => custPage.eval('!!document.querySelector("#customer-access-code") && !document.body.innerText.includes("AWBBRW007")'), 'reload after logout stays unauthenticated')
    matrix['8_session_logout'] = 'pass'

    // 9 & 10. Two tabs sharing a customer cookie with replacement + stale send, STOP and explicit logout!
    const grantA2 = await auth.issueGrant(freshA2)
    const grantB = await auth.issueGrant(caseB)
    issuedGrants.push(grantA2, grantB)
    const tab1 = custPage
    const tab2 = await createPage(cdp, customerCtx)
    await tab2.setViewport(390, 844, true)
    await setInputValue(tab1, '#customer-access-code', grantA2)
    await clickSelector(tab1, 'button[type="submit"]')
    await waitFor(() => tab1.eval('document.body.innerText.includes("AWBBRW007")'), 'tab1 bound to A2')

    // Tab 2 replaces shared browser cookie with Case B.
    await tab2.navigate(`${origin}/chat`)
    await waitFor(() => tab2.eval('document.body.innerText.includes("AWBBRW007")'), 'tab2 sees A2 initially')
    await clickButtonByText(tab2, 'Sign out')
    await waitFor(() => tab2.eval('!!document.querySelector("#customer-access-code")'), 'tab2 access screen')
    // Re-issue A2 so tab1 genuinely has live A2 before tab2 replaces cookie with B via exchange.
    const grantA3 = await auth.issueGrant(freshA2)
    const grantB2 = await auth.issueGrant(caseB)
    issuedGrants.push(grantA3, grantB2)
    await tab1.navigate(`${origin}/chat`)
    await waitFor(() => tab1.eval('!!document.querySelector("#customer-access-code")'), 'tab1 access screen')
    await setInputValue(tab1, '#customer-access-code', grantA3)
    await clickSelector(tab1, 'button[type="submit"]')
    await waitFor(() => tab1.eval('document.body.innerText.includes("AWBBRW007")'), 'tab1 pinned to A2')
    // Directly exchange grantB2 inside tab2's origin context (simulating opening a new chat link in tab2).
    const exchangeStatus = await tab2.eval(`(async () => {
      const r = await fetch('/api/customer/auth/exchange', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant: ${JSON.stringify(grantB2)} }),
      })
      return r.status
    })()`)
    assert.equal(exchangeStatus, 200)
    await tab2.navigate(`${origin}/chat`)
    await waitFor(() => tab2.eval('document.body.innerText.includes("AWBBRW002")'), 'tab2 active on B')

    // Stale tab1 attempts SEND -> must wipe on 409 without calling logout, B stays alive.
    tab1.clearLogs()
    await setInputValue(tab1, '#customer-message-input', 'Stale draft must not leak')
    await clickSelector(tab1, '.customer-send-btn')
    await waitFor(() => tab1.eval('document.body.innerText.includes("Another delivery conversation became active")'), 'stale send 409 wipe')
    assert.equal(tab1.networkEvents.some(e => e.url.includes('/api/customer/auth/logout')), false, 'must never auto-call logout on 409')
    assert.equal(await tab2.eval('(async () => (await fetch("/api/customer/messages", { credentials: "same-origin" })).status)()'), 200, 'B stays alive after stale send')

    // Stale tab1 attempts STOP (re-seed two fresh tabs on freshA2 -> replaced by B).
    const grantA4 = await auth.issueGrant(freshA2)
    const grantB3 = await auth.issueGrant(caseB)
    issuedGrants.push(grantA4, grantB3)
    await setInputValue(tab1, '#customer-access-code', grantA4)
    await clickSelector(tab1, 'button[type="submit"]')
    await waitFor(() => tab1.eval('document.body.innerText.includes("AWBBRW007")'), 'tab1 re-pinned to A2 for stale STOP')
    await tab2.eval(`fetch('/api/customer/auth/exchange', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: ${JSON.stringify(grantB3)} }) })`)
    tab1.clearLogs()
    await clickButtonByText(tab1, 'Stop messages')
    await waitFor(() => tab1.eval('document.body.innerText.includes("Another delivery conversation became active")'), 'stale STOP 409 wipe')
    assert.equal(tab1.networkEvents.some(e => e.url.includes('/api/customer/auth/logout')), false)
    assert.equal(await tab2.eval('(async () => (await fetch("/api/customer/messages", { credentials: "same-origin" })).status)()'), 200, 'B stays alive after stale STOP')

    // Stale tab1 attempts explicit LOGOUT -> hardened logout returns 409, does NOT revoke or clear B!
    const grantA5 = await auth.issueGrant(freshA2)
    const grantB4 = await auth.issueGrant(caseB)
    issuedGrants.push(grantA5, grantB4)
    await setInputValue(tab1, '#customer-access-code', grantA5)
    await clickSelector(tab1, 'button[type="submit"]')
    await waitFor(() => tab1.eval('document.body.innerText.includes("AWBBRW007")'), 'tab1 re-pinned to A2 for stale logout')
    await tab2.eval(`fetch('/api/customer/auth/exchange', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: ${JSON.stringify(grantB4)} }) })`)
    tab1.clearLogs()
    await clickButtonByText(tab1, 'Sign out')
    await waitFor(() => tab1.eval('document.body.innerText.includes("without signing that conversation out")'), 'stale logout 409 notice')
    const staleLogoutEvent = tab1.networkEvents.find(e => e.url.includes('/api/customer/auth/logout'))
    assert.equal(staleLogoutEvent?.status, 409, 'stale bound logout must return HTTP 409')
    assert.equal(await tab2.eval('(async () => (await fetch("/api/customer/messages", { credentials: "same-origin" })).status)()'), 200, 'B stays alive after stale explicit logout')
    await cdp.send('Target.closeTarget', { targetId: tab2.targetId })
    matrix['9_two_tabs_cookie_replacement'] = 'pass'
    matrix['10_stale_send_stop_logout'] = 'pass'

    // 11. Closed receipt display (issue session directly before closing? Wait: close removes grant eligibility, so issue grant on open case, exchange, then close!).
    const caseCloseLive = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-close-live', awb: 'AWBBRW008', lang: 'en' })
    const grantClose = await auth.issueGrant(caseCloseLive)
    issuedGrants.push(grantClose)
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('!!document.querySelector("#customer-access-code")'), 'extra access for closed')
    await setInputValue(extraPage, '#customer-access-code', grantClose)
    await clickSelector(extraPage, 'button[type="submit"]')
    await waitFor(() => extraPage.eval('document.body.innerText.includes("AWBBRW008")'), 'extra chat open')
    await locked(store, caseCloseLive, async (client, row) => {
      await append(client, config, row, 'assistant', 'Verified receipt: re-attempt scheduled (SYNTH-REC-08).')
      await close(client, config, { ...row, sequence: String(BigInt(row.sequence) + 1n) }, 'resolved')
    })
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('document.body.innerText.includes("Closed · Read-only") && document.body.innerText.includes("SYNTH-REC-08")'), 'closed receipt displayed')
    assert.equal(await extraPage.eval('document.querySelector("#customer-message-input") === null'), true)
    assert.equal(await extraPage.eval('document.body.innerText.includes("Stop messages")'), true)
    await extraPage.screenshot(join(screenshotDir, '04-closed-receipt-mobile-390x844.png'))
    matrix['11_closed_receipt_display'] = 'pass'

    // 13, 15, 16, 17, 18. Long transcript + pagination + retention placeholders + XSS + 7 viewports + overflow!
    const grantLong = await auth.issueGrant(caseLong)
    issuedGrants.push(grantLong)
    await extraPage.eval(`fetch('/api/customer/auth/exchange', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: ${JSON.stringify(grantLong)} }) })`)
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('document.body.innerText.includes("AWBBRW004") && document.body.innerText.includes("Load older messages")'), 'long transcript loaded')
    const leakedSentinels = await extraPage.eval('document.body.innerText.includes("EXPIRED-SENTINEL-20B") || document.body.innerText.includes("CORRUPT-SENTINEL-20B")')
    assert.equal(leakedSentinels, false, 'expired/unavailable sentinels must never render')
    const placeholderCheck = await extraPage.eval('document.body.innerText.includes("retention policy") && document.body.innerText.includes("Message content is unavailable")')
    assert.equal(placeholderCheck, true, 'neutral retention placeholders must render')
    const xssCheck = await extraPage.eval('({ xss: window.__xss ?? null, imgs: document.querySelectorAll(".customer-bubble img").length, scripts: document.querySelectorAll(".customer-bubble script").length, literal: document.body.innerText.includes("<img src=x onerror=") })')
    assert.deepEqual(xssCheck, { xss: null, imgs: 0, scripts: 0, literal: true })
    matrix['16_xss_safe_literal_rendering'] = 'pass'

    // Scroll pagination check with concurrent bottom appends while before_seq is held in flight (<= 2 px drift!).
    const beforeCount = await extraPage.eval('document.querySelectorAll(".customer-message-item").length')
    assert.equal(beforeCount, 50)
    await extraPage.eval('document.querySelector(".customer-timeline").scrollTop = 60')
    const anchorInfo = await extraPage.eval(`(() => {
      const box = document.querySelector(".customer-timeline")
      const top = box.getBoundingClientRect().top
      const items = [...box.querySelectorAll("li[data-seq]")]
      const el = items.find(i => i.getBoundingClientRect().bottom > top)
      return el ? { seq: el.dataset.seq, offsetTop: el.getBoundingClientRect().top - top } : null
    })()`)
    assert(anchorInfo?.seq, 'must capture visible anchor element before pagination')

    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: `${origin}/api/customer/messages*`, requestStage: 'Request' }],
    }, extraPage.sessionId)
    let heldOlderRequestId = null
    const offHold = cdp.on(extraPage.sessionId, 'Fetch.requestPaused', async params => {
      if (params.request.url.includes('before_seq=') && heldOlderRequestId === null) {
        heldOlderRequestId = params.requestId
        return
      }
      await cdp.send('Fetch.continueRequest', { requestId: params.requestId }, extraPage.sessionId).catch(() => {})
    })
    await clickButtonByText(extraPage, 'Load older messages')
    await waitFor(() => heldOlderRequestId !== null, 'before_seq held in flight')
    // Append 3 messages at the bottom while before_seq is held in flight!
    await locked(store, caseLong, async (client, row) => {
      let seq = BigInt(row.sequence)
      for (let i = 1; i <= 3; i++) {
        await append(client, config, { ...row, sequence: String(seq) }, 'human', `Concurrent bottom append #${i}`)
        seq++
      }
    })
    await waitFor(() => extraPage.eval('document.body.innerText.includes("Concurrent bottom append #3") && document.body.innerText.includes("New message below")'), 'concurrent bottom appends merged while before_seq held', 8000)
    // Release held before_seq response and measure exact drift on the anchored element.
    await cdp.send('Fetch.continueRequest', { requestId: heldOlderRequestId }, extraPage.sessionId)
    await waitFor(() => extraPage.eval('document.querySelectorAll(".customer-message-item").length >= 103'), 'older + concurrent pages merged')
    const afterOffsetTop = await extraPage.eval(`(() => {
      const box = document.querySelector(".customer-timeline")
      const el = box.querySelector('li[data-seq="${anchorInfo.seq}"]')
      return el ? el.getBoundingClientRect().top - box.getBoundingClientRect().top : null
    })()`)
    offHold()
    await cdp.send('Fetch.disable', {}, extraPage.sessionId)
    assert(afterOffsetTop !== null, 'anchored element must remain rendered')
    const anchorDriftPx = Math.abs(afterOffsetTop - anchorInfo.offsetTop)
    assert(anchorDriftPx <= 2, `older-history anchor drifted ${anchorDriftPx.toFixed(2)}px (> 2px)`)
    matrix['13_long_transcript_pagination'] = { status: 'pass', anchor_seq: anchorInfo.seq, drift_px: Number(anchorDriftPx.toFixed(2)) }

    // P2/P3 regressions on a dedicated open conversation (409 human_ownership_required, 429 visible & hidden recovery,
    // STOP 503 recovery & STOP 503 -> 401, oversized paste, enterKeyHint, disabled send styling, closed manual refresh).
    const caseReg = await seedFixtureCase(pool, config, tenant, fingerprint, { ndrId: 'b-ndr-reg', awb: 'AWBBRW009', lang: 'en' })
    const grantReg = await auth.issueGrant(caseReg)
    issuedGrants.push(grantReg)
    const { browserContextId: regCtx } = await cdp.send('Target.createBrowserContext')
    const regPage = await createPage(cdp, regCtx)
    await regPage.setViewport(390, 844, true)
    await regPage.navigate(`${origin}/chat`)
    await waitFor(() => regPage.eval('!!document.querySelector("#customer-access-code")'), 'reg access screen')
    await setInputValue(regPage, '#customer-access-code', grantReg)
    await clickSelector(regPage, 'button[type="submit"]')
    await waitFor(() => regPage.eval('document.body.innerText.includes("AWBBRW009") && !!document.querySelector("#customer-message-input")'), 'reg chat loaded')

    // (h) Composer ergonomics: enterKeyHint="send", neutral disabled Send styling, no silent truncation on >2000-char paste.
    const ergonomics = await regPage.eval(`(() => {
      const ta = document.querySelector("#customer-message-input")
      const btn = document.querySelector(".customer-send-btn")
      return {
        enterKeyHint: ta.getAttribute("enterkeyhint"),
        hasMaxLength: ta.hasAttribute("maxlength"),
        disabledBg: getComputedStyle(btn).backgroundColor,
        viewportMeta: document.querySelector('meta[name="viewport"]')?.content || "",
      }
    })()`)
    assert.equal(ergonomics.enterKeyHint, 'send')
    assert.equal(ergonomics.hasMaxLength, false)
    assert.equal(ergonomics.disabledBg, 'rgb(228, 231, 236)')
    assert(ergonomics.viewportMeta.includes('viewport-fit=cover'))
    await setInputValue(regPage, '#customer-message-input', 'a'.repeat(2500))
    assert.equal(await regPage.eval('document.querySelector("#customer-message-input").value.length'), 2500, 'oversized paste must not silently truncate')
    await waitFor(() => regPage.eval('document.body.innerText.includes("2,000 characters") && document.querySelector(".customer-send-btn").disabled === true'), '2000-char error shown')
    matrix['p3_composer_ergonomics_and_styling'] = 'pass'

    // (d) 409 human_ownership_required shows non-inverted unavailable wording and keeps draft.
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: `${origin}/api/customer/*`, requestStage: 'Request' }],
    }, regPage.sessionId)
    let regMode = 'human_409'
    let hiddenReconcileCalls = 0
    let stop503Followup401 = false
    let closedRefreshFailedOnce = false
    const offReg = cdp.on(regPage.sessionId, 'Fetch.requestPaused', async params => {
      const url = params.request.url
      const method = params.request.method
      if (regMode === 'human_409' && method === 'POST' && url.endsWith('/api/customer/messages')) {
        regMode = 'pass'
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 409,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'human_ownership_required' })).toString('base64'),
        }, regPage.sessionId)
        return
      }
      if ((regMode === 'send_429' || regMode === 'send_429_hidden') && method === 'POST' && url.endsWith('/api/customer/messages')) {
        regMode = regMode === 'send_429_hidden' ? 'count_hidden_get' : 'pass'
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 429,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Retry-After', value: '1' },
          ],
          body: Buffer.from(JSON.stringify({ error: 'rate_limit' })).toString('base64'),
        }, regPage.sessionId)
        return
      }
      if (regMode === 'count_hidden_get' && method === 'GET' && url.includes('/api/customer/messages')) {
        hiddenReconcileCalls++
      }
      if (regMode === 'stop_503' && method === 'POST' && url.endsWith('/api/customer/stop')) {
        regMode = 'pass'
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 503,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'unavailable' })).toString('base64'),
        }, regPage.sessionId)
        return
      }
      if (regMode === 'close_refresh_503' && method === 'GET' && url.includes('/api/customer/messages') && !url.includes('after_seq=')) {
        if (!closedRefreshFailedOnce) {
          closedRefreshFailedOnce = true
          regMode = 'pass'
          await cdp.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 503,
            responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
            body: Buffer.from(JSON.stringify({ error: 'unavailable' })).toString('base64'),
          }, regPage.sessionId)
          return
        }
      }
      if (regMode === 'stop_503_then_401' && method === 'POST' && url.endsWith('/api/customer/stop')) {
        stop503Followup401 = true
        regMode = 'stop_followup_401'
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 503,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'unavailable' })).toString('base64'),
        }, regPage.sessionId)
        return
      }
      if (regMode === 'stop_followup_401' && stop503Followup401 && method === 'GET' && url.includes('/api/customer/messages')) {
        regMode = 'pass'
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 401,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'unauthorized' })).toString('base64'),
        }, regPage.sessionId)
        return
      }
      await cdp.send('Fetch.continueRequest', { requestId: params.requestId }, regPage.sessionId).catch(() => {})
    })

    await setInputValue(regPage, '#customer-message-input', 'Draft kept after 409')
    await clickSelector(regPage, '.customer-send-btn')
    await waitFor(() => regPage.eval('document.body.innerText.includes("Automated replies are currently unavailable")'), '409 unavailable wording')
    assert.equal(await regPage.eval('document.body.innerText.toLowerCase().includes("support executive now owns")'), false)
    assert.equal(await regPage.eval('document.querySelector("#customer-message-input").value'), 'Draft kept after 409')
    matrix['p2_1_human_ownership_required_wording'] = 'pass'

    // (a) 429 Retry-After: 1 reconciles and resumes periodic polling within 5 s (without reload/visibility toggle!).
    regMode = 'send_429'
    await setInputValue(regPage, '#customer-message-input', 'Draft after 429')
    await clickSelector(regPage, '.customer-send-btn')
    await waitFor(() => regPage.eval('document.body.innerText.includes("no matching message appeared yet")'), '429 reconciled after Retry-After', 6000)
    await locked(store, caseReg, async (client, row) => {
      await append(client, config, row, 'human', 'Arrived after 429 recovery')
    })
    await waitFor(() => regPage.eval('document.body.innerText.includes("Arrived after 429 recovery")'), 'periodic polling resumed after 429', 6000)
    matrix['p2_2_429_recovery_resumes_polling'] = 'pass'

    // (a-hidden) Hidden-tab deferred 429 recovery variant!
    await regPage.eval(`(() => {
      window.__fakeHidden = false
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__fakeHidden })
    })()`)
    regMode = 'send_429_hidden'
    hiddenReconcileCalls = 0
    await setInputValue(regPage, '#customer-message-input', 'Hidden tab 429 draft')
    await clickSelector(regPage, '.customer-send-btn')
    await waitFor(() => regPage.eval('document.body.innerText.includes("wait about 1 seconds")'), 'hidden 429 banner')
    await regPage.eval('window.__fakeHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
    await delay(1400)
    assert.equal(hiddenReconcileCalls, 0, 'deferred reconciliation must wait while tab is hidden')
    regMode = 'pass'
    await regPage.eval('window.__fakeHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
    await waitFor(() => regPage.eval('document.body.innerText.includes("no matching message appeared yet")'), 'deferred reconciliation ran on visibility return', 5000)
    await locked(store, caseReg, async (client, row) => {
      await append(client, config, row, 'human', 'Arrived after hidden 429 resume')
    })
    await waitFor(() => regPage.eval('document.body.innerText.includes("Arrived after hidden 429 resume")'), 'polling resumed after hidden 429 return', 6000)
    await regPage.eval('delete document.hidden; delete window.__fakeHidden')
    matrix['p2_2_hidden_tab_429_deferred_recovery'] = 'pass'

    // (b) Failed STOP 503 leaves session open and resumes periodic polling within 5 s!
    regMode = 'stop_503'
    await clickButtonByText(regPage, 'Stop messages')
    await waitFor(() => regPage.eval('document.body.innerText.includes("Could not confirm whether messages were stopped") && document.body.innerText.includes("Retry stop")'), 'STOP 503 unconfirmed banner')
    assert.equal(await regPage.eval('document.body.innerText.includes("Messages stopped")'), false)
    await locked(store, caseReg, async (client, row) => {
      await append(client, config, row, 'human', 'Arrived after failed STOP 503')
    })
    await waitFor(() => regPage.eval('document.body.innerText.includes("Arrived after failed STOP 503")'), 'periodic polling resumed after failed STOP 503', 6000)
    matrix['p2_3_stop_503_resumes_polling'] = 'pass'

    // (e) Closed-conversation manual Refresh uses recent_refresh (no after_seq) when final receipt fetch fails.
    regMode = 'close_refresh_503'
    await locked(store, caseReg, async (client, row) => {
      await append(client, config, row, 'assistant', 'SYNTH-FINAL-REC-99')
      await close(client, config, { ...row, sequence: String(BigInt(row.sequence) + 1n) }, 'resolved')
    })
    await waitFor(() => regPage.eval('document.body.innerText.includes("Closed · Read-only") && document.body.innerText.includes("Refresh")'), 'closed refresh error banner', 6000)
    regPage.clearLogs()
    await clickButtonByText(regPage, 'Refresh')
    const manualRefreshReq = await waitFor(
      () => regPage.networkEvents.find(e => e.url.includes('/api/customer/messages') && e.method === 'GET' && e.status === 200),
      'closed manual refresh GET 200',
      5000,
    )
    assert(!manualRefreshReq.url.includes('after_seq='), `closed manual Refresh must use recent_refresh, got ${manualRefreshReq.url}`)
    await waitFor(() => regPage.eval('document.body.innerText.includes("SYNTH-FINAL-REC-99") && !document.body.innerText.includes("Could not refresh messages right now.")'), 'closed manual refresh cleared error and showed receipt', 5000)
    matrix['p3_closed_manual_recent_refresh'] = { status: 'pass', url: manualRefreshReq.url }

    // (b-401) Uncertain STOP 503 followed by 401 shows stop_or_expired notice (never confirms STOP).
    regMode = 'stop_503_then_401'
    await clickButtonByText(regPage, 'Retry stop')
    await waitFor(() => regPage.eval('document.body.innerText.includes("expired or messages may already have been stopped")'), 'uncertain STOP 401 conservative wording', 6000)
    assert.equal(await regPage.eval('document.body.innerText.includes("Messages stopped")'), false)
    offReg()
    await cdp.send('Fetch.disable', {}, regPage.sessionId)
    await cdp.send('Target.closeTarget', { targetId: regPage.targetId })
    matrix['p3_stop_503_followup_401'] = 'pass'

    // Viewport matrix across all 7 required sizes + overflow checks + screenshots!
    const viewportResults = []
    for (const [w, h] of viewports) {
      await extraPage.setViewport(w, h, w < 768)
      await delay(100)
      const m = await assertNoHorizontalOverflow(extraPage, `${w}x${h}`)
      viewportResults.push({ viewport: `${w}x${h}`, ...m, overflow: false })
      if (w === 320 || w === 768 || w === 1366 || w === 1920) {
        await extraPage.screenshot(join(screenshotDir, `05-chat-${w}x${h}.png`))
      }
    }
    matrix['15_responsive_viewports'] = viewportResults
    matrix['17_no_horizontal_overflow'] = 'pass'
    await assertCleanStorageAndUrl(extraPage, '/chat', issuedGrants)
    matrix['18_no_storage_or_grant_urls'] = 'pass'

    // 14. Hindi and Tamil rendering (including 4 KiB Tamil byte-limit warning + (g) logout resets fallback language to English!).
    await extraPage.setViewport(390, 844, true)
    const grantHi = await auth.issueGrant(caseHi)
    issuedGrants.push(grantHi)
    await extraPage.eval(`fetch('/api/customer/auth/exchange', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: ${JSON.stringify(grantHi)} }) })`)
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('document.documentElement.querySelector("[lang=hi]") && document.body.innerText.includes("संदेश रोकें")'), 'Hindi UI rendered')
    await extraPage.screenshot(join(screenshotDir, '06-chat-hindi-390x844.png'))

    const grantTa = await auth.issueGrant(caseTa)
    issuedGrants.push(grantTa)
    await extraPage.eval(`fetch('/api/customer/auth/exchange', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: ${JSON.stringify(grantTa)} }) })`)
    await extraPage.navigate(`${origin}/chat`)
    await waitFor(() => extraPage.eval('document.documentElement.querySelector("[lang=ta]") && document.body.innerText.includes("செய்திகளை நிறுத்து")'), 'Tamil UI rendered')
    await setInputValue(extraPage, '#customer-message-input', 'த'.repeat(1500))
    await waitFor(() => extraPage.eval('document.body.innerText.includes("4 KB") && document.querySelector(".customer-send-btn")?.disabled === true'), 'Tamil 4 KiB byte guard')
    await extraPage.screenshot(join(screenshotDir, '07-chat-tamil-390x844.png'))
    // Logout from Tamil conversation -> fallback language must reset to English on access screen.
    await clickButtonByText(extraPage, 'வெளியேறு')
    await waitFor(() => extraPage.eval('document.documentElement.querySelector("[lang=en]") && document.body.innerText.includes("Open conversation")'), 'logout resets fallback language to English')
    matrix['p3_logout_resets_fallback_language'] = 'pass'
    matrix['14_hindi_and_tamil_rendering'] = 'pass'

    // Verify no unexpected runtime exceptions across all three contexts.
    assert.deepEqual(custPage.runtimeErrors, [], `custPage runtime errors: ${custPage.runtimeErrors.join('; ')}`)
    assert.deepEqual(opPage.runtimeErrors, [], `opPage runtime errors: ${opPage.runtimeErrors.join('; ')}`)
    assert.deepEqual(extraPage.runtimeErrors, [], `extraPage runtime errors: ${extraPage.runtimeErrors.join('; ')}`)

    console.log(JSON.stringify({
      ok: true,
      screenshot_dir: screenshotDir,
      matrix,
      note: 'Synthetic browser verification only. No live providers or pilot data used.',
    }, null, 2))
  } finally {
    globalThis.fetch = originalFetch
    cdp?.close()
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await delay(200)
    }
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
    if (!args.keepScreenshots && !args.screenshotDir) {
      // Directory path is printed in JSON output for review/cleanup outside the repository.
    }
    try {
      if (createdSchema) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  }
}

export { assertCleanStorageAndUrl, assertNoHorizontalOverflow, clickButtonByText, clickSelector, createPage,
  findChrome, launchBrowser, setInputValue, startStaticAndApiServer, waitFor }

if (import.meta.main) main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
