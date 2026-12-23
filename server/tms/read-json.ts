import { retryAfterSeconds } from './request-values.ts'

// Local decoded body budget: 50 records at 32 KiB each plus 448 KiB of headroom.
export const maxResponseBytes = 2 * 1024 * 1024

export type ReadResult = { status?: number } & (
  | { kind: 'ok'; body: unknown }
  | { kind: 'http_failure'; status: number; redirected: boolean; retryAfterSeconds?: number; cooldownError?: 'quota_coordination_unavailable' }
  | { kind: 'timeout' | 'cancelled' | 'unavailable' | 'malformed_response' }
)

interface ReadAttemptOptions {
  signal?: AbortSignal
  onResponseSettled?: () => void
  onRateLimit?: (seconds: number | undefined) => void | Promise<void>
}

async function consume(response: Response, signal: AbortSignal, onRateLimit?: ReadAttemptOptions['onRateLimit']): Promise<ReadResult> {
  const { status, redirected } = response
  if (signal.aborted || status !== 200 || redirected) {
    void response.body?.cancel().catch(() => {})
    const seconds = status === 429 && !redirected ? retryAfterSeconds(response.headers.get('Retry-After')) : undefined
    if (status === 429 && !redirected) {
      try {
        await onRateLimit?.(seconds)
      } catch {
        return { kind: 'http_failure', status, redirected, retryAfterSeconds: seconds,
          cooldownError: 'quota_coordination_unavailable' }
      }
    }
    return { kind: 'http_failure', status, redirected, retryAfterSeconds: seconds }
  }

  const reader = response.body?.getReader()
  if (!reader) return { kind: 'malformed_response', status }
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // Content-Length may be absent, inaccurate or describe compressed bytes.
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let remaining = maxResponseBytes
    let text = ''
    while (true) {
      const { done, value } = await reader.read()
      if (signal.aborted) return { kind: 'timeout', status }
      if (done) break
      remaining -= value.byteLength
      if (remaining < 0) {
        cancel()
        return { kind: 'malformed_response', status }
      }
      try {
        text += decoder.decode(value, { stream: true })
      } catch {
        cancel()
        return { kind: 'malformed_response', status }
      }
    }
    try {
      return { kind: 'ok', status, body: JSON.parse(text + decoder.decode()) }
    } catch {
      return { kind: 'malformed_response', status }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

// One deadline covers headers and body even if the transport ignores abort.
export async function readNdrJson(
  request: typeof fetch, apiKey: string, params: Record<string, string>, timeoutMs: number,
  options: ReadAttemptOptions = {},
): Promise<ReadResult> {
  if (options.signal?.aborted) {
    options.onResponseSettled?.()
    return { kind: 'cancelled' }
  }
  const url = new URL('/v1/ndr', 'https://d2fx6o52qv8n2b.cloudfront.net')
  url.search = new URLSearchParams(params).toString()
  const controller = new AbortController()
  let status: number | undefined
  let finish: (result: ReadResult) => void
  const deadline = new Promise<ReadResult>(resolve => { finish = resolve })
  const stop = (kind: 'timeout' | 'cancelled') => {
    finish({ kind, status })
    controller.abort()
  }
  const cancel = () => stop('cancelled')
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  options.signal?.addEventListener('abort', cancel, { once: true })
  async function fetchAndConsume(): Promise<ReadResult> {
    try {
      const response = await request(url, {
        method: 'GET', headers: { Authorization: 'Bearer ' + apiKey },
        redirect: 'error', signal: controller.signal,
      })
      status = response.status
      return consume(response, controller.signal, options.onRateLimit)
    } finally {
      // A timeout can win the race before fetch returns its headers.
      options.onResponseSettled?.()
    }
  }

  try {
    return await Promise.race([fetchAndConsume(), deadline])
  } catch {
    return { kind: 'unavailable', status }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
}
