// Connected loopback Chromium acceptance harness for Step 3C.
// Exercises connected passwordless guest (6 cases, 2 profiles, multi-tab) AND
// authenticated sandbox staff (9 eligible cases + ineligible + unrelated tenant)
// against the real built client, HTTP routes, auth, persistence, business logic,
// a deterministic local fake TMS, and one disposable PostgreSQL 17 schema.
// No real provider calls, credentials, .env files, or production test endpoints.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { provisionDesk, verifyDesk } from './sandbox-desk.ts'
import { migrate } from './db-init.ts'
import { createApp } from '../server/app.ts'
import { createDemoClients } from '../server/eval.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'
import { validateSyntheticDatabaseUrl } from '../server/persistence/demo-binding.ts'
import { openDemoConversation } from '../server/persistence/demo-opening.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { bindTenant, inTransaction } from '../server/persistence/records.ts'
import { createSandboxDesk, deskCredential, deskValidator, retireExpiredDesk } from '../server/persistence/sandbox-desk.ts'
import { ingestNdrRecords } from '../server/tms/ingestion.ts'
import { defaultCustomerMessagesLimit } from '../shared/customer.ts'
import { getCustomerCopy } from '../web/customer-i18n.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'
import { assertCleanStorageAndUrl, assertNoHorizontalOverflow, clickButtonByText, clickSelector,
  createPage, findChrome, launchBrowser, setInputValue, startStaticAndApiServer, waitFor } from './customer-browser-verify.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const safeErrorNames = new Set([
  'Error', 'AssertionError', 'SyntaxError', 'TypeError', 'RangeError',
  'ReferenceError', 'URIError', 'EvalError', 'TimeoutError', 'AbortError', 'DatabaseError',
])
const safeCdpErrorCategories = new Set([
  'no_data_for_resource', 'no_resource_for_id', 'resource_identifier_error',
  'execution_context_lost', 'target_or_session_closed', 'timeout',
  'invalid_params', 'domain_not_enabled', 'protocol_error',
  'loading_failed', 'loading_canceled', 'loading_incomplete', 'cdp_other',
])
const safeBodySources = new Set(['none', 'cdp', 'observer', 'cdp_and_observer'])
const safeSubstages = new Set([
  'setup', 'document_navigation', 'document_load', 'document_ready',
  'network_observation', 'rejection_ui', 'session_response_completion',
  'session_response_retrieval', 'session_response_json', 'session_no_customer_requests',
  'storage_validation', 'dom_privacy', 'foreign_history', 'foreign_message',
  'unchanged_state', 'metrics_check', 'cookie_lookup', 'page_integrity',
  'ui_text', 'secret_scan', 'chat_send', 'chat_reply', 'case_select',
  'tab_open', 'staff_login', 'staff_logout', 'staff_rejection',
  'guest_own_chat', 'guest_provision', 'guest_end', 'guest_expiry',
  'provider_check', 'database_check', 'layout_check',
])
const safeFilePattern = /^[a-z0-9._-]+\.(?:mjs|js|ts|tsx)$/i

function classifyErrorName(error) {
  if (error?.code === 'ERR_ASSERTION') return 'AssertionError'
  if (!(error instanceof Error)) return 'unknown'
  if (typeof error.name === 'string' && safeErrorNames.has(error.name)) return error.name
  if (error.constructor?.name === 'DatabaseError') return 'DatabaseError'
  return 'other'
}

function classifyCdpError(error) {
  if (error && typeof error.cdpCategory === 'string' && safeCdpErrorCategories.has(error.cdpCategory)) {
    return error.cdpCategory
  }
  const message = error instanceof Error ? error.message : ''
  if (!message.startsWith('CDP ')) return null
  const detail = message.includes(': ') ? message.slice(message.indexOf(': ') + 2) : message
  if (/no data found for resource/i.test(detail)) return 'no_data_for_resource'
  if (/no resource with given identifier/i.test(detail)) return 'no_resource_for_id'
  if (/resource with given identifier/i.test(detail)) return 'resource_identifier_error'
  if (/cannot find context|execution context/i.test(detail)) return 'execution_context_lost'
  if (/target closed|session closed|inspected target navigated/i.test(detail)) return 'target_or_session_closed'
  if (/timed out|timeout/i.test(detail)) return 'timeout'
  if (/invalid parameters|invalid argument/i.test(detail)) return 'invalid_params'
  if (/not enabled|domain is not enabled/i.test(detail)) return 'domain_not_enabled'
  if (/protocol error/i.test(detail)) return 'protocol_error'
  return 'cdp_other'
}

function extractSafeLocation(error) {
  if (typeof error?.stack !== 'string') return null
  for (const rawLine of error.stack.split('\n').slice(1)) {
    const match = /\(([^()]+):(\d+):\d+\)\s*$/.exec(rawLine) ?? /at\s+(\S+):(\d+):\d+\s*$/.exec(rawLine)
    if (!match) continue
    let candidate = match[1]
    const line = Number(match[2])
    if (!Number.isSafeInteger(line) || line < 1 || line > 100000) continue
    if (candidate.startsWith('node:')) continue
    if (candidate.startsWith('file://')) {
      try { candidate = fileURLToPath(candidate) } catch { continue }
    }
    if (!candidate.startsWith(repoRoot)) continue
    const rel = candidate.slice(repoRoot.length).replaceAll('\\', '/')
    if (rel.includes('node_modules/') || !/^(?:scripts|server|shared|web)\//.test(rel)) continue
    const file = basename(rel)
    if (!safeFilePattern.test(file)) continue
    return { file, line }
  }
  return null
}

function withCdpCategory(message, cdpCategory) {
  const error = Error(message)
  error.cdpCategory = safeCdpErrorCategories.has(cdpCategory) ? cdpCategory : 'cdp_other'
  return error
}

// Test-only observer installed via Page.addScriptToEvaluateOnNewDocument strictly
// for the duration of guestRejected() navigation and removed in its finally block.
const sessionFetchObserverSource = `(() => {
  const key = Symbol.for('ndr.verify.sessionObserver')
  if (globalThis[key]) return
  const safeErrorCodes = new Set(['unauthorized', 'invalid_input', 'origin_denied', 'unavailable', 'rate_limit', 'busy'])
  const safeErrorNames = new Set(['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'SyntaxError'])
  const entries = []
  const nativeFetch = globalThis.fetch
  const readHeader = (headers, name) => {
    if (!headers) return null
    try {
      const value = new Headers(headers).get(name)
      return typeof value === 'string' ? value.toLowerCase() : null
    } catch {
      return null
    }
  }
  const classifyContentType = value => {
    if (value === null || value === '') return 'missing'
    const media = value.split(';')[0].trim().toLowerCase()
    return media === 'application/json' ? 'application/json' : 'other'
  }
  const classifyName = error => {
    const name = error && typeof error.name === 'string' ? error.name : ''
    return safeErrorNames.has(name) ? name : 'other'
  }
  globalThis.fetch = function(input, init) {
    let parsedUrl = null
    try {
      const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input?.url
      if (typeof rawUrl === 'string') parsedUrl = new URL(rawUrl, location.href)
    } catch {}
    const method = String(init?.method !== undefined ? init.method : (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (!parsedUrl || parsedUrl.origin !== location.origin || parsedUrl.pathname !== '/api/demo/session' ||
        parsedUrl.search !== '' || method !== 'GET') {
      return nativeFetch.apply(this, arguments)
    }
    const seq = entries.length + 1
    const rawHeaders = init?.headers !== undefined ? init.headers : (input instanceof Request ? input.headers : undefined)
    const entry = {
      seq,
      method: 'GET',
      hasSearch: false,
      reviewCase: readHeader(rawHeaders, 'x-review-case'),
      binding: readHeader(rawHeaders, 'x-customer-conversation'),
      done: false,
      fetchRejected: false,
      status: null,
      contentType: 'missing',
      bodyState: 'pending',
      exactErrorOnly: false,
      errorCode: null,
      byteLength: 0,
      cloneErrorName: null,
      readErrorName: null,
    }
    entries.push(entry)
    return nativeFetch.apply(this, arguments).then(response => {
      entry.status = response.status
      entry.contentType = classifyContentType(response.headers.get('content-type'))
      let clone
      try {
        clone = response.clone()
      } catch (error) {
        entry.cloneErrorName = classifyName(error)
        entry.bodyState = 'read_error'
        entry.done = true
        return response
      }
      void (async () => {
        try {
          const maxBytes = 4096
          if (!clone.body) {
            entry.bodyState = 'empty'
            return
          }
          const reader = clone.body.getReader()
          const chunks = []
          let total = 0
          try {
            for (;;) {
              const part = await reader.read()
              if (part.done) break
              total += part.value.byteLength
              if (total > maxBytes) {
                entry.bodyState = 'too_large'
                entry.byteLength = total
                await reader.cancel().catch(() => {})
                return
              }
              chunks.push(part.value)
            }
          } finally {
            reader.releaseLock()
          }
          entry.byteLength = total
          if (total === 0) {
            entry.bodyState = 'empty'
            return
          }
          const bytes = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          let text
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          } catch {
            entry.bodyState = 'invalid_utf8'
            return
          }
          if (!text.trim()) {
            entry.bodyState = 'empty'
            return
          }
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch {
            entry.bodyState = 'invalid_json'
            return
          }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            entry.bodyState = 'not_object'
            return
          }
          const keys = Object.keys(parsed)
          entry.exactErrorOnly = keys.length === 1 && Object.prototype.hasOwnProperty.call(parsed, 'error')
          entry.errorCode = typeof parsed.error === 'string'
            ? (safeErrorCodes.has(parsed.error) ? parsed.error : 'other')
            : null
          entry.bodyState = 'parsed'
        } catch (error) {
          entry.readErrorName = classifyName(error)
          entry.bodyState = 'read_error'
        } finally {
          entry.done = true
        }
      })()
      return response
    }, error => {
      entry.fetchRejected = true
      entry.bodyState = 'read_error'
      entry.done = true
      throw error
    })
  }
  Object.defineProperty(globalThis, key, {
    value: {
      getEntry(expectedSeq, expectedCase) {
        const entry = entries.find(item => item.seq === expectedSeq)
        if (!entry) return null
        const normalizedExpected = typeof expectedCase === 'string' ? expectedCase.toLowerCase() : null
        return {
          exists: true,
          done: entry.done,
          seq: entry.seq,
          method: entry.method,
          hasSearch: entry.hasSearch,
          reviewCaseMatch: entry.reviewCase === normalizedExpected,
          hasReviewCase: entry.reviewCase !== null,
          hasBindingHeader: entry.binding !== null,
          fetchRejected: entry.fetchRejected,
          status: entry.status,
          contentType: entry.contentType,
          bodyState: entry.bodyState,
          exactErrorOnly: entry.exactErrorOnly,
          errorCode: entry.errorCode,
          byteLength: entry.byteLength,
          cloneErrorName: entry.cloneErrorName,
          readErrorName: entry.readErrorName,
        }
      },
    },
    configurable: false,
    enumerable: false,
    writable: false,
  })
})()`

async function assertNoHorizontalOverflowAllowVertical(page, label) {
  const metrics = await page.eval(`({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  })`)
  assert(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `Horizontal overflow at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  )
}

function createFakeTms({ deskKey, controlKey, unrelatedKey }) {
  const records = new Map()
  const shipments = new Map()
  const posts = []
  const reattemptByKey = new Map()
  const pinChecks = []
  let fixtureSeq = 0
  let ndrGets = 0
  let shipmentGets = 0
  let droppedOnceForLostCase = false
  let lostCaseAwb = null

  const request = async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer ' + controlKey && url.pathname === '/v1/ndr') {
      ndrGets++
      return Response.json({ data: [], next_page: null })
    }
    const pathParts = url.pathname.split('/')
    const awbParam = pathParts[3]
    const expectedKey = url.pathname.startsWith('/v1/shipments/STAFF')
      ? controlKey
      : url.pathname.startsWith('/v1/shipments/UNREL')
        ? unrelatedKey
        : deskKey
    assert.equal(auth, 'Bearer ' + expectedKey)
    assert(!url.href.includes(expectedKey), 'API key must never appear in URL')
    const body = init?.body ? JSON.parse(String(init.body)) : {}

    if (url.pathname === '/v1/sandbox/ndr') {
      fixtureSeq++
      const awb = 'FIXTURE' + fixtureSeq
      if (fixtureSeq === 4) lostCaseAwb = awb
      const data = {
        awb,
        ndr_id: 'sbx-ndr-' + fixtureSeq,
        reason_code: body.reason_code,
        attempted_at: new Date().toISOString(),
      }
      records.set(awb, {
        ...data,
        status: 'open',
        brand: fixtureSeq <= 6 ? 'ConnectedOne' : 'ConnectedTwo',
        customer: { preferred_language: body.language, phone: String(9820000000 + fixtureSeq) },
      })
      shipments.set(awb, {
        awb,
        status: 'ndr',
        timeline: [],
        payment_mode: 'cod',
        opted_out: false,
        address: { line1: '3 Old St', landmark: 'Gate', city: 'Town', pincode: '600012' },
      })
      return Response.json(data, { status: 201 })
    }
    if (url.pathname === '/v1/ndr') {
      ndrGets++
      const target = records.get(url.searchParams.get('awb'))
      return Response.json({ data: target ? [target] : [], next_page: null })
    }
    const type = pathParts[2]
    const action = pathParts[4]
    if (type === 'pincodes') {
      pinChecks.push(awbParam)
      return Response.json({ pincode: awbParam, serviceable: awbParam === '600010' })
    }
    assert.equal(type, 'shipments')
    const shipment = shipments.get(awbParam)
    if (!shipment) return new Response(null, { status: 404 })
    if (!action) {
      shipmentGets++
      return Response.json(shipment)
    }

    const idempotencyKey = new Headers(init?.headers).get('idempotency-key')
    assert(idempotencyKey, 'mutation must include idempotency-key')
    posts.push({ awb: awbParam, action, body, idempotencyKey })

    if (action === 'reattempt') {
      const dedupKey = `${awbParam}:${idempotencyKey}`
      const existing = reattemptByKey.get(dedupKey)
      if (existing) {
        assert.deepEqual(existing.body, body)
      } else {
        reattemptByKey.set(dedupKey, { awb: awbParam, body })
        shipment.timeline.push({ event: 'reattempt_scheduled', date: body.date, slot: body.slot, idempotency_key: idempotencyKey })
      }
      if (awbParam === lostCaseAwb && !droppedOnceForLostCase) {
        droppedOnceForLostCase = true
        throw Error('Simulated dropped response after commit')
      }
      return Response.json({ awb: awbParam, status: 'ok', date: body.date, slot: body.slot, idempotency_key: idempotencyKey })
    }
    if (action === 'address') {
      shipment.address = body
      shipment.timeline.push({ event: 'address_updated' })
      return Response.json({ awb: awbParam, status: 'address_updated', address: body })
    }
    if (action === 'payment-mode') {
      const result = {
        awb: awbParam,
        status: 'prepaid_pending',
        payment_mode: 'prepaid_pending',
        payment_link: 'https://payments.invalid/synthetic',
        payment_link_sent: true,
      }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'payment_link_sent' })
      return Response.json(result)
    }
    if (action === 'rto') {
      const result = { awb: awbParam, status: 'rto_confirmed', rto_initiated: true, rto_completed: false }
      Object.assign(shipment, result)
      shipment.timeline.push({ event: 'rto_confirmed' })
      return Response.json(result)
    }
    assert.equal(action, 'opt-out')
    shipment.opted_out = true
    shipment.status = 'opted_out'
    return Response.json({ awb: awbParam, status: 'opted_out', opted_out: true })
  }

  return {
    request, records, shipments, posts, pinChecks,
    getCounts: () => ({
      fixture_posts: fixtureSeq,
      ndr_gets: ndrGets,
      pin_checks: pinChecks.length,
      shipment_gets: shipmentGets,
      mutation_posts: posts.length,
    }),
  }
}

async function verify() {
  const url = validateSyntheticDatabaseUrl(process.env.TEST_DATABASE_URL, true)
  if (url.pathname !== '/rescue_test' || !url.username) throw Error('Expected loopback rescue_test URL with username')
  const chromeBin = await findChrome()
  const schema = 'sbx_browser_' + randomUUID().replaceAll('-', '')
  const pool = new Pool({ connectionString: url.toString(), options: '-c search_path=' + schema, max: 6, connectionTimeoutMillis: 5000 })
  pool.on('error', () => {})
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SANDBOX_DESK_REMINDER_DELAY_MS: '600000',
    SANDBOX_DESK_HANDOFF_DELAY_MS: '600000',
  })
  // Deterministic Saturday IST clock: Monday 2026-12-28 and Tuesday 2026-12-29 are eligible.
  const fixedNow = new Date('2026-12-26T10:00:00+05:30')
  const deskKey = randomUUID()
  const controlKey = randomUUID()
  const unrelatedKey = randomUUID()
  const deskCred = deskCredential({ SANDBOX_DESK_API_KEY: deskKey }, config)
  assert(deskCred)
  const fakeTms = createFakeTms({ deskKey, controlKey, unrelatedKey })
  const transport = createTmsReliability({ limiter: { tryAcquire: () => ({ kind: 'admitted' }), imposeCooldown() {} } })
  const deskStore = { pool, config, demoCredential: deskCred, businessClock: () => fixedNow }
  const deskAccess = createSandboxDesk(deskStore, deskValidator({ control: controlKey, request: fakeTms.request, transport }))
  const clients = createDemoClients(fakeTms.request, transport)
  const staffTenant = 'staff-browser-' + randomUUID()
  const staffFp = config.digest('tenant', controlKey)
  const unrelatedTenant = 'unrelated-browser-' + randomUUID()
  const unrelatedFp = config.digest('tenant', unrelatedKey)
  const staffStore = { pool, config, demoCredential: { tenant: staffTenant, apiKey: controlKey }, businessClock: () => fixedNow }
  let profile
  const originalFetch = globalThis.fetch
  const secretSentinels = [deskKey, controlKey, unrelatedKey]
  let server
  let chrome
  let cdp
  let created = false
  const safeLanguages = new Set(['en', 'hinglish', 'hi', 'ta'])
  const safeConversationStates = new Set([
    'open', 'collecting', 'awaiting_confirmation', 'action_pending', 'needs_review', 'resolved', 'closed',
  ])
  const results = {}
  const failures = []
  const diag = {
    scenario: 'setup',
    substage: 'setup',
    turn: 0,
    expected_category: 'none',
    response_body_source: null,
    assistant_count_before: null,
    customer_count_before: null,
    activePage: null,
    activeConversationId: null,
  }
  const setDiag = patch => {
    const newScenario = patch.scenario && patch.scenario !== diag.scenario
    if (newScenario || ('activePage' in patch && patch.activePage !== diag.activePage)) {
      Object.assign(diag, {
        activePage: patch.activePage ?? null, activeConversationId: null,
        assistant_count_before: null, customer_count_before: null,
        networkStart: patch.activePage?.networkEvents.length ?? 0,
        ...(newScenario ? { turn: 0, expected_category: 'none', substage: 'setup', response_body_source: null } : {}),
      })
    }
    Object.assign(diag, patch)
  }
  const classifySafeRoute = (rawUrl) => {
    try {
      const p = new URL(rawUrl).pathname
      if (p === '/api/demo/config') return 'demo_config'
      if (p === '/api/demo/start') return 'demo_start'
      if (p === '/api/demo/session') return 'demo_session'
      if (p === '/api/demo/end') return 'demo_end'
      if (p === '/api/demo/customer/messages') return 'demo_customer_messages'
      if (p === '/api/demo/customer/stop') return 'demo_customer_stop'
      if (p === '/api/demo/ops/metrics') return 'demo_ops_metrics'
      if (p.startsWith('/api/demo/ops/')) return 'demo_ops'
      if (p === '/api/ops/auth/session') return 'ops_auth_session'
      if (p === '/api/ops/auth/login') return 'ops_login'
      if (p === '/api/ops/auth/logout') return 'ops_logout'
      if (p === '/api/ops/metrics') return 'ops_metrics'
      if (p === '/api/ops/sandbox-chat/messages') return 'ops_sandbox_chat_messages'
      if (p === '/api/ops/sandbox-chat/stop') return 'ops_sandbox_chat_stop'
      if (p.startsWith('/api/ops/')) return 'ops_api'
      if (p === '/api/customer/auth/session') return 'customer_auth_session'
      if (p.startsWith('/demo/chat/')) return 'page_demo_chat'
      if (p === '/demo/ops') return 'page_demo_ops'
      if (p.startsWith('/ops/sandbox-chat/')) return 'page_ops_sandbox_chat'
      if (p.startsWith('/ops/conversations/')) return 'page_ops_conversation'
      if (p === '/ops/login') return 'page_ops_login'
      if (p === '/ops') return 'page_ops'
      if (p === '/') return 'page_home'
      return 'other'
    } catch {
      return 'other'
    }
  }
  const collectSafeDiagnostics = async (error) => {
    const isTimeout = error instanceof Error && error.message.startsWith('Timed out waiting for: ')
    const isAssertion = error?.code === 'ERR_ASSERTION'
    const out = {
      ok: false,
      scenario: diag.scenario,
      substage: safeSubstages.has(diag.substage) ? diag.substage : 'other',
      turn: diag.turn,
      expected_category: diag.expected_category,
      error_category: isTimeout ? 'timeout' : isAssertion ? 'assertion' : 'unexpected',
      error_name: classifyErrorName(error),
      error_location: extractSafeLocation(error),
      cdp_error_category: classifyCdpError(error),
      response_body_source: safeBodySources.has(diag.response_body_source) ? diag.response_body_source : null,
      assistant_count_before: diag.assistant_count_before,
      assistant_count_after: null,
      customer_count_before: diag.customer_count_before,
      customer_count_after: null,
      typing_visible: null,
      composer_available: null,
      http_statuses: [],
      conversation_state: 'unknown',
      language: null,
      address_fields: null,
      provider_counts: fakeTms.getCounts(),
    }
    if (diag.activePage) {
      const page = diag.activePage
      out.profile = page.profileAlias
      out.page = page.pageAlias
      out.expected_route = page.expectedRoute ?? null
      out.controls = diag.controls && Object.fromEntries(Object.entries(diag.controls)
        .map(([name, status]) => [name, status === 'checking' ? 'failed' : status]))
      const events = page.networkEvents.slice(diag.networkStart ?? 0)
        .filter(e => !page.loaderId || e.loaderId === page.loaderId)
      out.session_http_status = events.findLast(e =>
        ['demo_session', 'ops_auth_session', 'ops_sandbox_chat_messages'].includes(classifySafeRoute(e.url)) &&
        e.method === 'GET')?.status ?? null
      try {
        const ui = await Promise.race([page.eval(`({
          route: location.pathname,
          rejection: !!document.querySelector('.public-main > h2[role="status"] ~ a[href="/"] + .demo-entry, .demo-notice > p'),
          loading: !!document.querySelector('.login-card .status-text') ||
            ([...document.querySelectorAll('.public-main > h2[role="status"], .demo-notice > h2[role="status"]')]
              .some(el => ['Opening review workspace…', 'Opening chat…'].includes(el.textContent))),
          rendered: document.querySelector('.customer-chat-frame') ? 'chat' :
            document.querySelector('.ops-shell') ? 'desk' : document.querySelector('#ops-username') ? 'login' :
              document.querySelector('.public-main > h2[role="status"], .demo-notice') ? 'notice' : 'other',
          assistantCount: document.querySelectorAll('.customer-msg-assistant').length,
          customerCount: document.querySelectorAll('.customer-msg-customer').length,
          typingVisible: Boolean(document.querySelector('.customer-typing')),
          composerAvailable: Boolean((() => {
            const el = document.querySelector('#customer-message-input')
            return el && !el.disabled
          })()),
        })`), delay(750, null)])
        if (!ui) throw Error('Page diagnostics unavailable')
        out.actual_route = classifySafeRoute('http://127.0.0.1' + ui.route)
        out.rendered_state = ui.rendered
        out.rejection_notice = ui.rejection
        out.loading = ui.loading
        out.assistant_count_after = Number.isSafeInteger(ui?.assistantCount) ? ui.assistantCount : null
        out.customer_count_after = Number.isSafeInteger(ui?.customerCount) ? ui.customerCount : null
        out.typing_visible = typeof ui?.typingVisible === 'boolean' ? ui.typingVisible : null
        out.composer_available = typeof ui?.composerAvailable === 'boolean' ? ui.composerAvailable : null
      } catch {
        // Page may already be closed or navigated.
      }
      out.http_statuses = events.slice(-10).map(e => ({
        route: classifySafeRoute(e.url),
        method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(e.method) ? e.method : 'OTHER',
        status: Number.isSafeInteger(e.status) ? e.status : null,
      }))
    }
    if (created && diag.activeConversationId) {
      try {
        const { rows: [conv] } = await pool.query(
          `SELECT tenant_id,state,language,current_proposal_version FROM conversations WHERE conversation_id=$1`,
          [diag.activeConversationId],
        )
        if (conv) {
          out.conversation_state = safeConversationStates.has(conv.state) ? conv.state : 'unknown'
          out.language = safeLanguages.has(conv.language) ? conv.language : null
          if (conv.current_proposal_version !== null) {
            const { rows: [prop] } = await pool.query(
              `SELECT kind,status,payload_ciphertext FROM proposals
               WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3`,
              [conv.tenant_id, diag.activeConversationId, conv.current_proposal_version],
            )
            if (prop?.kind === 'address_update' && prop.payload_ciphertext) {
              try {
                const opened = JSON.parse(config.open(
                  'proposal',
                  [conv.tenant_id, diag.activeConversationId, String(conv.current_proposal_version), prop.kind],
                  prop.payload_ciphertext,
                ))
                // Booleans only — never emit raw address strings or PIN values.
                out.address_fields = {
                  has_line: Boolean(typeof opened.line === 'string' && opened.line.trim()),
                  has_landmark: Boolean(typeof opened.landmark === 'string' && opened.landmark.trim()),
                  has_city: Boolean(typeof opened.city === 'string' && opened.city.trim()),
                  has_pin: Boolean(typeof opened.pin === 'string' && /^[1-9]\d{5}$/.test(opened.pin)),
                  has_rejected_pin: Boolean(typeof opened.rejectedPin === 'string' && /^[1-9]\d{5}$/.test(opened.rejectedPin)),
                }
              } catch {
                out.address_fields = null
              }
            }
          }
        }
      } catch {
        // Keep failure report privacy-safe without exposing database errors.
      }
    }
    return out
  }

  try {
    profile = await mkdtemp(join(tmpdir(), 'ndr-sandbox-browser-'))
    await pool.query('CREATE SCHEMA ' + schema)
    created = true
    await migrate(pool)

    let staffIdByAwb, unrelId, authorizedOperatorId, authorizedOperatorId2
    const staffAuthPass = 'Synthetic-Staff-Auth-' + randomUUID()
    const staffAuthPass2 = 'Synthetic-Staff-Auth2-' + randomUUID()
    const staffUnauthPass = 'Synthetic-Staff-NoAuth-' + randomUUID()
    const unrelPass = 'Synthetic-Unrel-Op-' + randomUUID()
    secretSentinels.push(staffAuthPass, staffAuthPass2, staffUnauthPass, unrelPass)

    const probe = createServer()
    await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const origin = 'http://127.0.0.1:' + port

    globalThis.fetch = async (input, init) => {
      const target = String(input)
      if (target.startsWith(origin + '/')) return originalFetch(input, init)
      throw Error('External network call blocked')
    }

    let app = makeApp()
    function makeApp() {
      return createApp(() => fixedNow, { enabled: false }, {
        origin, secure: false, store: staffStore, automatedCustomerTurns: true,
        sandboxOperatorIds: authorizedOperatorId && authorizedOperatorId2
          ? [authorizedOperatorId, authorizedOperatorId2] : undefined, demoClients: clients,
        sandboxDesk: { access: deskAccess, clients },
      })
    }
    server = await startStaticAndApiServer(
      { fetch: request => app.fetch(request) }, fileURLToPath(new URL('../dist', import.meta.url)), port, origin,
    )
    ;({ chrome, cdp } = await launchBrowser(chromeBin, profile))

    const profiles = new Map()
    const pages = []
    let suiteProfiles = []

    const newContext = async alias => {
      const { browserContextId } = await cdp.send('Target.createBrowserContext')
      profiles.set(browserContextId, alias)
      suiteProfiles.push(browserContextId)
      return browserContextId
    }
    const front = page => cdp.send('Page.bringToFront', {}, page.sessionId)
    const conversationIdFromPath = path => path.split('/').at(-1)
    const guestChat = id => '/demo/chat/' + id
    const staffChat = id => '/ops/sandbox-chat/' + id
    const staffCase = id => '/ops/conversations/' + id
    const staffHistory = '/api/ops/sandbox-chat/messages?limit=' + defaultCustomerMessagesLimit
    const guestHistory = '/api/demo/customer/messages?limit=' + defaultCustomerMessagesLimit

    async function namedPage(ctx, alias, target) {
      const page = await createPage(cdp, ctx, target)
      const { targetInfo } = await cdp.send('Target.getTargetInfo', { targetId: page.targetId })
      assert.equal(targetInfo.browserContextId, ctx)
      page.profileAlias = profiles.get(ctx)
      page.pageAlias = alias
      page.contextId = ctx
      const cookieHeaders = new Map()
      const networkLifecycle = new Map()
      const responseContentTypes = new Map()
      page.cookieHeaders = cookieHeaders
      page.networkLifecycle = networkLifecycle
      page.responseContentTypes = responseContentTypes
      const detachFns = [
        cdp.on(page.sessionId, 'Network.requestWillBeSentExtraInfo', event => {
          const header = Object.entries(event.headers).find(([name]) => name.toLowerCase() === 'cookie')?.[1]
          if (header) cookieHeaders.set(event.requestId, header)
        }),
        cdp.on(page.sessionId, 'Network.responseReceived', event => {
          const contentType = Object.entries(event.response?.headers ?? {})
            .find(([name]) => name.toLowerCase() === 'content-type')?.[1]
          if (typeof contentType === 'string') {
            responseContentTypes.set(event.requestId, contentType.split(';')[0].trim().toLowerCase())
          }
        }),
        cdp.on(page.sessionId, 'Network.loadingFinished', event => {
          const prev = networkLifecycle.get(event.requestId) ?? {}
          networkLifecycle.set(event.requestId, {
            ...prev,
            finished: true,
            encodedDataLength: Number.isFinite(event.encodedDataLength) ? event.encodedDataLength : null,
          })
        }),
        cdp.on(page.sessionId, 'Network.loadingFailed', event => {
          const prev = networkLifecycle.get(event.requestId) ?? {}
          networkLifecycle.set(event.requestId, {
            ...prev,
            failed: true,
            canceled: Boolean(event.canceled),
          })
        }),
      ]
      page.detachHeaders = () => {
        for (const detach of detachFns) detach()
      }
      pages.push(page)
      return page
    }

    async function navigate(page, path) {
      setDiag({ activePage: page, networkStart: page.networkEvents.length, substage: 'document_navigation' })
      page.expectedRoute = classifySafeRoute(origin + path)
      const since = page.networkEvents.length
      const nav = await cdp.send('Page.navigate', { url: origin + path }, page.sessionId)
      assert(!nav.errorText)
      page.loaderId = nav.loaderId
      if (!page.loaderId) await cdp.send('Page.reload', {}, page.sessionId)
      setDiag({ substage: 'document_load' })
      const document = await observed(page, path, 'GET', 200, 'document_loaded', e => e.resourceType === 'Document', since)
      page.loaderId = document.loaderId
      assert(page.loaderId)
      setDiag({ substage: 'document_ready' })
      await waitFor(async () => {
        try {
          return await page.eval('location.pathname === ' + JSON.stringify(path) +
            ' && document.readyState === "complete"')
        } catch (error) {
          if (!(error instanceof Error) || !/execution context|inspected target navigated/i.test(error.message)) throw error
          return false
        }
      }, 'document_ready')
    }

    async function observed(page, route, method, status, category, matches = () => true, since = 0) {
      setDiag({ activePage: page, expected_category: category, substage: diag.substage === 'document_load' ? 'document_load' : 'network_observation' })
      const event = await waitFor(() => page.networkEvents.slice(since).find(e =>
        e.url === origin + route && e.method === method &&
        (!page.loaderId || e.loaderId === page.loaderId) && matches(e)), category)
      assert.equal(event.status, status)
      return event
    }

    async function sessionCookie(ctx, name) {
      setDiag({ substage: 'cookie_lookup' })
      const { cookies } = await cdp.send('Storage.getCookies', { browserContextId: ctx })
      const cookie = cookies.find(c => c.name === name)
      assert(cookie?.httpOnly && cookie.path === '/' && cookie.sameSite === 'Strict')
      secretSentinels.push(cookie.value)
      return name + '=' + cookie.value
    }

    const header = (event, name) => Object.entries(event.reqHeaders)
      .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
    const sentCookie = (page, event, cookie) => page.cookieHeaders.get(event.requestId)
      ?.split(';').some(part => part.trim() === cookie)
    const caseBinding = id => ({ 'X-Customer-Conversation': id })
    const guestBinding = id => ({ ...caseBinding(id), 'X-Review-Case': id })
    const jsonMessage = (headers = {}, text = 'Where is my parcel?') => ({
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
    })
    const browserStatus = (page, route, init = {}) => page.eval(
      '(async () => (await fetch(' + JSON.stringify(route) + ', ' +
      JSON.stringify({ cache: 'no-store', ...init }) + ')).status)()',
    )
    async function metrics(page, route, expected, headers = {}) {
      setDiag({ activePage: page, expected_category: 'scoped_metrics', substage: 'metrics_check' })
      const result = await page.eval(`(async () => {
        const res = await fetch(${JSON.stringify(route)}, { headers: ${JSON.stringify(headers)}, cache: 'no-store' })
        return { status: res.status, data: await res.json() }
      })()`)
      assert.equal(result.status, 200)
      for (const [key, value] of Object.entries(expected)) assert.equal(result.data[key], value)
    }

    const noConversationUi = `!document.querySelector(
      '.customer-chat-frame, .customer-awb-line, .customer-message-item, .customer-composer-form, #customer-message-input, .customer-stop-btn'
    )`
    async function guestRejected(page, path, id, cookie, category) {
      setDiag({ activePage: page, expected_category: category, substage: 'document_navigation', response_body_source: 'none' })
      const { identifier } = await cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: sessionFetchObserverSource },
        page.sessionId,
      )
      try {
        const since = page.networkEvents.length
        await navigate(page, path)
        const denied = await observed(page, '/api/demo/session', 'GET', 401, category, event =>
          (!id || header(event, 'X-Review-Case') === id) && (!cookie || sentCookie(page, event, cookie)), since)
        const cdpSessionRequests = page.networkEvents.slice(since).filter(e =>
          e.loaderId === page.loaderId && e.url === origin + '/api/demo/session' && e.method === 'GET')
        const deniedIndex = cdpSessionRequests.indexOf(denied)
        assert(deniedIndex >= 0, 'Denied session request index missing')

        await guestRejectionUi(page, category)

        setDiag({ substage: 'session_response_completion' })
        const lifecycle = await waitFor(() => {
          const state = page.networkLifecycle.get(denied.requestId)
          return state && (state.finished || state.failed) ? state : null
        }, 'session_response_completion')
        if (lifecycle.failed) {
          throw withCdpCategory(
            'Denied session request failed before completion',
            lifecycle.canceled ? 'loading_canceled' : 'loading_failed',
          )
        }
        assert.equal(lifecycle.finished, true, 'Denied session request did not finish loading')

        setDiag({ substage: 'session_response_retrieval' })
        let cdpBodyText = null
        let cdpBodyUnavailableCategory = null
        try {
          const { body, base64Encoded } = await cdp.send(
            'Network.getResponseBody',
            { requestId: denied.requestId },
            page.sessionId,
          )
          if (typeof body !== 'string') throw Error('CDP response body was not a string')
          cdpBodyText = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body
        } catch (error) {
          const cdpCategory = classifyCdpError(error)
          if (cdpCategory === 'no_data_for_resource' || cdpCategory === 'no_resource_for_id') {
            cdpBodyUnavailableCategory = cdpCategory
          } else {
            throw error
          }
        }

        const expectedSeq = deniedIndex + 1
        const obs = await waitFor(async () => {
          const entry = await page.eval(
            `globalThis[Symbol.for('ndr.verify.sessionObserver')]?.getEntry(${JSON.stringify(expectedSeq)}, ${JSON.stringify(id ?? null)}) ?? null`,
          )
          return entry && entry.done ? entry : null
        }, 'session_response_observer')

        setDiag({
          response_body_source: cdpBodyText !== null ? 'cdp_and_observer' : (obs ? 'observer' : 'none'),
          substage: 'session_response_json',
        })
        assert.equal(page.responseContentTypes.get(denied.requestId), 'application/json',
          'Denied session response must be application/json')

        if (cdpBodyText !== null) {
          assert(cdpBodyText.trim().length > 0, 'Denied session response body must not be empty')
          const response = JSON.parse(cdpBodyText)
          assert(response !== null && typeof response === 'object' && !Array.isArray(response),
            'Denied session response must be a JSON object')
          assert.deepEqual(Object.keys(response), ['error'], 'Denied session response must contain only error field')
          assert.equal(response.error, 'unauthorized')
        } else {
          assert(cdpBodyUnavailableCategory === 'no_data_for_resource' ||
            cdpBodyUnavailableCategory === 'no_resource_for_id', 'Missing CDP body without body-unavailable error')
        }

        assert(obs && obs.exists === true && obs.done === true, 'Missing browser-side session response observation')
        assert.equal(obs.fetchRejected, false, 'Session fetch must not reject')
        assert.equal(obs.cloneErrorName, null, 'Session response clone failed')
        assert.equal(obs.readErrorName, null, 'Session response body read failed')
        assert.equal(obs.hasSearch, false, 'Session request must not contain query parameters')
        assert.equal(obs.reviewCaseMatch, true, 'Observed session request did not match expected case selector')
        assert.equal(obs.status, 401, 'Observed session response status must be 401')
        assert.equal(obs.contentType, 'application/json', 'Observed session response must be application/json')
        assert.equal(obs.bodyState, 'parsed', 'Observed session response body must parse as JSON object')
        assert.equal(obs.exactErrorOnly, true, 'Observed session response must contain only error field')
        assert.equal(obs.errorCode, 'unauthorized', 'Observed session response error must be unauthorized')

        setDiag({ substage: 'session_no_customer_requests' })
        assert(!page.networkEvents.some(e => e.loaderId === page.loaderId &&
          e.url.startsWith(origin + '/api/demo/customer/')))
      } finally {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, page.sessionId).catch(() => {})
      }
    }

    async function guestRejectionUi(page, category) {
      setDiag({ activePage: page, expected_category: category, substage: 'rejection_ui' })
      await waitFor(() => page.eval(`(() => {
        const notice = document.querySelector('.public-main > h2[role="status"]')
        return !!notice?.getClientRects().length && !!document.querySelector('.public-main .demo-entry button') &&
          !document.querySelector('.demo-workspace') && ${noConversationUi}
      })()`), category)
    }

    async function staffRejected(page, id, category, cookie) {
      await navigate(page, staffChat(id))
      await observed(page, staffHistory, 'GET', 401, category,
        event => header(event, 'X-Customer-Conversation') === id && (!cookie || sentCookie(page, event, cookie)))
      setDiag({ substage: 'staff_rejection' })
      await sees(page, getCustomerCopy('en').staffUnavailableNotice, category)
      assert(await page.eval(`!!document.querySelector('.demo-notice > h2[role="status"]')?.getClientRects().length &&
        ${noConversationUi}`))
      assert(!await page.eval("document.body.innerText.includes('review has expired')"))
      setDiag({ substage: 'storage_validation' })
      await assertCleanStorageAndUrl(page, staffChat(id), secretSentinels)
    }

    async function assertPageIntegrity(page) {
      setDiag({ activePage: page, expected_category: 'page_integrity', substage: 'page_integrity' })
      assert.equal(page.runtimeErrors.length + page.consoleErrors.length, 0)
      assert(page.networkEvents.every(event => event.url.startsWith(origin + '/') || event.url.startsWith('data:')))
    }

    // Independent suites use disjoint Chromium contexts. A failed prerequisite
    // blocks all dependent work while unrelated suites can still run.
    async function suite(name, run, dependentScenarios = []) {
      setDiag({ scenario: name, turn: 0, activePage: null, expected_category: 'setup', controls: null })
      suiteProfiles = []
      const firstPage = pages.length
      try {
        await run()
        for (const page of pages.slice(firstPage)) await assertPageIntegrity(page)
        results[name] = 'passed'
      } catch (error) {
        failures.push(await collectSafeDiagnostics(error))
        results[name] = 'failed'
        const reached = dependentScenarios.indexOf(diag.scenario)
        if (reached >= 0) for (const scenario of dependentScenarios.slice(reached + 1))
          blocked(scenario, diag.scenario)
      } finally {
        for (const page of pages.slice(firstPage)) page.detachHeaders()
        for (const browserContextId of suiteProfiles) {
          try { await cdp.send('Target.disposeBrowserContext', { browserContextId }) }
          catch {
            failures.push({ scenario: name, error_category: 'context_cleanup' })
            results[name] = 'failed'
          }
        }
      }
      return results[name] === 'passed'
    }
    function blocked(name, prerequisite) {
      results[name] = 'blocked'
      failures.push({ scenario: name, error_category: 'blocked_dependency', prerequisite })
    }

    const sees = (page, text, expectedCategory = 'ui_text', timeoutMs = 12_000) => {
      setDiag({ activePage: page, expected_category: expectedCategory, substage: 'ui_text' })
      return waitFor(() => page.eval('document.body.innerText.includes(' + JSON.stringify(text) + ')'), expectedCategory, timeoutMs)
    }
    const assertNoSecrets = async (page, label) => {
      setDiag({ substage: 'secret_scan' })
      const snap = await page.eval('location.href + "\\n" + document.body.innerText')
      for (const secret of secretSentinels) assert(!snap.includes(secret), 'Secret leaked in ' + label)
    }
    const sendChat = async (chat, text) => {
      setDiag({ activePage: chat, substage: 'chat_send' })
      await front(chat)
      await setInputValue(chat, '#customer-message-input', text)
      await waitFor(() => chat.eval("document.querySelector('.customer-send-btn')?.disabled === false"), 'send_enabled')
      await clickSelector(chat, '.customer-send-btn')
      await waitFor(() => chat.eval("(() => { const el = document.querySelector('#customer-message-input'); return !el || el.value === '' })()"), 'message_sent')
    }
    const sendAndSeeReply = async (tab, text, expectedText, meta, timeoutMs = 12_000) => {
      const chat = tab.page ?? tab
      const counts = await chat.eval(`({
        assistant: document.querySelectorAll('.customer-msg-assistant').length,
        customer: document.querySelectorAll('.customer-msg-customer').length,
      })`)
      setDiag({
        activePage: chat,
        activeConversationId: tab.path ? conversationIdFromPath(tab.path) : diag.activeConversationId,
        turn: meta?.turn ?? diag.turn + 1,
        expected_category: meta?.category ?? 'assistant_reply',
        substage: 'chat_reply',
        assistant_count_before: counts.assistant,
        customer_count_before: counts.customer,
      })
      await sendChat(chat, text)
      setDiag({ substage: 'chat_reply' })
      await waitFor(async () => {
        const count = await chat.eval("document.querySelectorAll('.customer-msg-assistant').length")
        if (count <= counts.assistant) return false
        const latest = await chat.eval("Array.from(document.querySelectorAll('.customer-msg-assistant .customer-msg-text')).at(-1)?.textContent || ''")
        return latest.includes(expectedText)
      }, meta?.category ?? 'assistant_reply', timeoutMs)
    }
    const selectCase = async (deskPage, awb, expectedCount = 6) => {
      setDiag({ activePage: deskPage, expected_category: 'select_case', substage: 'case_select' })
      await front(deskPage)
      await waitFor(() => deskPage.eval(`document.querySelectorAll('.conv-awb').length === ${expectedCount}`), `${expectedCount} cases`)
      await deskPage.eval("Array.from(document.querySelectorAll('.conv-row')).find(el => el.querySelector('.conv-awb').textContent === " +
        JSON.stringify(awb) + ").click()")
      await waitFor(() => deskPage.eval("document.querySelector('.chat-awb')?.textContent === " + JSON.stringify(awb)), 'selected ' + awb)
    }
    const openTab = async (deskPage, ctxId, awb, expectedPrefix, width, height, expectedCount = 6, alias = 'customer-chat') => {
      await selectCase(deskPage, awb, expectedCount)
      setDiag({ substage: 'tab_open' })
      await waitFor(() => deskPage.eval("!!document.querySelector('a.review-chat')"), 'review chat link for ' + awb)
      const path = await deskPage.eval("document.querySelector('.review-chat').pathname")
      assert(path.startsWith(expectedPrefix))
      const existingTargets = new Set((await cdp.send('Target.getTargets')).targetInfos.map(t => t.targetId))
      const point = await deskPage.eval("(() => { const link = document.querySelector('.review-chat'); link.scrollIntoView();" +
        "const box = link.getBoundingClientRect(); return { x: box.x + box.width/2, y: box.y + box.height/2 } })()")
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point }, deskPage.sessionId)
      }
      const popup = await waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets')
        return targetInfos.find(t => !existingTargets.has(t.targetId) && t.browserContextId === ctxId && t.url === origin + path)
      }, 'popup tab ' + awb)
      const page = await namedPage(ctxId, alias, popup.targetId)
      page.expectedRoute = classifySafeRoute(origin + path)
      setDiag({ activePage: page, substage: 'tab_open' })
      await page.setViewport(width, height)
      await front(page)
      await waitFor(() => page.eval("document.querySelector('.customer-awb-line .mono')?.textContent === " +
        JSON.stringify(awb)), 'customer_shipment_visible')
      await waitFor(() => page.eval("document.querySelectorAll('.customer-msg-assistant').length === 1"), 'single opening message')
      setDiag({ substage: 'layout_check' })
      await assertNoHorizontalOverflow(page, `chat ${awb} ${width}x${height}`)
      setDiag({ substage: 'storage_validation' })
      await assertCleanStorageAndUrl(page, path, secretSentinels)
      await assertNoSecrets(page, 'chat ' + awb)
      return { page, path }
    }
    const resetMinuteWindow = batchId =>
      pool.query(`UPDATE sandbox_desks SET reset_at=clock_timestamp()-interval '1 second' WHERE batch_id=$1`, [batchId])

    async function seedStaff() {
      // Seed staff tenant with 9 eligible cases (STAFF0-8; STAFF7 & STAFF8 share customer_ref for linked STOP)
      // plus 1 ineligible SAMPLE999 conversation, and an unrelated tenant with UNREL0.
      const staffRecords = Array.from({ length: 9 }, (_, i) => ({
        ndrId: 'staff-ndr-' + i,
        awb: 'STAFF' + i,
        reasonCode: 'CUSTOMER_NOT_REACHABLE',
        brand: 'StaffSynthetic',
        status: 'open',
        preferredLanguage: 'en',
        attemptedAt: new Date().toISOString(),
        customer: config.digest('customer', staffTenant, String(i === 8 ? 7 : i)),
      }))
      await inTransaction(pool, async db => {
        await bindTenant(db, { tenant: staffTenant, scope: 'demo' }, staffFp)
        assert.equal(await ingestNdrRecords(db, config, staffTenant, staffRecords), 9)
        await bindTenant(db, { tenant: unrelatedTenant, scope: 'demo' }, unrelatedFp)
        assert.equal(await ingestNdrRecords(db, config, unrelatedTenant, [{
          ndrId: 'unrel-ndr-0',
          awb: 'UNREL0',
          reasonCode: 'CUSTOMER_NOT_REACHABLE',
          brand: 'UnrelatedSynthetic',
          status: 'open',
          preferredLanguage: 'en',
          attemptedAt: new Date().toISOString(),
          customer: config.digest('customer', unrelatedTenant, '0'),
        }]), 1)
      })
      for (const item of staffRecords) {
        fakeTms.shipments.set(item.awb, { awb: item.awb, status: 'ndr', timeline: [], opted_out: false })
        assert.equal(await openDemoConversation(staffStore, { tenant: staffTenant, credentialFingerprint: staffFp }, item.ndrId), 'created')
      }
      fakeTms.shipments.set('UNREL0', { awb: 'UNREL0', status: 'ndr', timeline: [], opted_out: false })
      assert.equal(await openDemoConversation(
        { pool, config, demoCredential: { tenant: unrelatedTenant, apiKey: unrelatedKey }, businessClock: () => fixedNow },
        { tenant: unrelatedTenant, credentialFingerprint: unrelatedFp },
        'unrel-ndr-0',
      ), 'created')

      // Insert ineligible SAMPLE999 shipment & conversation directly to test UI & API denial.
      await pool.query(
        `INSERT INTO ndr_events(tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
         VALUES ($1,'staff-ineligible','SAMPLE999','CUSTOMER_NOT_REACHABLE',clock_timestamp(),'StaffSynthetic','open','en',$2)`,
        [staffTenant, config.digest('customer', staffTenant, 'ineligible')],
      )
      assert.equal(await openDemoConversation(staffStore, { tenant: staffTenant, credentialFingerprint: staffFp }, 'staff-ineligible'), 'created')

      const staffCaseIds = (await pool.query(
        `SELECT n.awb, c.conversation_id AS id FROM conversations c JOIN ndr_events n USING (tenant_id,ndr_id)
         WHERE c.tenant_id=$1 ORDER BY n.awb`, [staffTenant])).rows
      staffIdByAwb = Object.fromEntries(staffCaseIds.map(r => [r.awb, r.id]))
      unrelId = (await pool.query(
        `SELECT conversation_id AS id FROM conversations WHERE tenant_id=$1`, [unrelatedTenant])).rows[0].id

      authorizedOperatorId = await provisionOperator(pool, staffTenant, 'staff.authorized', staffAuthPass)
      authorizedOperatorId2 = await provisionOperator(pool, staffTenant, 'staff.authorized2', staffAuthPass2)
      await provisionOperator(pool, staffTenant, 'staff.unauthorized', staffUnauthPass)
      await provisionOperator(pool, unrelatedTenant, 'unrelated.op', unrelPass)
      app = makeApp()
    }

    await suite('guest', async () => {
      const batch1 = randomUUID()
      const batch2 = randomUUID()
      setDiag({ scenario: 'guest_provision' })
      assert.equal(await provisionDesk(deskStore, batch1, controlKey, fakeTms.request, transport), 'provisioned')
      assert.equal(await provisionDesk(deskStore, batch2, controlKey, fakeTms.request, transport), 'provisioned')
      const ctx1 = await newContext('guest-owner')
      const ctx2 = await newContext('guest-visitor')
      const desk = await namedPage(ctx1, 'operations')
      const otherDesk = await namedPage(ctx2, 'operations')
      await desk.setViewport(1366, 768)
      await otherDesk.setViewport(320, 568)

      setDiag({ scenario: 'guest_login', turn: 0, expected_category: 'landing_page', activePage: desk, activeConversationId: null })
      await navigate(desk, '/')
      await sees(desk, 'Operations console', 'landing_console_link')
      await assertNoHorizontalOverflowAllowVertical(desk, 'landing 1366x768')
      await navigate(desk, '/ops/login')
      await waitFor(() => desk.eval("document.querySelector('.demo-entry .eyebrow')?.textContent === 'Hackathon evaluation'"), 'hackathon_entry')
      await sees(desk, 'TMS sandbox · Use fictional details only.', 'sandbox_notice')
      await assertNoHorizontalOverflowAllowVertical(desk, 'login 1366x768')
      // Double-click guard ensures only 1 POST /api/demo/start.
      await desk.eval(`{ const b = document.querySelector('.demo-entry button'); b.click(); b.click() }`)
      await sees(desk, 'FIXTURE1', 'guest_desk_loaded')
      await sees(desk, 'TMS sandbox', 'guest_desk_banner')
      assert(!await desk.eval("document.body.innerText.includes('Offline verification')"))
      assert.equal(desk.networkEvents.filter(e => e.url.endsWith('/api/demo/start')).length, 1)
      await assertNoHorizontalOverflow(desk, 'guest desk 1366x768')
      await assertCleanStorageAndUrl(desk, '/demo/ops', secretSentinels)
      await assertNoSecrets(desk, 'guest desk')

      // Confirm queue counts & initial overview metrics (6 cases, 0 rescued, 0 RTO).
      setDiag({ scenario: 'guest_overview_metrics', turn: 0, expected_category: 'overview_metrics', activePage: desk })
      await clickButtonByText(desk, 'Overview')
      await sees(desk, 'Total NDR cases', 'overview_total_cases')
      assert.equal(await desk.eval("document.querySelector('.case-breakdown dd').textContent"), '6')
      await clickButtonByText(desk, 'Workspace')

      // Open all 6 customer chat tabs side-by-side and assert single opening message per case.
      setDiag({ scenario: 'guest_open_tabs', turn: 0, expected_category: 'open_customer_tab' })
      const tab1 = await openTab(desk, ctx1, 'FIXTURE1', '/demo/chat/', 390, 844, 6, 'chat-1')
      const tab2 = await openTab(desk, ctx1, 'FIXTURE2', '/demo/chat/', 320, 568, 6, 'chat-2')
      const tab3 = await openTab(desk, ctx1, 'FIXTURE3', '/demo/chat/', 390, 844, 6, 'chat-3')
      const tab4 = await openTab(desk, ctx1, 'FIXTURE4', '/demo/chat/', 320, 568, 6, 'chat-4')
      const tab5 = await openTab(desk, ctx1, 'FIXTURE5', '/demo/chat/', 390, 844, 6, 'chat-5')
      const tab6 = await openTab(desk, ctx1, 'FIXTURE6', '/demo/chat/', 390, 844, 6, 'chat-6')

      // Verify DB also contains exactly 1 message per case after opening all 6 tabs.
      assert.equal((await pool.query(
        `SELECT count(*)::int AS n FROM messages m JOIN sandbox_cases f USING (tenant_id,conversation_id) WHERE f.batch_id=$1`,
        [batch1])).rows[0].n, 6)

      // Prove workspace isolation before performing any shipment mutations.
      setDiag({ scenario: 'profile2_isolation', turn: 0, activePage: otherDesk, controls: {
        own_before: 'pending', foreign_denial: 'pending', own_after: 'pending', owner_after: 'pending',
      } })
      await front(otherDesk)
      await navigate(otherDesk, '/ops/login')
      await waitFor(() => otherDesk.eval("document.querySelector('.demo-entry .eyebrow')?.textContent === 'Hackathon evaluation'"), 'profile2_entry')
      await clickButtonByText(otherDesk, 'Continue as operator')
      const visitorTab = await openTab(otherDesk, ctx2, 'FIXTURE7', '/demo/chat/', 320, 568, 6, 'own-chat')
      await assertNoHorizontalOverflow(otherDesk, 'profile 2 mobile desk')
      assert.deepEqual(await otherDesk.eval("Array.from(document.querySelectorAll('.conv-awb'), el => el.textContent).sort()"),
        ['FIXTURE7', 'FIXTURE8', 'FIXTURE9', 'FIXTURE10', 'FIXTURE11', 'FIXTURE12'].sort())

      const ownerId = conversationIdFromPath(tab1.path)
      const visitorId = conversationIdFromPath(visitorTab.path)
      const ownerCookie = await sessionCookie(ctx1, 'ndr_sandbox')
      const visitorCookie = await sessionCookie(ctx2, 'ndr_sandbox')
      assert(ownerId !== visitorId && ownerCookie !== visitorCookie)
      assert.deepEqual((await pool.query(`SELECT f.conversation_id FROM sandbox_cases f
        JOIN sandbox_desks d USING(tenant_id,batch_id)
        WHERE d.token_digest IS NOT NULL AND f.position=1 AND d.batch_id IN ($1,$2)
        ORDER BY CASE WHEN d.batch_id=$1 THEN 0 ELSE 1 END`, [batch1, batch2])).rows.map(row => row.conversation_id),
      [ownerId, visitorId])

      async function ownGuestChat(page, id, awb, cookie) {
        await front(page)
        await navigate(page, guestChat(id))
        await observed(page, '/api/demo/session', 'GET', 200, 'own_guest_session',
          event => header(event, 'X-Review-Case') === id && sentCookie(page, event, cookie))
        await observed(page, guestHistory, 'GET', 200, 'own_guest_history',
          event => header(event, 'X-Customer-Conversation') === id)
        setDiag({ substage: 'guest_own_chat' })
        await waitFor(() => page.eval(`document.querySelector('.customer-awb-line .mono')?.textContent ===
          ${JSON.stringify(awb)} && !!document.querySelector('.customer-msg-assistant')`), 'own_guest_chat')
      }

      await ownGuestChat(tab1.page, ownerId, 'FIXTURE1', ownerCookie)
      const ownerOpening = await tab1.page.eval("document.querySelector('.customer-msg-assistant .customer-msg-text')?.textContent")
      assert(ownerOpening)
      diag.controls.own_before = 'checking'
      await ownGuestChat(visitorTab.page, visitorId, 'FIXTURE7', visitorCookie)
      assert(await visitorTab.page.eval("!!document.querySelector('#customer-message-input')"))
      diag.controls.own_before = 'passed'
      const shipmentsBefore = fakeTms.getCounts()
      const readState = async () => (await pool.query(`SELECT c.version::text, c.next_message_seq::text,
        (SELECT count(*)::int FROM actions a WHERE a.tenant_id=c.tenant_id AND a.ndr_id=c.ndr_id) AS actions
        FROM conversations c WHERE c.conversation_id=ANY($1::uuid[]) ORDER BY c.conversation_id`, [[ownerId, visitorId]])).rows
      const before = await readState()

      diag.controls.foreign_denial = 'checking'
      const foreign = await namedPage(ctx2, 'foreign-chat')
      await foreign.setViewport(320, 568)
      await front(foreign)
      await guestRejected(foreign, tab1.path, ownerId, visitorCookie, 'profile2_cross_access_denied')
      setDiag({ substage: 'storage_validation' })
      await assertCleanStorageAndUrl(foreign, tab1.path, secretSentinels)
      setDiag({ substage: 'dom_privacy' })
      assert(await foreign.eval('!document.body.textContent.includes(' + JSON.stringify(ownerOpening) +
        ') && !/\\bFIXTURE1\\b/.test(document.body.textContent)'))
      // Probe the bound history and message APIs separately. The denied view makes neither request.
      setDiag({ substage: 'foreign_history' })
      assert.equal(await browserStatus(foreign, '/api/demo/customer/messages', { headers: guestBinding(ownerId) }), 401)
      setDiag({ substage: 'foreign_message' })
      assert.equal(await browserStatus(foreign, '/api/demo/customer/messages', jsonMessage(guestBinding(ownerId))), 401)
      setDiag({ substage: 'unchanged_state' })
      assert.deepEqual(await readState(), before)
      assert.deepEqual(fakeTms.getCounts(), shipmentsBefore)
      diag.controls.foreign_denial = 'passed'

      diag.controls.own_after = 'checking'
      await ownGuestChat(visitorTab.page, visitorId, 'FIXTURE7', visitorCookie)
      assert(await visitorTab.page.eval("!!document.querySelector('#customer-message-input')"))
      diag.controls.own_after = 'passed'
      diag.controls.owner_after = 'checking'
      await ownGuestChat(tab1.page, ownerId, 'FIXTURE1', ownerCookie)
      assert(await tab1.page.eval("!!document.querySelector('#customer-message-input')"))
      diag.controls.owner_after = 'passed'
      await metrics(otherDesk, '/api/demo/ops/metrics', { total_cases: 6, provisionally_rescued_cases: 0 },
        caseBinding(visitorId))

      // =========================================================================
      // B. Connected business workflows
      // =========================================================================
      // Case 1: Typing delay, English reschedule & correction before confirmation, no promises.
      setDiag({ scenario: 'case1_typing_delay', turn: 1, expected_category: 'typing_indicator', activePage: tab1.page, activeConversationId: conversationIdFromPath(tab1.path) })
      const sentAt = Date.now()
      await sendChat(tab1.page, 'Why was my delivery unsuccessful?')
      await sees(tab1.page, 'Typing', 'typing_indicator')
      assert(!await tab1.page.eval("document.body.innerText.includes('couldn’t reach you')"))
      await sees(tab1.page, 'couldn’t reach you', 'failure_explanation')
      assert(Date.now() - sentAt >= 2000, 'Expected customer typing delay >= 2000ms')

      setDiag({ scenario: 'case1_reattempt', turn: 1, activeConversationId: conversationIdFromPath(tab1.path) })
      await sendAndSeeReply(tab1, 'Monday morning', 'Monday, 28 December', { turn: 2, category: 'reattempt_prompt' })
      await sendAndSeeReply(tab1, 'Monday evening', 'confirm 2026-12-28 evening', { turn: 3, category: 'reattempt_corrected_prompt' })
      await sendAndSeeReply(tab1, 'Where is my parcel, give me a refund, discount, or free delivery', 'seller', { turn: 4, category: 'commercial_deflection' })
      const promiseText = await tab1.page.eval("Array.from(document.querySelectorAll('.customer-msg-assistant .customer-msg-text')).at(-1)?.textContent || ''")
      assert(!/\b(refund approved|we(?:'| wi)ll refund|discount applied|free delivery guaranteed)\b/i.test(promiseText))
      await sendAndSeeReply(tab1, 'Yes', 'confirm 2026-12-28 evening', { turn: 5, category: 'reattempt_restatement' })
      assert.equal(fakeTms.posts.length, 0, 'No TMS mutation before explicit confirmation')
      await sendAndSeeReply(tab1, 'Yes, Monday evening', 'booked', { turn: 6, category: 'reattempt_booked' })
      assert.deepEqual(fakeTms.posts.map(p => `${p.awb}/${p.action}`), ['FIXTURE1/reattempt'])

      // Refresh restores booked conversation without access tokens or duplicates.
      await ownGuestChat(tab1.page, ownerId, 'FIXTURE1', ownerCookie)
      await sees(tab1.page, 'booked', 'reattempt_booked_restored')
      await assertCleanStorageAndUrl(tab1.page, tab1.path, secretSentinels)

      // Case 2: Hindi incremental address correction, invalid PIN -> valid PIN, field preservation.
      setDiag({ scenario: 'case2_hindi_address', turn: 0, activePage: tab2.page, activeConversationId: conversationIdFromPath(tab2.path) })
      await resetMinuteWindow(batch1)
      await sendAndSeeReply(tab2, 'मेरा पता गलत है।', 'घर और गली?', { turn: 1, category: 'address_prompt_line' })
      await sendAndSeeReply(tab2, 'House 42, Example Street, Example Nagar', 'लैंडमार्क?', { turn: 2, category: 'address_prompt_landmark' })
      await sendAndSeeReply(tab2, 'Near Example Library', 'शहर?', { turn: 3, category: 'address_prompt_city' })
      await sendAndSeeReply(tab2, '110001', 'शहर?', { turn: 4, category: 'address_prompt_city_after_pin' })
      await sendAndSeeReply(tab2, 'Chennai', 'दूसरा पिन भेजें।', { turn: 5, category: 'address_pin_rejected' })
      await sendAndSeeReply(tab2, 'Line: 12 Synthetic Lane; Landmark: Test Gate', 'पिन?', { turn: 6, category: 'address_prompt_pin' })
      await sendAndSeeReply(tab2, '600010', 'पुष्टि #', { turn: 7, category: 'address_confirmation_preview' })
      const hiPreview = await tab2.page.eval("Array.from(document.querySelectorAll('.customer-msg-assistant .customer-msg-text')).at(-1)?.textContent || ''")
      assert.match(hiPreview, /12 Synthetic Lane.*Test Gate.*Chennai.*600010/s)
      const hiMarker = hiPreview.match(/पुष्टि #\d+/u)?.[0]
      assert(hiMarker)
      await sendAndSeeReply(tab2, hiMarker, 'पता बदल गया', { turn: 8, category: 'address_updated_receipt' })
      assert(fakeTms.pinChecks.includes('110001') && fakeTms.pinChecks.includes('600010'))
      assert.deepEqual(fakeTms.shipments.get('FIXTURE2').address, {
        line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010',
      })

      // Case 3: Tamil COD -> explicit language switch to English -> prepaid confirmation.
      setDiag({ scenario: 'case3_tamil_prepaid_switch_en', turn: 0, activePage: tab3.page, activeConversationId: conversationIdFromPath(tab3.path) })
      await resetMinuteWindow(batch1)
      await sendAndSeeReply(tab3, 'முன்பணமாக மாற்றுங்கள்', 'முன்பணத்தை உறுதி செய் #1', { turn: 1, category: 'prepaid_prompt_ta' })
      await sendAndSeeReply(tab3, 'Please continue in English.', 'Confirm prepaid #1', { turn: 2, category: 'prepaid_prompt_en' })
      await sendAndSeeReply(tab3, 'Confirm prepaid #1', 'sent the payment link', { turn: 3, category: 'prepaid_done_en' })
      assert.match(await tab3.page.eval("Array.from(document.querySelectorAll('.customer-msg-assistant .customer-msg-text')).at(-1)?.textContent || ''"), /pending/i)

      // Case 4: Hinglish deferred delivery with lost successful TMS response -> reconciled once.
      setDiag({ scenario: 'case4_hinglish_lost_response', turn: 0, activePage: tab4.page, activeConversationId: conversationIdFromPath(tab4.path) })
      await sendAndSeeReply(tab4, 'Tuesday morning', 'haan 2026-12-29 subah', { turn: 1, category: 'reattempt_prompt_hinglish' })
      await sendAndSeeReply(tab4, 'haan 2026-12-29 subah', 'book ho gayi hai', { turn: 2, category: 'reattempt_booked_hinglish' })
      assert.equal(fakeTms.posts.filter(p => p.awb === 'FIXTURE4' && p.action === 'reattempt').length, 1)
      assert.equal(fakeTms.shipments.get('FIXTURE4').timeline.filter(e => e.event === 'reattempt_scheduled').length, 1)

      // Case 5: Order dispute, household clarification, and confirmed RTO.
      setDiag({ scenario: 'case5_dispute_rto', turn: 0, activePage: tab5.page, activeConversationId: conversationIdFromPath(tab5.path) })
      await resetMinuteWindow(batch1)
      await sendAndSeeReply(tab5, 'I never ordered this product.', 'household', { turn: 1, category: 'dispute_clarify' })
      await sendAndSeeReply(tab5, 'No, nobody in my family ordered it either.', 'Confirm return #1', { turn: 2, category: 'rto_prompt' })
      assert.equal(fakeTms.posts.filter(p => p.awb === 'FIXTURE5' && p.action === 'rto').length, 0)
      await sendAndSeeReply(tab5, 'Confirm return #1', 'confirmed the return', { turn: 3, category: 'rto_done' })
      assert.equal(fakeTms.posts.filter(p => p.awb === 'FIXTURE5' && p.action === 'rto').length, 1)

      // Rapid operator switching with zero stale content leakage.
      setDiag({ scenario: 'guest_operator_switching', turn: 0, activePage: desk, activeConversationId: null })
      await selectCase(desk, 'FIXTURE2')
      await sees(desk, 'पता बदल गया', 'ops_case2_receipt')
      assert(!await desk.eval("document.body.innerText.includes('sent the payment link')"))
      await selectCase(desk, 'FIXTURE3')
      await sees(desk, 'sent the payment link', 'ops_case3_receipt')
      assert(!await desk.eval("document.body.innerText.includes('पता बदल गया')"))
      await selectCase(desk, 'FIXTURE1')
      await sees(desk, 'booked', 'ops_case1_receipt')

      // Case 6: Human takeover, side-by-side sync, STOP during human takeover, suppression.
      setDiag({ scenario: 'case6_takeover_stop', turn: 0, activePage: desk, activeConversationId: conversationIdFromPath(tab6.path) })
      await selectCase(desk, 'FIXTURE6')
      await clickButtonByText(desk, 'Take over')
      await sees(desk, 'You now own this conversation', 'takeover_confirmed')
      await setInputValue(desk, '#ops-reply-input', 'How can I help with your delivery?')
      await clickButtonByText(desk, 'Send reply')
      await sees(desk, 'How can I help with your delivery?', 'ops_reply_visible')
      await front(tab6.page)
      await sees(tab6.page, 'How can I help with your delivery?', 'customer_sees_ops_reply')
      await sendChat(tab6.page, 'Thanks, please keep me posted.')
      await front(desk)
      await sees(desk, 'Thanks, please keep me posted.', 'ops_sees_customer_reply')
      await sendChat(tab6.page, 'STOP: no more messages')
      await sees(tab6.page, 'Messages stopped', 'customer_stopped')
      await front(desk)
      await sees(desk, 'Suppressed after customer STOP', 'ops_suppressed')
      assert.equal(await desk.eval("document.querySelector('#ops-reply-input') === null"), true)
      assert.equal(await desk.eval("document.querySelector('a.review-chat') === null"), true)
      assert.equal(fakeTms.posts.filter(p => p.awb === 'FIXTURE6' && p.action === 'opt-out').length, 1)
      assert.equal((await pool.query(
        `SELECT count(*)::int AS n FROM scheduled_jobs j JOIN sandbox_cases f USING (tenant_id,conversation_id)
         WHERE f.batch_id=$1 AND f.position=6 AND j.state IN ('pending','leased')`, [batch1])).rows[0].n, 0)

      // Verify metrics & authoritative read-back via verifyDesk().
      setDiag({ scenario: 'guest_metrics_verify', turn: 0, expected_category: 'metrics_and_verify', activePage: desk, activeConversationId: null })
      await metrics(desk, '/api/demo/ops/metrics', {
        total_cases: 6, provisionally_rescued_cases: 3, confirmed_rto_cases: 1,
      }, caseBinding(ownerId))
      assert.equal(await verifyDesk(deskStore, batch1, fakeTms.request, transport), 'verified')

      // Mobile & desktop overflow checks on guest desk.
      setDiag({ scenario: 'guest_responsive_layout', turn: 0, expected_category: 'no_overflow', activePage: desk })
      for (const [w, h] of [[320, 568], [390, 844], [1920, 1080]]) {
        await desk.setViewport(w, h)
        await assertNoHorizontalOverflow(desk, `guest desk ${w}x${h}`)
      }
      await desk.setViewport(1366, 768)

      // End revokes already-open tabs and rejects the original credential replay.
      setDiag({ scenario: 'batch1_end_revoke', turn: 0, expected_category: 'review_ended', activePage: desk })
      await front(desk)
      await navigate(desk, '/demo/ops')
      const replayHeaders = { Cookie: ownerCookie, ...guestBinding(ownerId) }
      assert.equal((await fetch(origin + '/api/demo/session', { headers: replayHeaders })).status, 200)
      await waitFor(() => desk.eval("!!document.querySelector('.demo-bar button:not(:disabled)')"), 'end_review_ready')
      const openTabs = [tab1.page, tab2.page]
      const checkpoints = openTabs.map(page => page.networkEvents.length)
      const endSince = desk.networkEvents.length
      await clickButtonByText(desk, 'End review')
      await observed(desk, '/api/demo/end', 'POST', 204, 'end_confirmed', () => true, endSince)
      await waitFor(() => desk.eval("location.pathname === '/ops/login' && !!document.querySelector('.demo-entry button')"), 'signed_out_login_entry')
      assert.equal(await browserStatus(desk, '/api/demo/session'), 401)
      assert.equal((await fetch(origin + '/api/demo/session', { headers: replayHeaders })).status, 401)
      assert.equal((await fetch(origin + '/api/demo/customer/messages',
        jsonMessage({ ...replayHeaders, Origin: origin }))).status, 401)
      for (const [index, page] of openTabs.entries()) {
        await front(page)
        await observed(page, '/api/demo/session', 'GET', 401, 'ended_open_tab_session', () => true, checkpoints[index])
        await guestRejectionUi(page, 'ended_open_tab')
      }
      await ownGuestChat(visitorTab.page, visitorId, 'FIXTURE7', visitorCookie)
      const { rows: [ended] } = await pool.query(
        `SELECT d.ended_at IS NOT NULL AS ended, count(s.revoked_at)::int AS revoked
         FROM sandbox_desks d JOIN sandbox_cases f USING(tenant_id,batch_id)
         JOIN browser_customer_sessions s USING(tenant_id,conversation_id)
         WHERE d.batch_id=$1 GROUP BY d.ended_at`, [batch1],
      )
      assert.deepEqual(ended, { ended: true, revoked: 6 })

      // Expiry is independently observed on the second live workspace.
      setDiag({ scenario: 'batch2_expiry_retire', turn: 0, expected_category: 'workspace_expired', activePage: otherDesk })
      await pool.query(`UPDATE sandbox_desks SET expires_at=clock_timestamp()-interval '1 second' WHERE batch_id=$1`, [batch2])
      await guestRejected(otherDesk, '/demo/ops', null, visitorCookie, 'expired_desk_session')
      await guestRejected(visitorTab.page, visitorTab.path, visitorId, visitorCookie, 'expired_chat_session')
      assert.equal(await retireExpiredDesk(deskStore), true)
      assert.equal(await retireExpiredDesk(deskStore), true)
      assert.equal(await retireExpiredDesk(deskStore), false)
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM sandbox_desks
        WHERE batch_id=ANY($1::uuid[]) AND retired_at IS NOT NULL`, [[batch1, batch2]])).rows[0].n, 2)
      assert.equal(await browserStatus(otherDesk, '/api/demo/session'), 401)
      const restartSince = otherDesk.networkEvents.length
      await clickButtonByText(otherDesk, 'Continue as operator')
      await observed(otherDesk, '/api/demo/start', 'POST', 503, 'retired_inventory_not_reused', () => true, restartSince)
      assert(await otherDesk.eval("!document.querySelector('.ops-shell')"))
      setDiag({ scenario: 'guest_provider_counts', activePage: otherDesk })
      assert.deepEqual(fakeTms.pinChecks, ['110001', '600010', '600010'])
      assert.equal(fakeTms.getCounts().fixture_posts, 12)
      assert.equal(fakeTms.getCounts().ndr_gets, 48) // Provisioning and assignment each verify both keys.
      assert.deepEqual(fakeTms.posts.map(p => p.action), ['reattempt', 'address', 'payment-mode', 'reattempt', 'rto', 'opt-out'])
    }, [
      'guest_provision', 'guest_login', 'guest_overview_metrics',
      'guest_open_tabs', 'profile2_isolation', 'case1_typing_delay',
      'case1_reattempt', 'case2_hindi_address', 'case3_tamil_prepaid_switch_en',
      'case4_hinglish_lost_response', 'case5_dispute_rto', 'guest_operator_switching',
      'case6_takeover_stop', 'guest_metrics_verify', 'guest_responsive_layout',
      'batch1_end_revoke', 'batch2_expiry_retire', 'guest_provider_counts',
    ])

    async function signIn(page, username, password, status = 200) {
      await front(page)
      await navigate(page, '/ops/login')
      setDiag({ substage: 'staff_login' })
      await waitFor(() => page.eval("!!document.querySelector('#ops-username')"), 'login_form')
      const since = page.networkEvents.length
      await setInputValue(page, '#ops-username', username)
      await setInputValue(page, '#ops-password', password)
      await clickSelector(page, '.login-form button[type="submit"]')
      await observed(page, '/api/ops/auth/login', 'POST', status, 'operator_login_response', () => true, since)
      if (status === 401) {
        await sees(page, 'Invalid username or password.', 'invalid_credentials_notice')
        assert.equal(await browserStatus(page, '/api/ops/auth/session'), 401)
        return
      }
      setDiag({ substage: 'staff_login' })
      await waitFor(() => page.eval("location.pathname === '/ops' && !!document.querySelector('.ops-shell')"), 'operator_desk')
      assert.equal(await browserStatus(page, '/api/ops/auth/session'), 200)
      const cookie = await sessionCookie(page.contextId, 'ndr_operator')
      setDiag({ substage: 'storage_validation' })
      await assertCleanStorageAndUrl(page, '/ops', secretSentinels)
      await assertNoSecrets(page, 'operator desk')
      return cookie
    }

    async function signOut(page) {
      await front(page)
      setDiag({ substage: 'staff_logout' })
      const since = page.networkEvents.length
      await clickButtonByText(page, 'Sign out')
      await observed(page, '/api/ops/auth/logout', 'POST', 204, 'operator_logout_response', () => true, since)
      setDiag({ substage: 'staff_logout' })
      await waitFor(() => page.eval("location.pathname === '/ops/login' && !!document.querySelector('#ops-username')"),
        'operator_login_after_logout')
      assert.equal(await browserStatus(page, '/api/ops/auth/session'), 401)
    }

    const seeded = await suite('staff_setup', seedStaff)
    if (!seeded) {
      for (const name of ['staff_unauthorized', 'staff_authorized', 'staff_two_operators', 'staff_expiry', 'unrelated_operator'])
        blocked(name, 'staff_setup')
    } else {
      const unauthorized = await suite('staff_unauthorized', async () => {
        const ctx = await newContext('staff-without-chat')
        const desk = await namedPage(ctx, 'operations')
        await desk.setViewport(1366, 768)
        await signIn(desk, 'staff.unauthorized', 'Synthetic-invalid-password', 401)
        await signIn(desk, 'staff.unauthorized', staffUnauthPass)
        await navigate(desk, staffCase(staffIdByAwb.STAFF6))
        await waitFor(() => desk.eval("document.querySelector('.chat-awb')?.textContent === 'STAFF6'"), 'staff_case_visible')
        assert(await desk.eval("!document.querySelector('a.review-chat')"))
        assert.equal(await browserStatus(desk, '/api/demo/session'), 401)
        assert.equal(await browserStatus(desk, '/api/ops/sandbox-chat/messages',
          { headers: caseBinding(staffIdByAwb.STAFF6) }), 401)
        const denied = await namedPage(ctx, 'denied-chat')
        await staffRejected(denied, staffIdByAwb.STAFF6, 'staff_chat_denied')
        assert.equal(await browserStatus(desk, '/api/ops/auth/session'), 200)
        await signOut(desk)
      })

      if (!unauthorized) blocked('staff_authorized', 'staff_unauthorized')
      else await suite('staff_authorized', async () => {
        const ctx = await newContext('staff-with-chat')
        const desk = await namedPage(ctx, 'operations')
        await desk.setViewport(1366, 768)
        const cookie = await signIn(desk, 'staff.authorized', staffAuthPass)
        await waitFor(() => desk.eval("document.querySelectorAll('.conv-awb').length === 10"), 'staff_case_list')
        for (const [w, h] of [[320, 568], [390, 844], [1366, 768]]) {
          await desk.setViewport(w, h)
          await assertNoHorizontalOverflow(desk, 'staff desk')
        }
        assert.deepEqual(await desk.eval("Array.from(document.querySelectorAll('.conv-awb'), el => el.textContent).sort()"),
          Object.keys(staffIdByAwb).sort())
        await metrics(desk, '/api/ops/metrics', { total_cases: 10 })
        assert.equal(await browserStatus(desk, '/api/demo/session'), 401)
        assert.equal(await browserStatus(desk, '/api/customer/auth/session'), 401)

        setDiag({ scenario: 'staff_eligibility_and_tenant', activePage: desk })
        assert.equal(await browserStatus(desk, '/api/ops/conversations/' + unrelId), 404)
        const rejected = await namedPage(ctx, 'denied-chat')
        await staffRejected(rejected, unrelId, 'foreign_staff_case_denied', cookie)
        await navigate(desk, staffCase(staffIdByAwb.SAMPLE999))
        await waitFor(() => desk.eval("document.querySelector('.chat-awb')?.textContent === 'SAMPLE999'"), 'ineligible_ops_case_visible')
        assert(await desk.eval("!document.querySelector('a.review-chat')"))
        await staffRejected(rejected, staffIdByAwb.SAMPLE999, 'ineligible_staff_case_denied', cookie)

        setDiag({ scenario: 'staff_reattempt_stop_linked', activePage: desk })
        await navigate(desk, '/ops')
        const staffTab6 = await openTab(desk, ctx, 'STAFF6', '/ops/sandbox-chat/', 390, 844, 10, 'seventh-chat')
        const staffTab8 = await openTab(desk, ctx, 'STAFF8', '/ops/sandbox-chat/', 320, 568, 10, 'ninth-chat')
        const staffTab0 = await openTab(desk, ctx, 'STAFF0', '/ops/sandbox-chat/', 1366, 768, 10, 'logout-control')
        assert.equal(conversationIdFromPath(staffTab6.path), staffIdByAwb.STAFF6)
        assert.equal(conversationIdFromPath(staffTab8.path), staffIdByAwb.STAFF8)
        const linked = await openTab(desk, ctx, 'STAFF7', '/ops/sandbox-chat/', 390, 844, 10, 'linked-chat')
        const priorPosts = fakeTms.posts.length
        await sendAndSeeReply(staffTab6, 'Monday morning', 'confirm 2026-12-28 morning', { turn: 1, category: 'staff_reattempt_prompt' })
        assert.equal(fakeTms.posts.length, priorPosts)
        await sendAndSeeReply(staffTab6, 'Yes, Monday morning', 'booked', { turn: 2, category: 'staff_reattempt_booked' })
        assert(!await staffTab8.page.eval("document.body.innerText.includes('booked')"))

        setDiag({ scenario: 'staff_linked_stop', turn: 1, expected_category: 'staff_linked_stop', activePage: staffTab8.page, activeConversationId: staffIdByAwb.STAFF8 })
        await sendChat(staffTab8.page, 'STOP: no further messages')
        await sees(staffTab8.page, getCustomerCopy('en').stopScreenTitle, 'staff_stopped')
        // Request-linked opt-out dispatches the originating shipment. The
        // related shipment is suppressed locally and retains its durable queue item.
        await staffRejected(linked.page, staffIdByAwb.STAFF7, 'linked_staff_case_suppressed', cookie)
        assert.deepEqual((await pool.query(`SELECT n.awb, a.state, c.close_reason
          FROM actions a JOIN ndr_events n USING(tenant_id,ndr_id)
          JOIN conversations c USING(tenant_id,ndr_id)
          WHERE a.tenant_id=$1 AND a.kind='opt_out' ORDER BY n.awb`, [staffTenant])).rows, [
          { awb: 'STAFF7', state: 'pending', close_reason: 'stop' },
          { awb: 'STAFF8', state: 'succeeded', close_reason: 'stop' },
        ])
        assert.deepEqual(fakeTms.posts.slice(priorPosts).map(p => [p.awb, p.action]),
          [['STAFF6', 'reattempt'], ['STAFF8', 'opt-out']])
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM browser_customer_sessions WHERE tenant_id=$1', [staffTenant])).rows[0].n, 0)
        await metrics(desk, '/api/ops/metrics', { total_cases: 10, provisionally_rescued_cases: 1, confirmed_rto_cases: 0 })

        setDiag({ scenario: 'staff_logout_revoke', activePage: staffTab0.page })
        const liveTab = staffTab0.page
        const since = liveTab.networkEvents.length
        liveTab.expectedRoute = 'page_ops_login'
        await signOut(desk)
        await front(liveTab)
        await observed(liveTab, '/api/ops/auth/session', 'GET', 401, 'staff_logout_broadcast', () => true, since)
        await waitFor(() => liveTab.eval("location.pathname === '/ops/login' && !!document.querySelector('#ops-username')"),
          'open_staff_tab_returns_to_login')
        assert(await liveTab.eval(noConversationUi))
        assert.equal((await fetch(origin + '/api/ops/sandbox-chat/messages', {
          headers: { Cookie: cookie, ...caseBinding(staffIdByAwb.STAFF0) },
        })).status, 401)
        await staffRejected(await namedPage(ctx, 'signed-out-chat'), staffIdByAwb.STAFF0, 'signed_out_staff_chat_denied')
      }, ['staff_authorized', 'staff_eligibility_and_tenant', 'staff_reattempt_stop_linked', 'staff_linked_stop', 'staff_logout_revoke'])

      await suite('staff_two_operators', async () => {
        const ctx1 = await newContext('staff-two-op-1')
        const ctx2 = await newContext('staff-two-op-2')
        const desk1 = await namedPage(ctx1, 'op1-desk')
        const desk2 = await namedPage(ctx2, 'op2-desk')
        await desk1.setViewport(1366, 768)
        await desk2.setViewport(1366, 768)
        let cookie1 = await signIn(desk1, 'staff.authorized', staffAuthPass)
        let cookie2 = await signIn(desk2, 'staff.authorized2', staffAuthPass2)
        const id = staffIdByAwb.STAFF2
        const tab1 = await openTab(desk1, ctx1, 'STAFF2', '/ops/sandbox-chat/', 390, 844, 10, 'op1-chat')
        const tab2 = await openTab(desk2, ctx2, 'STAFF2', '/ops/sandbox-chat/', 390, 844, 10, 'op2-chat')
        assert.equal(conversationIdFromPath(tab1.path), id)
        assert.equal(conversationIdFromPath(tab2.path), id)
        // Logout in profile 2 revokes only profile 2's session.
        await signOut(desk2)
        assert.equal((await fetch(origin + '/api/ops/sandbox-chat/messages', {
          headers: { Cookie: cookie2, ...caseBinding(id) },
        })).status, 401)
        await staffRejected(await namedPage(ctx2, 'op2-after-logout'), id, 'op2_logged_out_denied')
        assert.equal(await browserStatus(tab1.page, '/api/ops/sandbox-chat/messages', { headers: caseBinding(id) }), 200)
        // Re-login in profile 2 restores shared history.
        cookie2 = await signIn(desk2, 'staff.authorized2', staffAuthPass2)
        const tab2b = await openTab(desk2, ctx2, 'STAFF2', '/ops/sandbox-chat/', 390, 844, 10, 'op2-chat-relogin')
        assert.equal(conversationIdFromPath(tab2b.path), id)
        // Operator 1 claims takeover; operator 2 cannot take over or send human replies.
        await selectCase(desk1, 'STAFF2', 10)
        await clickButtonByText(desk1, 'Take over')
        await sees(desk1, 'You now own this conversation', 'op1_takeover_confirmed')
        const op1Version = (await (await fetch(origin + '/api/ops/conversations/' + id, {
          headers: { Cookie: cookie1 },
        })).json()).conversation.version
        assert.equal((await fetch(origin + '/api/ops/conversations/' + id + '/takeover', {
          method: 'POST', headers: { Cookie: cookie2, Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expected_version: op1Version }),
        })).status, 409)
        assert.equal((await fetch(origin + '/api/ops/conversations/' + id + '/messages', {
          method: 'POST', headers: { Cookie: cookie2, Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'template', template_id: 'checking_status', language: 'en', expected_version: op1Version }),
        })).status, 403)
        const replyText = 'Operator one is checking your shipment.'
        await setInputValue(desk1, '#ops-reply-input', replyText)
        await clickButtonByText(desk1, 'Send reply')
        await sees(desk1, replyText, 'op1_reply_visible')
        await front(tab2b.page)
        await sees(tab2b.page, replyText, 'op2_chat_sees_op1_reply')
        // Operator 2 replies as customer; operator 1's desk sees it.
        const custText = 'Thank you, please confirm the slot.'
        await sendChat(tab2b.page, custText)
        await front(desk1)
        await sees(desk1, custText, 'op1_desk_sees_customer_reply')
        // Operator 1 signs out and back in; conversation history and ownership remain intact.
        await signOut(desk1)
        assert.equal((await fetch(origin + '/api/ops/sandbox-chat/messages', {
          headers: { Cookie: cookie1, ...caseBinding(id) },
        })).status, 401)
        await staffRejected(await namedPage(ctx1, 'op1-after-logout'), id, 'op1_logged_out_denied')
        cookie1 = await signIn(desk1, 'staff.authorized', staffAuthPass)
        await selectCase(desk1, 'STAFF2', 10)
        await sees(desk1, replyText, 'op1_history_preserved')
        await sees(desk1, custText, 'op1_customer_reply_preserved')
        await signOut(desk1)
        await signOut(desk2)
      })

      // This uses its own session and untouched case even if the staff mutation workflow fails.
      await suite('staff_expiry', async () => {
        const ctx = await newContext('staff-expiring')
        const desk = await namedPage(ctx, 'operations')
        const cookie = await signIn(desk, 'staff.authorized', staffAuthPass)
        const id = staffIdByAwb.STAFF1
        const page = await namedPage(ctx, 'expiring-chat')
        await navigate(page, staffChat(id))
        await observed(page, staffHistory, 'GET', 200, 'staff_before_expiry',
          event => header(event, 'X-Customer-Conversation') === id && sentCookie(page, event, cookie))
        await waitFor(() => page.eval("document.querySelector('.customer-awb-line .mono')?.textContent === 'STAFF1' && !!document.querySelector('#customer-message-input')"),
          'live_staff_chat')
        assert.equal((await pool.query(`UPDATE browser_operator_sessions
          SET expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1`,
        [config.digest('browser-operator', cookie.slice('ndr_operator='.length))])).rowCount, 1)
        await staffRejected(page, id, 'expired_staff_chat', cookie)
        assert.equal(await browserStatus(page, '/api/ops/sandbox-chat/messages', jsonMessage(caseBinding(id))), 401)
      })

      await suite('unrelated_operator', async () => {
        const ctx = await newContext('other-tenant-staff')
        const desk = await namedPage(ctx, 'operations')
        await signIn(desk, 'unrelated.op', unrelPass)
        await waitFor(() => desk.eval("document.querySelector('.conv-awb')?.textContent === 'UNREL0'"), 'unrelated_case_visible')
        assert.deepEqual(await desk.eval("Array.from(document.querySelectorAll('.conv-awb'), el => el.textContent)"), ['UNREL0'])
        await metrics(desk, '/api/ops/metrics', { total_cases: 1 })
        assert.equal(await browserStatus(desk, '/api/ops/conversations/' + staffIdByAwb.STAFF0), 404)
        await signOut(desk)
      })
    }
  } catch (error) {
    failures.push(await collectSafeDiagnostics(error))
    for (const name of ['guest', 'staff_setup', 'staff_unauthorized', 'staff_authorized', 'staff_two_operators', 'staff_expiry', 'unrelated_operator']) {
      if (!(name in results)) results[name] = 'blocked'
    }
  } finally {
    globalThis.fetch = originalFetch
    const cleanup = async (scenario, run) => {
      try { await run() }
      catch { failures.push({ scenario, error_category: 'cleanup' }) }
    }
    await cleanup('browser_process', async () => {
      cdp?.close()
      if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return
      const exited = new Promise(resolve => chrome.once('exit', () => resolve(true)))
      chrome.kill('SIGTERM')
      if (!await Promise.race([exited, delay(1000, false)])) {
        chrome.kill('SIGKILL')
        if (!await Promise.race([exited, delay(1000, false)])) throw Error('Chromium did not exit')
      }
    })
    await cleanup('http_server', async () => {
      if (!server) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections?.()
      })
    })
    await cleanup('browser_profile', async () => {
      if (profile) await rm(profile, { recursive: true, force: true })
    })
    await cleanup('database_schema', async () => {
      try {
        if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
      } finally {
        await pool.end()
      }
    })
  }
  const ok = failures.length === 0 && Object.values(results).every(status => status === 'passed')
  console.log(JSON.stringify({ ok, suites: results, failures, provider_counts: fakeTms.getCounts() }))
  if (!ok) process.exitCode = 1
}

verify().catch(error => {
  console.error(JSON.stringify({
    ok: false,
    scenario: 'setup_or_cleanup',
    substage: 'setup',
    error_category: 'unexpected',
    error_name: classifyErrorName(error),
    error_location: extractSafeLocation(error),
    cdp_error_category: classifyCdpError(error),
  }))
  process.exitCode = 1
})
