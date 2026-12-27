// Built client, two incognito profiles, one disposable PostgreSQL 17 schema.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { createApp } from '../server/app.ts'
import { validateSyntheticDatabaseUrl } from '../server/persistence/demo-binding.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createPublicDemo } from '../server/persistence/public-demo.ts'
import { deliveryWindow } from '../server/window.ts'
import { migrate } from './db-init.ts'
import { assertCleanStorageAndUrl, assertNoHorizontalOverflow, clickButtonByText, clickSelector,
  createPage, findChrome, launchBrowser, setInputValue, startStaticAndApiServer, waitFor } from './customer-browser-verify.mjs'

async function verify() {
  const url = validateSyntheticDatabaseUrl(process.env.TEST_DATABASE_URL, true)
  if (url.pathname !== '/rescue_test' || !url.username) throw Error()
  const chromeBin = await findChrome()
  const schema = 'guest_' + randomUUID().replaceAll('-', '')
  const options = { connectionString: url.toString(), options: '-c search_path=' + schema, max: 2 }
  const pool = new Pool(options)
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const demo = createPublicDemo(options, config)
  const profile = await mkdtemp(join(tmpdir(), 'ndr-guest-browser-'))
  const original = globalThis.fetch
  let server, chrome, cdp, created
  let attempts = 0
  try {
    globalThis.fetch = async () => { attempts++; throw Error() }
    await pool.query('CREATE SCHEMA ' + schema)
    created = true
    await migrate(pool)
    const probe = createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const origin = 'http://127.0.0.1:' + port
    const options = { origin, store: { pool, config }, secure: false }
    const app = createApp(undefined, { enabled: false }, { ...options, publicDemo: demo })
    const disabled = createApp(undefined, { enabled: false }, options)
    let enabled = false
    server = await startStaticAndApiServer({ fetch: req => (enabled ? app : disabled).fetch(req) },
      fileURLToPath(new URL('../dist', import.meta.url)), port, origin)
    ;({ chrome, cdp } = await launchBrowser(chromeBin, profile))
    const context = async () => (await cdp.send('Target.createBrowserContext')).browserContextId
    const first = await context()
    const desk = await createPage(cdp, first)
    const other = await createPage(cdp, await context())
    const front = page => cdp.send('Page.bringToFront', {}, page.sessionId)
    const sees = (page, text) => waitFor(() => page.eval('document.body.innerText.includes(' + JSON.stringify(text) + ')'), text)
    const enter = async page => {
      await front(page)
      await page.navigate(origin)
      await sees(page, 'Operations console')
      assert(!await page.eval("document.body.innerText.includes('Reviewer access')"))
      assert(!await page.eval("document.body.innerText.includes('Try live demo')"))
      assert.deepEqual(await page.eval("Array.from(document.querySelectorAll('.public-main a'), a => a.pathname)"),
        ['/chat', '/ops/login', '/preview'])
      await page.navigate(origin + '/ops/login')
      await waitFor(() => page.eval("document.querySelector('.demo-entry .eyebrow')?.textContent === 'Offline verification'"), 'offline')
      await sees(page, 'Continue as operator')
      await page.eval(`{const b=document.querySelector('.demo-entry button'); b.click(); b.click()}`)
      await sees(page, 'SAMPLE001')
      await sees(page, 'Sample shipments · External updates disabled')
      await sees(page, 'Open customer chat')
      await assertCleanStorageAndUrl(page, '/demo/ops')
    }
    const send = async (chat, text) => {
      await setInputValue(chat, '#customer-message-input', text)
      await waitFor(() => chat.eval("document.querySelector('.customer-send-btn')?.disabled === false"), 'send ready')
      await clickSelector(chat, '.customer-send-btn')
      await waitFor(() => chat.eval("document.querySelector('#customer-message-input')?.value === ''"), 'sent')
    }
    const select = async awb => {
      await front(desk)
      await waitFor(() => desk.eval("Array.from(document.querySelectorAll('.conv-awb')).length === 6"), 'six cases')
      await desk.eval("Array.from(document.querySelectorAll('.conv-row')).find(el => el.querySelector('.conv-awb').textContent === " +
        JSON.stringify(awb) + ").click()")
      await waitFor(() => desk.eval("document.querySelector('.chat-awb')?.textContent === " + JSON.stringify(awb) +
        " && !!document.querySelector('a.review-chat')"), 'selected case')
    }
    const open = async (awb, width) => {
      await select(awb)
      const path = await desk.eval("document.querySelector('.review-chat').pathname")
      assert.match(path, /^\/demo\/chat\/[a-f0-9-]{36}$/)
      const point = await desk.eval("(() => {const link = document.querySelector('.review-chat'); link.scrollIntoView();" +
        "const box=link.getBoundingClientRect(); return { x:box.x+box.width/2, y:box.y+box.height/2 }})()")
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point }, desk.sessionId)
      }
      const popup = await waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets')
        return targetInfos.find(t => t.browserContextId === first && t.url === origin + path)
      }, 'customer tab')
      const page = await createPage(cdp, first, popup.targetId)
      await page.setViewport(width, width === 320 ? 568 : 844)
      await front(page)
      await sees(page, awb)
      await waitFor(() => page.eval("!!document.querySelector('.customer-msg-assistant')"), 'automated opening')
      assert.equal(await page.eval("document.querySelector('.demo-bar a').pathname"), '/demo/ops')
      await assertNoHorizontalOverflow(page, 'mobile chat')
      await assertCleanStorageAndUrl(page, path)
      return page
    }
    await desk.setViewport(1366, 768)
    await other.setViewport(320, 568)
    await desk.navigate(origin + '/ops/login')
    await waitFor(() => desk.networkEvents.some(e => e.url.endsWith('/api/demo/config')), 'disabled entry')
    await sees(desk, 'Sign in')
    assert(!await desk.eval("document.body.innerText.includes('Continue as operator')"))
    assert.equal(demo.store.pool.totalCount, 0)
    enabled = true
    await enter(desk)
    assert.equal(desk.networkEvents.filter(e => e.url.endsWith('/api/demo/start')).length, 1)
    await assertNoHorizontalOverflow(desk, 'desktop desk')
    await clickButtonByText(desk, 'Overview')
    await sees(desk, 'Total NDR cases')
    assert.equal(await desk.eval("document.querySelector('.case-breakdown dd').textContent"), '6')
    await clickButtonByText(desk, 'Workspace')
    const chat = await open('SAMPLE001', 390)
    const originalPath = await chat.eval('location.pathname')
    const sentAt = Date.now()
    await send(chat, 'Why was my delivery unsuccessful?')
    await sees(chat, 'Typing')
    assert(!await chat.eval("document.body.innerText.includes('couldn’t reach you')"))
    await sees(chat, 'couldn’t reach you')
    assert(Date.now() - sentAt >= 2000)
    const date = deliveryWindow(new Date()).slice(1).find(day => day.eligible).date
    await send(chat, date + ' morning')
    await sees(chat, 'Reply “confirm ' + date + ' morning”.')
    await send(chat, 'evening')
    await sees(chat, 'Reply “confirm ' + date + ' evening”.')
    await send(chat, 'confirm ' + date + ' evening')
    await sees(chat, 'Booking is currently unavailable')
    await chat.navigate(origin + originalPath)
    await sees(chat, 'Booking is currently unavailable')
    await assertCleanStorageAndUrl(chat, originalPath)
    const hindi = await open('SAMPLE002', 320)
    await sees(hindi, 'मकान नंबर')
    await send(hindi, 'मेरी डिलीवरी क्यों नहीं हुई?')
    await sees(hindi, 'पते में समस्या')
    const tamil = await open('SAMPLE003', 390)
    await sees(tamil, 'முன்பணம்')
    await send(tamil, 'எனது பார்சல் எப்போது வரும்?')
    await sees(tamil, 'சரியான நேரமோ')
    const later = await open('SAMPLE004', 320)
    await sees(later, 'Aapne baad')
    const refusal = await open('SAMPLE005', 390)
    await sees(refusal, 'refuse it')
    const waiting = await open('SAMPLE006', 390)
    await send(waiting, 'Can someone help me?')
    await front(desk)
    await sees(desk, 'Can someone help me?')
    await select('SAMPLE002')
    await sees(desk, 'पते में समस्या')
    assert(!await desk.eval("document.body.innerText.includes('சரியான நேரமோ')"))
    await select('SAMPLE001')
    await sees(desk, 'Booking is currently unavailable')
    assert(!await chat.eval("document.body.innerText.includes('पते में समस्या')"))
    assert.equal((await demo.store.pool.query('SELECT FROM tenants')).rowCount, 1)
    await enter(other)
    assert(!await other.eval("document.body.innerText.includes('Booking is currently unavailable')"))
    await assertNoHorizontalOverflow(other, 'small mobile desk')
    const foreign = await other.eval("document.querySelector('.review-chat').pathname")
    assert.notEqual(originalPath, foreign)
    await other.navigate(origin + originalPath)
    await sees(other, 'This review has ended or expired.')
    await other.navigate(origin + foreign)
    await sees(other, 'SAMPLE001')
    await assertNoHorizontalOverflow(other, 'small mobile chat')
    await front(desk)
    await sees(desk, 'Take over')
    await clickButtonByText(desk, 'Take over')
    await sees(desk, 'You now own this conversation')
    await setInputValue(desk, '#ops-reply-input', 'How can I help?')
    await clickButtonByText(desk, 'Send reply')
    await sees(desk, 'How can I help?')
    await front(chat)
    await sees(chat, 'How can I help?')
    await send(chat, 'Tomorrow morning')
    await front(desk)
    await sees(desk, 'Tomorrow morning')
    await desk.setViewport(360, 800)
    await assertNoHorizontalOverflow(desk, 'mobile desk')
    await assertCleanStorageAndUrl(desk, '/demo/ops')
    await front(chat)
    await sees(chat, 'A support executive is handling this conversation')
    await front(desk)
    await desk.navigate(origin + '/demo/ops')
    await sees(desk, 'Tomorrow morning')
    await front(chat)
    await clickButtonByText(chat, 'Stop messages')
    await sees(chat, 'Messages stopped')
    await front(desk)
    await sees(desk, 'Suppressed after customer STOP')
    assert(!await desk.eval("document.querySelector('.review-chat') !== null"))
    await clickButtonByText(desk, 'End review')
    await sees(desk, 'Continue as operator')
    await front(chat)
    await sees(chat, 'This review has ended or expired.')
    await front(other)
    await send(other, 'Where is my parcel?')
    await sees(other, 'live tracking')
    await enter(desk)
    assert(!await desk.eval("document.body.innerText.includes('How can I help?')"))
    await chat.navigate(origin + originalPath)
    await sees(chat, 'This review has ended or expired.')
    await demo.store.pool.query("UPDATE browser_customer_sessions SET expires_at=now()-interval '1 second'")
    await desk.navigate(origin + '/demo/ops')
    await sees(desk, 'This review has ended or expired.')
    await sees(desk, 'Continue as operator')
    await clickButtonByText(desk, 'Continue as operator')
    await sees(desk, 'Open customer chat')
    assert.equal((await demo.store.pool.query('SELECT FROM tenants')).rowCount, 1)
    for (const page of [chat, desk, other, hindi, tamil, later, refusal, waiting]) {
      assert.equal(page.runtimeErrors.length + page.consoleErrors.length, 0)
      assert(page.networkEvents.every(e => e.url.startsWith(origin + '/') || e.url.startsWith('data:')))
    }
    assert.equal(attempts, 0)
    assert.equal((await demo.store.pool.query('SELECT FROM actions')).rowCount, 0)
    assert.equal((await pool.query('SELECT FROM tenants')).rowCount, 0)
    console.log('Review passed. Six cases, two profiles, multiple tabs, corrections, takeover, STOP, retirement, expiry and layout. Zero provider calls or actions.')
  } finally {
    globalThis.fetch = original
    cdp?.close()
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await delay(200)
    }
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(profile, { recursive: true, force: true })
    await demo.close()
    try {
      if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  }
}

verify().catch(error => {
  console.error('Public demo verification failed.', error instanceof Error && error.message.startsWith('Timed out waiting for: ')
    ? error.message : error.stack?.split('\n').find(line => line.includes('public-demo-browser-verify.mjs'))?.trim())
  process.exitCode = 1
})
