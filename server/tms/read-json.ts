import { retryAfterSeconds } from './request-values.ts'

// Local decoded body budget: 50 records at 32 KiB each plus 448 KiB of headroom.
export const maxResponseBytes = 2 * 1024 * 1024

type ReadResult = { status?: number } & (
  | { kind: 'ok'; body: unknown }
  | { kind: 'http_failure'; status: number; redirected: boolean; retryAfterSeconds?: number }
  | { kind: 'timeout' | 'unavailable' | 'malformed_response' }
)

async function consume(response: Response, signal: AbortSignal): Promise<ReadResult> {
  const { status, redirected } = response
  if (signal.aborted || status !== 200 || redirected) {
    void response.body?.cancel().catch(() => {})
    const seconds = status === 429 && !redirected ? retryAfterSeconds(response.headers.get('Retry-After')) : undefined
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
): Promise<ReadResult> {
  const url = new URL('/v1/ndr', 'https://d2fx6o52qv8n2b.cloudfront.net')
  url.search = new URLSearchParams(params).toString()
  const controller = new AbortController()
  let status: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<ReadResult>(resolve => {
    timer = setTimeout(() => {
      resolve({ kind: 'timeout', status })
      controller.abort()
    }, timeoutMs)
  })
  try {
    const result = request(url, {
      method: 'GET', headers: { Authorization: 'Bearer ' + apiKey },
      redirect: 'error', signal: controller.signal,
    }).then(response => {
      status = response.status
      return consume(response, controller.signal)
    })
    return await Promise.race([result, deadline])
  } catch {
    return { kind: 'unavailable', status }
  } finally {
    clearTimeout(timer)
  }
}
