// Run after npm run build. Synthetic responses only, no database or operator credentials.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const sizes = [[320, 568], [390, 844], [768, 1024], [960, 900], [1024, 768], [1280, 800], [1440, 900], [1920, 1080]]
const id = 'c4200000-0000-4000-8000-000000000001'

function fixtures(id, language) {
  const now = Date.now()
  const stamp = minutes => new Date(now - minutes * 60000).toISOString()
  const items = ['River & Co.', 'Mint Studio', 'Paper House', 'Terrain', 'Kite Supply', 'Fable'].map((brand, i) => ({
    brand, conversation_id: id.slice(0, -1) + (i + 1), awb: 'AWBDEMO00' + (i + 1),
    language: ['en', 'hi', 'ta', 'hinglish', 'en', 'en'][i],
    state: ['open', 'needs_review', 'collecting', 'awaiting_confirmation', 'open', 'resolved'][i],
    reason_code: ['CUSTOMER_NOT_REACHABLE', 'ADDRESS_ISSUE', 'COD_NOT_READY', 'FUTURE_DELIVERY_REQUESTED', 'ADDRESS_ISSUE', 'CUSTOMER_REFUSED'][i],
    owner_kind: i === 0 ? 'assigned_human' : i === 1 ? 'unassigned_human' : 'bot',
    owned_by_me: i === 0, needs_review: i === 1, attempted_at: stamp(43), last_activity_at: stamp(2 + i * 6),
    version: '4',
  }))
  const messages = [
    ['assistant', 'We couldn’t reach you for your delivery today. Would you like us to try again?'],
    ['customer', 'Yes, could someone help me pick a time?'],
    ['human', 'Of course. Would a morning or evening delivery work better for you?'],
    ['customer', { hi: 'कल सुबह ठीक रहेगा।', ta: 'நாளை காலை வசதியாக இருக்கும்.', hinglish: 'Kal subah theek rahega.' }[language] || 'Tomorrow morning would work well.'],
    ['human', 'Thanks. I’ll check the available delivery slots for you.'],
  ].map(([sender, text], i) => ({ sender, text, sequence: String(i + 1), created_at: stamp(10 - i * 2), retention: 'available' }))
  const page = { has_more: false, has_older: false, oldest_seq: '1', newest_seq: '5' }
  const metrics = {
    cohort: 'demo_all_time', as_of: stamp(0), total_cases: 148, contacted_cases: 125,
    resolved_cases: 95, confirmed_rto_cases: 16, provisionally_rescued_cases: 79, pending_cases: 41,
    provisional_rescue_rate: { numerator: 78, denominator: 125, percentage: 62.4 },
    median_resolution: { seconds: 2448, sample_size: 94 },
    outreach_30m: { numerator: 108, denominator: 135, percentage: 80, eligible_cases: 138, within_window_unopened_cases: 3 },
  }
  window.fetch = async url => {
    const path = url.split('?')[0]
    if (window.expired && path.startsWith('/api/ops/')) return new Response('', { status: 401 })
    if (path === '/api/ops/auth/session') return Response.json({ tenant_id: 'demo', operator_id: id })
    if (path === '/api/ops/metrics') return Response.json(metrics, { status: window.failMetrics ? 503 : 200 })
    if (path === '/api/ops/conversations') return Response.json({
      conversations: items, has_more: false, next_cursor: null, brands: items.map(i => i.brand),
      queue_counts: { all: 6, needs_review: 1, unassigned_handoffs: 1, mine: 1, waiting_customer: 2, resolved: 1, suppressed: 0 },
    })
    if (path === '/api/customer/messages') return Response.json({
      ...page, messages, conversation_id: id, shipment: { awb: items[0].awb }, language, state: 'open', support: 'human', can_send: true,
    })
    if (path.endsWith('/messages')) return Response.json({ ...page, messages: messages.map(m => ({
      ...m, actor: m.sender, actor_label: { human: 'Operator', assistant: 'Assistant', customer: 'Customer' }[m.sender],
    })) })
    const selected = items.find(item => path.includes(item.conversation_id))
    if (path.endsWith('/timeline')) return Response.json({
      events: selected === items[2] ? [] : [{ event_id: '1', summary: 'Audit ' + selected.awb, actor_label: 'System', created_at: stamp(3) }],
      newest_event_id: '1',
    })
    if (selected === items[1]) await new Promise(resolve => { window.releaseDetail = resolve })
    if (selected === items[3]) return Response.json({}, { status: 503 })
    if (selected === items[4]) return Response.json({ conversation: null })
    if (selected) return Response.json({ conversation: {
      ...selected, actions: [], jobs: [], permissions: { can_reply: true }, ndr_status: 'Open',
      current_language: 'en', preferred_language: 'en',
    } })
    throw Error('Unexpected request')
  }
}

async function verify(customer = false) {
  const find = selector => document.querySelector(selector)
  function check(ok, message) { if (!ok) throw Error(message) }
  async function wait(predicate) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw Error(String(predicate))
  }
  function layout() {
    check(document.documentElement.scrollWidth <= innerWidth, 'document overflow')
    check(document.documentElement.scrollHeight <= innerHeight, 'vertical overflow')
    for (const el of document.querySelectorAll('button, .queue-label, .chat-pane, .overview, .list-pane, .customer-timeline, .customer-title')) {
      if (!el.getClientRects().length) continue
      check(el.scrollWidth <= el.clientWidth + 1, 'overflow ' + el.className)
    }
  }
  try {
    if (customer) {
      await wait(() => find('#customer-message-input') && find('.customer-msg-human'))
      layout()
      const input = find('#customer-message-input')
      input.focus()
      check(document.activeElement === input, 'customer composer focus')
      check(input.getBoundingClientRect().bottom <= innerHeight, 'customer composer offscreen')
      for (const selector of ['.customer-stop-btn', '.customer-header-btn', '.customer-send-btn']) {
        check(find(selector).offsetHeight >= 40, selector + ' unavailable')
      }
      const transcript = find('.customer-timeline')
      check(transcript.clientHeight > 90, 'customer transcript unavailable')
      await wait(() => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 2)
      const banner = find('.customer-banner-human')
      const composer = find('.customer-composer')
      check(banner && banner.offsetHeight > 0, 'human support banner missing')
      const area = transcript.getBoundingClientRect()
      check(banner.getBoundingClientRect().bottom <= area.top + 1, 'banner overlaps transcript')
      check(composer.getBoundingClientRect().top >= area.bottom - 1, 'composer overlaps transcript')
      const bubbles = transcript.querySelectorAll('.customer-bubble')
      check(bubbles.length === 5, 'incomplete history')
      for (const bubble of bubbles) {
        bubble.scrollIntoView({ block: 'center' })
        const rect = bubble.getBoundingClientRect()
        check(rect.top >= area.top - 1 && rect.bottom <= area.bottom + 1, 'unreachable message')
        check(bubble.contains(document.elementFromPoint(rect.left + 10, rect.top + 10)), 'covered message')
      }
      check(transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 2, 'end unreachable')
      check(input.getBoundingClientRect().bottom <= innerHeight, 'composer shifted offscreen')
      check(getComputedStyle(find('.customer-send-btn')).backgroundColor === 'rgb(228, 231, 236)', 'disabled Send colour')
      document.body.dataset.acceptance = 'passed'
      return
    }
    await wait(() => find('#ops-reply-input') && find('.conv-row'))
    layout()
    const draft = find('#ops-reply-input')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(draft, 'Unsent reply')
    draft.dispatchEvent(new Event('input', { bubbles: true }))
    const toggle = find('.overview-toggle')
    toggle.focus()
    check(document.activeElement === toggle && toggle.tabIndex === 0, 'overview focus')
    check(getComputedStyle(toggle).outlineStyle !== 'none', 'missing focus ring')
    const scroll = find('.message-scroll')
    scroll.scrollTop = 0
    await new Promise(resolve => setTimeout(resolve, 80))
    check(toggle.offsetHeight >= 36, 'overview inaccessible')
    toggle.click()
    await wait(() => find('.measures'))
    check(!find('.list-pane').offsetWidth && !find('.chat-pane').offsetWidth && !find('.context-pane').offsetWidth, 'overview overlaps workspace')
    check(find('.overview').offsetHeight > innerHeight / 2, 'overview too short')
    layout()
    check(document.body.innerText.includes('78 / 125') && document.body.innerText.includes('62.4%'), 'wrong rate')
    window.failMetrics = true
    find('.overview-header button').click()
    await wait(() => find('.snapshot-bar strong'))
    check(find('.snapshot-bar time') && find('.measures'), 'missing stale data')
    history.back()
    await wait(() => !find('.overview'))
    check(scroll.scrollTop === 0, 'lost transcript position')
    check(draft.value === 'Unsent reply' && draft.offsetWidth, 'draft or selection lost')
    history.forward()
    await wait(() => find('.overview'))
    toggle.click()
    await wait(() => !find('.overview'))
    const transcript = find('.message-scroll')
    check(transcript.clientHeight > 90, 'transcript unavailable')
    check(draft.getBoundingClientRect().bottom <= innerHeight, 'composer offscreen')
    if (innerWidth < 930) {
      find('.mobile-tabs button:last-child').click()
      await wait(() => find('.context-pane').offsetWidth)
      find('.mobile-tabs button').click()
      await wait(() => find('.list-pane').offsetWidth)
    }
    layout()
    if (innerWidth >= 1280) {
      const context = () => find('.context-pane').textContent
      const choose = n => document.querySelectorAll('.conv-row')[n - 1].click()
      check(context().includes('Audit AWBDEMO001'), 'missing first timeline')
      choose(2)
      await wait(() => window.releaseDetail)
      check(!context().includes('AWBDEMO') && !find('.timeline-summary'), 'stale context while loading')
      check(document.querySelectorAll('.chat-pane').length === 1 && document.querySelectorAll('.context-pane').length === 1, 'duplicate case panels')
      choose(3)
      await wait(() => context().includes('AWBDEMO003'))
      window.releaseDetail()
      await new Promise(resolve => setTimeout(resolve, 80))
      check(context().includes('AWBDEMO003') && !find('.timeline-summary'), 'slow response replaced selection')
      for (const n of [4, 5]) {
        choose(n)
        await wait(() => find('.chat-pane').textContent.includes('Unable to load'))
        check(!context().includes('AWBDEMO') && !find('.timeline-summary'), 'stale error context')
        choose(1)
        await wait(() => context().includes('Audit AWBDEMO001'))
      }
    }
    check(find('.queue-picker').offsetWidth || find('.queue-nav').offsetWidth, 'queues unavailable')
    toggle.click()
    await wait(() => find('.overview'))
    window.expired = true
    find('.overview-header button').click()
    await wait(() => find('#ops-username'))
    check(!find('.ops-shell') && !find('.measures'), 'expired session retained')
    document.body.dataset.acceptance = 'passed'
  } catch (error) {
    document.body.dataset.acceptance = error.message
  }
}

const html = await readFile('dist/index.html', 'utf8')
const assets = new Map()
for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[\w.-]+)"/g)) {
  assets.set(path, await readFile('dist' + path))
}
const server = createServer((req, res) => {
  if (assets.has(req.url)) {
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css')
    return res.end(assets.get(req.url))
  }
  const language = new Map([['/chat', 'ta'], ['/chat?language=en', 'en'], ['/chat?language=hi', 'hi']]).get(req.url)
  const customer = Boolean(language)
  if (!customer && req.url !== '/ops/conversations/' + id) return res.writeHead(404).end()
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(html.replace('<head>', `<head><script>(${fixtures})('${id}', '${language ?? 'en'}'); (${verify})(${customer})</script>`))
})
const profile = await mkdtemp(join(tmpdir(), 'ops-check-'))
try {
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  for (const [width, height] of sizes) {
    const routes = ['/ops/conversations/' + id, '/chat']
    if (width <= 390) routes.push('/chat?language=en', '/chat?language=hi')
    for (const route of routes) {
      const { stdout } = await promisify(execFile)(process.env.CHROMIUM_BIN || 'chromium', [
        '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
        '--user-data-dir=' + profile, '--window-size=' + width + ',' + height, '--virtual-time-budget=4000', '--dump-dom',
        'http://127.0.0.1:' + server.address().port + route,
      ], { timeout: 20000 })
      assert.equal(stdout.match(/<body data-acceptance="([^"]+)"/)?.[1], 'passed', route + ' failed at ' + width + ': ' + stdout.match(/<body[^>]*>/)?.[0])
      console.log('Verified', route, width, height)
    }
  }
} finally {
  server.close()
  await rm(profile, { recursive: true, force: true })
}
