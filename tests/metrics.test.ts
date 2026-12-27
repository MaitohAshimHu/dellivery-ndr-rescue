import { estimatedCost } from '../server/cost.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpsMetricsResponse } from '../shared/ops.ts'
import { OpsOverview } from '../web/components/OpsOverview.tsx'
import { formatDuration, startMetricsPolling, type MetricsState } from '../web/metrics.ts'

const data: OpsMetricsResponse = {
  cohort: 'demo_all_time', as_of: '2026-01-02T00:00:00.000Z',
  total_cases: 8, contacted_cases: 4, provisionally_rescued_cases: 3,
  resolved_cases: 5, confirmed_rto_cases: 2, pending_cases: 1,
  provisional_rescue_rate: { numerator: 1, denominator: 4, percentage: 25 },
  median_resolution: { seconds: 0, sample_size: 1 },
  outreach_30m: { numerator: 0, denominator: 5, percentage: 0, eligible_cases: 6, within_window_unopened_cases: 1 },
}

function render(state: MetricsState) {
  return renderToStaticMarkup(createElement(OpsOverview, { state, refresh() {} }))
}

describe('demo overview', () => {
  it('uses the contacted subset, shows both fractions and keeps real zeros', () => {
    const html = render({ snapshot: data, status: 'ready' })
    for (const value of ['All-time demo metrics', '25%', '1 / 4', '0%', '0 / 5', '0s', '1 case', 'IST']) {
      expect(html).toContain(value)
    }
    expect(html).not.toContain('75%')
  })
  it.each([
    [1, 1, 'Of 1 eligible case, 1 is still'],
    [2, 1, 'Of 2 eligible cases, 1 is still'],
    [2, 2, 'Of 2 eligible cases, 2 are still'],
    [0, 0, 'Of 0 eligible cases, 0 are still'],
  ] as const)('agrees with eligible and unopened counts %i and %i', (eligible, unopened, expected) => {
    const outreach = { eligible_cases: eligible, within_window_unopened_cases: unopened,
      denominator: eligible - unopened, numerator: 0, percentage: eligible === unopened ? null : 0 }
    expect(render({ status: 'ready', snapshot: { ...data, outreach_30m: outreach } })).toContain(expected)
  })
  it('distinguishes unavailable rates and durations from zero', () => {
    const empty = { numerator: 0, denominator: 0, percentage: null }
    const html = render({ status: 'ready', snapshot: {
      ...data, contacted_cases: 0, provisional_rescue_rate: empty,
      outreach_30m: { ...empty, eligible_cases: 0, within_window_unopened_cases: 0 },
      median_resolution: { seconds: null, sample_size: 0 },
    } })
    expect(html.match(/Unavailable/g)).toHaveLength(3)
    expect(html.match(/0 \/ 0/g)).toHaveLength(2)
    expect(html).toContain('0 cases')
    expect(html).not.toMatch(/NaN|Infinity|0%/)
  })
  it.each([[null, 'Unavailable'], [0, '0s'], [0.25, '<1s'], [59.9, '1m'], [3650, '1h 50s'], [90060, '1d 1h 1m'] ] as const)(
    'formats %s seconds', (seconds, expected) => expect(formatDuration(seconds)).toBe(expected),
  )
  it('reports first load, failure and stale data without fabricating results', () => {
    expect(render({ status: 'loading', snapshot: null })).toContain('Loading')
    expect(render({ status: 'error', snapshot: null })).toContain('Try again')
    const html = render({ status: 'error', snapshot: data })
    expect(html).toMatch(/stale/i)
    expect(html).toContain(data.as_of)
    expect(html).toContain('25%')
  })
})

function deferred() {
  let resolve!: (value: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function setup(hidden = false) {
  vi.useFakeTimers()
  const visibility = Object.assign(new EventTarget(), { hidden })
  vi.stubGlobal('document', visibility)
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(data))
  vi.stubGlobal('fetch', fetch)
  const publish = vi.fn<(s: MetricsState) => void>()
  const expired = vi.fn()
  const show = (visible: boolean) => {
    visibility.hidden = !visible
    visibility.dispatchEvent(new Event('visibilitychange'))
  }
  return { fetch, publish, expired, show, start: () => startMetricsPolling(publish, expired) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('metrics polling', () => {
  it('waits for visibility, runs separately every minute and refreshes on return', async () => {
    const { fetch, start, show, publish } = setup(true)
    const poll = start()
    expect(fetch).not.toHaveBeenCalled()
    show(true)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/ops/metrics', expect.objectContaining({
      credentials: 'same-origin', cache: 'no-store', signal: expect.any(AbortSignal),
    }))
    expect(publish).toHaveBeenLastCalledWith({ status: 'ready', snapshot: data })
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    show(false)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    show(true)
    expect(fetch).toHaveBeenCalledTimes(3)
    poll.stop()
  })
  it('rejects malformed data, retains the last good timestamp on failure and recovers', async () => {
    const { fetch, start, publish } = setup()
    fetch.mockResolvedValueOnce(Response.json({ ...data, unexpected: true }))
      .mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(Response.json({ ...data, contacted_cases: -1 }))
    const poll = start()
    for (const [step, snapshot] of [null, data, data, data, data, data].entries()) {
      if (step) poll.refresh()
      await vi.advanceTimersByTimeAsync(0)
      expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: step === 1 || step === 5 ? 'ready' : 'error', snapshot }))
    }
    poll.stop()
  })
  it.each([true, false])('shows retry progress until success with prior snapshot %s', async hasData => {
    const { fetch, start, publish } = setup()
    const retry = deferred()
    if (hasData) fetch.mockResolvedValueOnce(Response.json(data))
    fetch.mockRejectedValueOnce(Error('offline')).mockReturnValueOnce(retry.promise)
    const poll = start()
    await vi.advanceTimersByTimeAsync(0)
    if (hasData) await poll.refresh()
    const done = poll.refresh()
    const html = render(publish.mock.lastCall![0])
    expect(html).toContain('Refreshing')
    expect(html).toContain('disabled')
    if (hasData) {
      expect(html).toContain('Stale data')
      expect(html).toContain(data.as_of)
    }
    retry.resolve(Response.json(data))
    await done
    expect(publish).toHaveBeenLastCalledWith({ status: 'ready', snapshot: data })
    poll.stop()
  })
  it('does not overlap, aborts on hide and ignores late responses after logout', async () => {
    const { fetch, start, publish, show, expired } = setup()
    const first = deferred()
    const second = deferred()
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const poll = start()
    poll.refresh()
    expect(fetch).toHaveBeenCalledTimes(1)
    show(false)
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    show(true)
    first.resolve(Response.json(data))
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).not.toHaveBeenCalledWith({ status: 'ready', snapshot: data })
    poll.stop()
    expect(fetch.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    publish.mockClear()
    second.resolve(new Response('', { status: 401 }))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(expired).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('cannot publish an old operator response over a new session', async () => {
    const { fetch, start, publish } = setup()
    const late = deferred()
    fetch.mockReturnValueOnce(late.promise)
    const previous = start()
    previous.stop()
    const current = start()
    await vi.advanceTimersByTimeAsync(0)
    late.resolve(Response.json({ ...data, total_cases: 99 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenLastCalledWith({ status: 'ready', snapshot: data })
    current.stop()
  })
  it('times out a stuck response and retries on the next scheduled refresh', async () => {
    const { fetch, start, publish } = setup()
    fetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Error('timeout')))
    }))
    const poll = start()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(publish).toHaveBeenLastCalledWith({ status: 'error', snapshot: null, error: 'timeout' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(publish).toHaveBeenLastCalledWith({ status: 'ready', snapshot: data })
    poll.stop()
  })
  it('clears immediately on expiry and stops all refreshes', async () => {
    const { fetch, start, publish, expired, show } = setup()
    const poll = start()
    await vi.advanceTimersByTimeAsync(0)
    fetch.mockResolvedValueOnce(new Response('', { status: 401 }))
    await vi.advanceTimersByTimeAsync(180_000)
    show(true)
    poll.refresh()
    expect(publish).toHaveBeenLastCalledWith({ status: 'loading', snapshot: null })
    expect(expired).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

it('renders coverage, estimated cost, pending payments and all breakdowns', () => {
  const env = { ESTIMATED_COST_PER_CONTACT_INR: '1.25' }
  expect(estimatedCost(4, 0, env)).toBeNull()
  expect(estimatedCost(4, 3, env)).toBe(1.67)
  const html = render({ status: 'ready', snapshot: { ...data, estimated_cost_per_rescue_inr: 1.67,
    by_language: { missing: 0, en: 2, ta: 2, hi: 2, hinglish: 2 }, prepaid_links_sent: 1,
    by_reason: { COD_NOT_READY: { total: 8, contacted: 4, resolved: 5, rescued: 3 } } } })
  for (const tag of ['<meter', '₹1.67', '4 contacted', 'Prepaid links sent', 'By language', 'Tamil']) expect(html).toContain(tag)
})

it('shows redacted HTTP error codes and retries after 5, 15, 30 then 60 seconds', async () => {
  const { fetch, publish, start } = setup()
  fetch.mockImplementation(async () => Response.json({ error: 'unavailable', message: 'SECRET' }, { status: 503 }))
  const poll = start()
  for (const [n, delay] of [5000, 15000, 30000, 60000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(fetch).toHaveBeenCalledTimes(n + 1)
    const html = render(publish.mock.lastCall![0])
    expect(html).toContain('HTTP 503 · unavailable')
    expect(html).not.toContain('SECRET')
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(n + 2)
  }
  poll.stop()
})
