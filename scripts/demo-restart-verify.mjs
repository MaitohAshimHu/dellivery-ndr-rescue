// Automated headless Chromium acceptance test for Phase 04 Commit 21B:
// exercises a real loopback server/index.ts process (with automatic demo opening,
// reminder persistence, SIGTERM restart, silence handoff, early reply, STOP,
// and early human takeover) against a disposable PostgreSQL 17 database.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { localSyntheticTenant } from '../server/persistence/demo-binding.ts'

const exec = promisify(execFile)
const chromeCandidates = [
  process.env.CHROMIUM_BIN,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
].filter(Boolean)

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

function validateBaseDbUrl(raw) {
  if (!raw) throw Error('Set TEST_DATABASE_URL to a disposable loopback PostgreSQL 17 database (rescue_test or rescue_demo*)')
  const url = new URL(raw)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid DB protocol')
  if (!['127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Refusing non-numeric-loopback DB host')
  if (url.search || url.hash) throw Error('Refusing DB URL with query or fragment')
  if (!/^\/rescue_(?:test|demo)(?:_[a-z0-9_]+)?$/.test(url.pathname)) {
    throw Error('Database name must match rescue_test or rescue_demo*')
  }
  return url
}

async function freePort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

async function waitFor(fn, label, timeoutMs = 15_000, stepMs = 150) {
  const deadline = performance.now() + timeoutMs
  let lastError
  while (performance.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(stepMs)
  }
  throw Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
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

  send(method, params = {}, sessionId) {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  on(method, sessionId, fn) {
    const key = `${sessionId ?? ''}:${method}`
    const list = this.#listeners.get(key) ?? []
    list.push(fn)
    this.#listeners.set(key, list)
  }

  close() {
    this.#ws.close()
  }
}

async function createPage(cdp, browserContextId) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const runtimeErrors = []
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Runtime.enable', {}, sessionId)
  cdp.on('Runtime.exceptionThrown', sessionId, params => {
    runtimeErrors.push(params.exceptionDetails?.text ?? 'exception')
  })
  const evalJs = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (result.exceptionDetails) throw Error(`JS eval error: ${result.exceptionDetails.text}`)
    return result.result?.value
  }
  const navigate = async url => {
    await cdp.send('Page.navigate', { url }, sessionId)
    await waitFor(() => evalJs('document.readyState === "complete"'), `load ${url}`)
  }
  const setInput = async (selector, value) => {
    await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw Error('Missing input ' + ${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
  }
  const clickButton = async text => {
    const clicked = await evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim().includes(${JSON.stringify(text)}) && !b.disabled);
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    if (!clicked) throw Error(`Button not found or disabled: ${text}`)
  }
  const clickSelector = async selector => {
    const clicked = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`)
    if (!clicked) throw Error(`Element not found or disabled: ${selector}`)
  }
  const assertCleanStorage = async () => {
    const counts = await evalJs(`({
      ls: localStorage.length,
      ss: sessionStorage.length,
      search: location.search,
      hash: location.hash,
    })`)
    assert.deepEqual(counts, { ls: 0, ss: 0, search: '', hash: '' })
  }
  return { sessionId, targetId, runtimeErrors, evalJs, navigate, setInput, clickButton, clickSelector, assertCleanStorage }
}

async function startAppProcess(env, origin) {
  const logs = []
  const child = spawn(process.execPath, ['server/index.ts'], {
    env: { ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', chunk => logs.push(String(chunk)))
  child.stderr.on('data', chunk => logs.push(String(chunk)))
  await waitFor(async () => {
    if (child.exitCode !== null) throw Error(`Server exited early with code ${child.exitCode}: ${logs.join('')}`)
    const res = await fetch(origin + '/api/health').catch(() => null)
    return res?.ok
  }, 'server health', 15_000, 100)
  return {
    child,
    logs,
    async stop() {
      if (child.exitCode !== null) return
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      await Promise.race([exited, delay(6000).then(() => { if (child.exitCode === null) child.kill('SIGKILL') })])
      await exited
    },
  }
}

async function issueGrantFile(env, caseName) {
  const { stdout } = await exec(process.execPath, ['scripts/customer-demo-grant.ts', '--allow-local-demo', `--case=${caseName}`], { env })
  const file = stdout.trim()
  const grant = (await readFile(file, 'utf8')).trim()
  await rm(dirname(file), { recursive: true, force: true })
  return grant
}

async function main() {
  const baseUrl = validateBaseDbUrl(process.env.TEST_DATABASE_URL)
  const chromeBin = await findChrome()
  const dbName = 'rescue_demo_restart_' + randomUUID().replaceAll('-', '').slice(0, 12)
  const adminPool = new Pool({ connectionString: baseUrl.toString(), max: 1 })
  const targetUrl = new URL(baseUrl.toString())
  targetUrl.pathname = '/' + dbName
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const operatorName = 'ops.restart'
  const operatorPass = 'Synthetic-Restart-Op-21B!'
  const userDataDir = await mkdtemp(join(tmpdir(), 'ndr-21b-chrome-'))
  const childEnv = {
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_URL: targetUrl.toString(),
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BROWSER_AUTH_ORIGIN: origin,
    BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'true',
    DEMO_SEED_ALLOW_SYNTHETIC: 'true',
    DEMO_CHAT_ENABLED: 'true',
    DEMO_AUTOMATION_ENABLED: 'true',
    DEMO_AUTOMATION_SYNTHETIC: 'true',
    DEMO_AUTOMATION_INTERVAL_MS: '1000',
    REMINDER_DELAY_MS: '4500',
    HANDOFF_DELAY_MS: '3000',
    DEMO_TMS_ENABLED: 'false',
    EVAL_ENABLED: 'false',
    TMS_POLL_ENABLED: 'false',
  }

  let dbCreated = false
  let appProc = null
  let pool = null
  let chrome = null
  let cdp = null
  const results = {}

  try {
    await adminPool.query(`CREATE DATABASE ${dbName}`)
    dbCreated = true
    pool = new Pool({ connectionString: targetUrl.toString(), max: 3 })

    // Run migrations and seed only the first unopened NDR (no conversation!).
    await exec(process.execPath, ['scripts/db-init.ts'], { env: childEnv })
    await exec(process.execPath, ['scripts/demo-unopened-seed.ts', '--allow-local-demo', '--case=auto-001'], { env: childEnv })
    assert.equal((await pool.query('SELECT 1 FROM conversations')).rowCount, 0)
    await provisionOperator(pool, localSyntheticTenant, operatorName, operatorPass)

    // Launch real server/index.ts process (no manual openDemoConversation / claimJob / completeJob).
    appProc = await startAppProcess(childEnv, origin)
    assert(appProc.logs.join('').includes('"accelerated_timing":true'), 'Expected accelerated timing startup log')

    // Wait for automatic opening of auto-001.
    const convRow = await waitFor(async () => {
      const { rows } = await pool.query(`SELECT conversation_id AS id FROM conversations WHERE ndr_id='demo-ndr-auto-001'`)
      return rows[0] ?? null
    }, 'automatic opening of auto-001', 10_000)
    results.auto_open = 'pass'

    // Launch headless Chromium with independent customer and operator contexts.
    chrome = spawn(chromeBin, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = ''
      const timer = setTimeout(() => reject(Error(`Chromium CDP timeout: ${stderr}`)), 10_000)
      chrome.stderr.on('data', chunk => {
        stderr += String(chunk)
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) {
          clearTimeout(timer)
          resolve(match[1])
        }
      })
      chrome.once('exit', code => { clearTimeout(timer); reject(Error(`Chromium exited early (${code}): ${stderr}`)) })
    })
    cdp = await CdpClient.connect(wsUrl)
    const { browserContextId: custCtx } = await cdp.send('Target.createBrowserContext')
    const { browserContextId: opCtx } = await cdp.send('Target.createBrowserContext')
    const custPage = await createPage(cdp, custCtx)
    const opPage = await createPage(cdp, opCtx)

    // Exchange grant for auto-001 through real /chat access form.
    const grant1 = await issueGrantFile(childEnv, 'auto-001')
    await custPage.navigate(`${origin}/chat`)
    await waitFor(() => custPage.evalJs('!!document.querySelector("#customer-access-code")'), 'access form')
    await custPage.setInput('#customer-access-code', grant1)
    await custPage.clickButton('Open conversation')
    await waitFor(() => custPage.evalJs('document.body.innerText.includes("couldn\'t complete your delivery")'), 'opening visible in customer chat')

    // Sign in operator in separate browser context and verify opening in /ops.
    await opPage.navigate(`${origin}/ops/login`)
    await waitFor(() => opPage.evalJs('!!document.querySelector("#ops-username")'), 'ops login form')
    await opPage.setInput('#ops-username', operatorName)
    await opPage.setInput('#ops-password', operatorPass)
    await opPage.clickButton('Sign in')
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("AWBAUTO001")'), 'auto-001 listed in ops')
    await opPage.navigate(`${origin}/ops/conversations/${convRow.id}`)
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("couldn\'t complete your delivery")'), 'opening visible in ops')

    // Wait for automatic localized reminder via real browser polling (no manual job calls).
    await waitFor(() => custPage.evalJs('document.body.innerText.includes("Just a reminder about your delivery")'), 'reminder visible via customer polling', 15_000)
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("Just a reminder about your delivery")'), 'reminder visible in ops', 10_000)
    results.auto_reminder_polled = 'pass'

    // Stop and restart the real server process against the same disposable database.
    const firstLogs = appProc.logs.join('')
    await appProc.stop()
    appProc = await startAppProcess(childEnv, origin)

    // Verify no duplicate opening or reminder after restart.
    const countsAfterRestart = await pool.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE actor='assistant')::int AS assistants
       FROM messages WHERE conversation_id=$1`,
      [convRow.id],
    )
    assert.deepEqual(countsAfterRestart.rows[0], { total: 2, assistants: 2 })
    results.restart_no_duplicates = 'pass'

    // Wait for automatic silence handoff after restart and verify customer waiting state.
    await waitFor(async () => {
      const { rows: [row] } = await pool.query(`SELECT owner, owner_ref FROM conversations WHERE conversation_id=$1`, [convRow.id])
      return row?.owner === 'human' && row.owner_ref === null
    }, 'automatic silence handoff after restart', 15_000)
    await waitFor(() => custPage.evalJs('document.body.innerText.includes("Waiting for support")'), 'customer waiting state via polling', 12_000)
    results.auto_handoff_waiting = 'pass'

    // Operator opens Unassigned handoffs queue and claims the conversation.
    await opPage.navigate(`${origin}/ops`)
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("Unassigned handoffs")'), 'ops queue rail')
    await opPage.clickButton('Unassigned handoffs')
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("AWBAUTO001")'), 'auto-001 in unassigned handoffs')
    await opPage.navigate(`${origin}/ops/conversations/${convRow.id}`)
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("Take over")'), 'take over button visible')
    await opPage.clickButton('Take over')
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("Assigned to you") || !!document.querySelector("textarea")'), 'operator claimed conversation')

    // Verify customer transitions to assigned human support without operator username leakage.
    await waitFor(() => custPage.evalJs('document.body.innerText.includes("Support executive")'), 'customer assigned support state', 12_000)
    const custText = await custPage.evalJs('document.body.innerText')
    assert(!custText.includes(operatorName), 'Operator username leaked to customer chat')
    assert.equal(await custPage.evalJs('document.querySelectorAll(".customer-msg").length'), 2)
    await custPage.assertCleanStorage()
    results.operator_claim_and_assigned_state = 'pass'

    // Scenario 14: Early reply (auto-002, Hinglish) in a fresh customer context.
    await exec(process.execPath, ['scripts/demo-unopened-seed.ts', '--allow-local-demo', '--case=auto-002'], { env: childEnv })
    const row2 = await waitFor(async () => {
      const { rows } = await pool.query(`SELECT conversation_id AS id FROM conversations WHERE ndr_id='demo-ndr-auto-002'`)
      return rows[0] ?? null
    }, 'auto-002 opened', 10_000)
    const { browserContextId: custCtx2 } = await cdp.send('Target.createBrowserContext')
    const custPage2 = await createPage(cdp, custCtx2)
    const grant2 = await issueGrantFile(childEnv, 'auto-002')
    await custPage2.navigate(`${origin}/chat`)
    await waitFor(() => custPage2.evalJs('!!document.querySelector("#customer-access-code")'), 'access form for auto-002')
    await custPage2.setInput('#customer-access-code', grant2)
    await custPage2.clickButton('Open conversation')
    await waitFor(() => custPage2.evalJs('!!document.querySelector("#customer-message-input")'), 'composer for auto-002')
    await custPage2.setInput('#customer-message-input', 'Kal subah bhej dena')
    await waitFor(() => custPage2.evalJs('!document.querySelector(".customer-send-btn")?.disabled'), 'send button enabled for auto-002')
    await custPage2.clickSelector('.customer-send-btn')
    await waitFor(() => custPage2.evalJs('document.body.innerText.includes("Kal subah bhej dena")'), 'early reply persisted')
    await delay(5500)
    const jobs2 = (await pool.query(`SELECT kind, state, cancel_reason FROM scheduled_jobs WHERE conversation_id=$1`, [row2.id])).rows
    assert.deepEqual(jobs2, [{ kind: 'reminder', state: 'cancelled', cancel_reason: 'reply' }])
    assert.equal(await custPage2.evalJs('document.body.innerText.includes("ek reminder")'), false)
    assert.equal((await pool.query(`SELECT owner FROM conversations WHERE conversation_id=$1`, [row2.id])).rows[0].owner, 'bot')
    assert.deepEqual(custPage2.runtimeErrors, [])
    await custPage2.assertCleanStorage()
    results.early_reply = 'pass'

    // Scenario 15: Early STOP (auto-003, Hindi) in a fresh customer context.
    await exec(process.execPath, ['scripts/demo-unopened-seed.ts', '--allow-local-demo', '--case=auto-003'], { env: childEnv })
    const row3 = await waitFor(async () => {
      const { rows } = await pool.query(`SELECT conversation_id AS id FROM conversations WHERE ndr_id='demo-ndr-auto-003'`)
      return rows[0] ?? null
    }, 'auto-003 opened', 10_000)
    const { browserContextId: custCtx3 } = await cdp.send('Target.createBrowserContext')
    const custPage3 = await createPage(cdp, custCtx3)
    const grant3 = await issueGrantFile(childEnv, 'auto-003')
    await custPage3.navigate(`${origin}/chat`)
    await waitFor(() => custPage3.evalJs('!!document.querySelector("#customer-access-code")'), 'access form for auto-003')
    await custPage3.setInput('#customer-access-code', grant3)
    await custPage3.clickButton('Open conversation')
    await waitFor(() => custPage3.evalJs('document.body.innerText.includes("संदेश रोकें")'), 'Hindi STOP button visible')
    await custPage3.clickButton('संदेश रोकें')
    await waitFor(() => custPage3.evalJs('document.body.innerText.includes("रोक दिए") || document.body.innerText.includes("बंद") || document.body.innerText.includes("stopped")'), 'STOP confirmation shown')
    const stopReadStatus = await custPage3.evalJs('fetch("/api/customer/messages", { credentials: "same-origin" }).then(r => r.status)')
    assert.equal(stopReadStatus, 401)
    await delay(5500)
    const jobs3 = (await pool.query(`SELECT kind, state, cancel_reason FROM scheduled_jobs WHERE conversation_id=$1`, [row3.id])).rows
    assert.deepEqual(jobs3, [{ kind: 'reminder', state: 'cancelled', cancel_reason: 'stop' }])
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [row3.id])).rows[0].n, 1)
    assert.deepEqual(custPage3.runtimeErrors, [])
    await custPage3.assertCleanStorage()
    results.early_stop = 'pass'

    // Scenario 16: Early human takeover (auto-004, Tamil).
    await exec(process.execPath, ['scripts/demo-unopened-seed.ts', '--allow-local-demo', '--case=auto-004'], { env: childEnv })
    const row4 = await waitFor(async () => {
      const { rows } = await pool.query(`SELECT conversation_id AS id FROM conversations WHERE ndr_id='demo-ndr-auto-004'`)
      return rows[0] ?? null
    }, 'auto-004 opened', 10_000)
    await opPage.navigate(`${origin}/ops/conversations/${row4.id}`)
    await waitFor(() => opPage.evalJs('document.body.innerText.includes("Take over")'), 'take over button for auto-004')
    await opPage.clickButton('Take over')
    await waitFor(() => opPage.evalJs('!!document.querySelector("textarea")'), 'auto-004 claimed')
    await delay(5500)
    const jobs4 = (await pool.query(`SELECT kind, state, cancel_reason FROM scheduled_jobs WHERE conversation_id=$1`, [row4.id])).rows
    assert.deepEqual(jobs4, [{ kind: 'reminder', state: 'cancelled', cancel_reason: 'takeover' }])
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND actor='assistant'`, [row4.id])).rows[0].n, 1)
    results.early_takeover = 'pass'

    // Inspect final jobs for auto-001 and verify zero dispatched provider actions across all cases.
    const jobs1 = (await pool.query(`SELECT kind, state, cancel_reason FROM scheduled_jobs WHERE conversation_id=$1 ORDER BY kind`, [convRow.id])).rows
    assert.deepEqual(jobs1, [
      { kind: 'reminder', state: 'completed', cancel_reason: null },
      { kind: 'silence_handoff', state: 'completed', cancel_reason: null },
    ])
    const actionsSummary = (await pool.query(
      `SELECT kind, state, attempt_count, dispatch_started_at IS NOT NULL AS dispatched FROM actions`,
    )).rows
    assert.deepEqual(actionsSummary, [
      { kind: 'opt_out', state: 'pending', attempt_count: 0, dispatched: false },
    ])
    assert.deepEqual(custPage.runtimeErrors, [])
    assert.deepEqual(opPage.runtimeErrors, [])
    const combinedLogs = firstLogs + appProc.logs.join('')
    assert(!combinedLogs.includes(childEnv.IDENTITY_HMAC_KEY))
    assert(!combinedLogs.includes(childEnv.DATA_ENCRYPTION_KEY))
    assert(!combinedLogs.includes('AWBAUTO001'))

    console.log(JSON.stringify({
      ok: true,
      results,
      jobs_auto_001: jobs1,
      jobs_auto_002: jobs2,
      jobs_auto_003: jobs3,
      jobs_auto_004: jobs4,
      actions: actionsSummary,
      note: 'Real loopback server/index.ts restart acceptance with zero TMS or Gemini requests.',
    }, null, 2))
  } finally {
    cdp?.close()
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await delay(200)
    }
    if (appProc) await appProc.stop()
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
    if (pool) await pool.end().catch(() => {})
    if (dbCreated) await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {})
    await adminPool.end().catch(() => {})
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
