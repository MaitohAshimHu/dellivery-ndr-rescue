import type { OpsMetricsResponse } from '../shared/ops.ts'
import { ApiError, getMetrics } from './api.ts'

export type MetricsState = {
  error?: string
  snapshot: OpsMetricsResponse | null
  status: 'loading' | 'ready' | 'error' | 'refreshing' | 'retrying'
}

export function formatDuration(seconds: number | null) {
  if (seconds === null) return 'Unavailable'
  if (seconds === 0) return '0s'
  if (seconds < 1) return '<1s'
  let remaining = Math.round(seconds)
  const parts: string[] = []
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]] as const) {
    const value = Math.floor(remaining / size)
    if (value) parts.push(value + unit)
    remaining %= size
  }
  return parts.join(' ')
}

// One controller per authenticated desk. A cancelled response cannot publish, even
// if abort arrives after the browser has already read the response body.
export function startMetricsPolling(publish: (state: MetricsState) => void, expired: () => void) {
  let snapshot: OpsMetricsResponse | null = null
  let active: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let failures = 0
  let lastError: string | undefined

  function cancel() {
    clearTimeout(timer)
    active?.abort()
    active = undefined
  }

  function stop() {
    stopped = true
    document.removeEventListener('visibilitychange', visibility)
    cancel()
    snapshot = null
  }

  async function refresh() {
    if (stopped || document.hidden || active) return
    clearTimeout(timer)
    const controller = new AbortController()
    active = controller
    publish({ snapshot, error: lastError, status: failures ? 'retrying' : snapshot ? 'refreshing' : 'loading' })
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
      const result = await getMetrics(controller.signal)
      if (active !== controller) return
      controller.signal.throwIfAborted()
      snapshot = result
      failures = 0
      lastError = undefined
      publish({ snapshot, status: 'ready' })
    } catch (error) {
      if (active !== controller) return
      if (error instanceof ApiError && error.status === 401) {
        stop()
        publish({ snapshot: null, status: 'loading' })
        expired()
        return
      }
      failures++
      const code = error instanceof ApiError && ['unavailable','network','request_failed','rate_limited','forbidden'].includes(error.code)
        ? error.code : 'invalid_response'
      lastError = controller.signal.aborted ? 'timeout' :
        error instanceof ApiError && error.status ? `HTTP ${error.status} · ${code}` : code
      publish({ snapshot, status: 'error', error: lastError })
    } finally {
      clearTimeout(timeout)
      if (active === controller) {
        active = undefined
        timer = setTimeout(refresh, [5000, 15_000, 30_000][failures - 1] ?? 60_000)
      }
    }
  }

  function visibility() {
    if (document.hidden) cancel()
    else void refresh()
  }

  document.addEventListener('visibilitychange', visibility)
  void refresh()
  return { refresh, stop }
}
