import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginOperator, logoutOperator, watchOperatorSession } from '../web/api.ts'

const original = { operator_id: 'first', tenant_id: 'demo' }
const replacement = { operator_id: 'second', tenant_id: 'demo' }

afterEach(() => {
  vi.unstubAllGlobals()
})

function setup(failure?: string) {
  const window = new EventTarget()
  const events = new EventTarget()
  function fail(stage: string) {
    if (failure === stage) throw new DOMException('Restricted', 'SecurityError')
  }
  const post = vi.fn(() => fail('post'))
  const close = vi.fn(() => fail('close'))
  class Channel {
    constructor() { fail('constructor') }
    postMessage = post
    close = close
    addEventListener(type: string, listener: EventListener) {
      fail('listen')
      events.addEventListener(type, listener)
    }
    removeEventListener(type: string, listener: EventListener) {
      fail('remove')
      events.removeEventListener(type, listener)
    }
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('BroadcastChannel', failure === 'undefined' ? undefined : Channel)
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(original))
  vi.stubGlobal('fetch', fetch)
  const invalidate = vi.fn()
  const success = vi.fn()
  const reject = vi.fn()
  const start = () => watchOperatorSession({ invalidate, success, reject })
  const change = () => events.dispatchEvent(new MessageEvent('message', { data: 'changed' }))
  return { window, fetch, start, change, success, reject, invalidate, post, close }
}

describe('optional operator session notifications', () => {
  it.each(['undefined', 'constructor', 'post', 'close', 'listen', 'remove'])(
    'preserves successful authentication when channel operation fails at %s', async stage => {
      const { fetch, start, success, reject, change, invalidate, window, close } = setup(stage)
      fetch.mockResolvedValueOnce(Response.json(original)).mockResolvedValueOnce(new Response(null, { status: 204 }))
      await expect(loginOperator('demo', 'synthetic')).resolves.toEqual(original)
      await expect(logoutOperator()).resolves.toBeUndefined()
      const stop = start()
      await vi.waitFor(() => expect(success).toHaveBeenCalledWith(original))
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      await vi.waitFor(() => expect(success).toHaveBeenCalledTimes(2))
      expect(reject).not.toHaveBeenCalled()
      stop()
      change()
      expect(invalidate).toHaveBeenCalledOnce()
      if (stage !== 'undefined' && stage !== 'constructor') expect(close).toHaveBeenCalledTimes(3)
    },
  )
  it('announces successful changes without identifiers and never announces rejection', async () => {
    const { fetch, post } = setup()
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(loginOperator('demo', 'synthetic')).rejects.toMatchObject({ status: 401 })
    expect(post).not.toHaveBeenCalled()
    await loginOperator('demo', 'synthetic')
    await logoutOperator()
    expect(post.mock.calls).toEqual([['changed'], ['changed']])
  })
})

function pending() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

describe('operator revalidation', () => {
  it('restarts every pending check and ignores stale successes and failures', async () => {
    const { fetch, start, change, success, reject, invalidate } = setup()
    const first = pending()
    const second = pending()
    const last = pending()
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(last.promise)
    const stop = start()
    change()
    change()
    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([true, true, false])
    last.resolve(Response.json(replacement))
    await vi.waitFor(() => expect(success).toHaveBeenCalledWith(replacement))
    first.resolve(Response.json(original))
    second.resolve(new Response(null, { status: 401 }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(success).toHaveBeenCalledOnce()
    expect(reject).not.toHaveBeenCalled()
    stop()
  })
  it('honours logout during bootstrap even if an old response succeeds afterwards', async () => {
    const { fetch, start, change, success, reject } = setup()
    const first = pending()
    fetch.mockReturnValueOnce(first.promise).mockResolvedValueOnce(new Response(null, { status: 401 }))
    const stop = start()
    change()
    await vi.waitFor(() => expect(reject).toHaveBeenCalledWith(expect.objectContaining({ status: 401 })))
    first.resolve(Response.json(original))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(success).not.toHaveBeenCalled()
    stop()
  })
})
