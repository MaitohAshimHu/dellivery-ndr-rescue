import type { DeliveryAction } from './delivery-actions.ts'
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
  readBody?: boolean
  onResponseSettled?: () => void
  onRateLimit?: (seconds: number | undefined) => void | Promise<void>
  acceptsStatus?: (status: number) => boolean
}

export type ReadTarget = { pin: string } | { params: Record<string, string> } | { shipmentAwb: string }
export type ReattemptWire = { awb: string; idempotencyKey: string; body: string }
const sandboxOrigin = 'https://d2fx6o52qv8n2b.cloudfront.net'

async function consume(
  response: Response,
  signal: AbortSignal,
  onRateLimit?: ReadAttemptOptions['onRateLimit'],
  readBody = true,
  acceptsStatus: (status: number) => boolean = status => status === 200,
): Promise<ReadResult> {
  const { status, redirected } = response
  if (signal.aborted || !acceptsStatus(status) || redirected) {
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

  if (!readBody) {
    void response.body?.cancel().catch(() => {})
    return { kind: 'ok', status, body: undefined }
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
async function requestJson(
  request: typeof fetch, url: URL, init: RequestInit, timeoutMs: number, options: ReadAttemptOptions,
): Promise<ReadResult> {
  if (options.signal?.aborted) {
    options.onResponseSettled?.()
    return { kind: 'cancelled' }
  }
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
      const response = await request(url, { ...init, redirect: 'error', signal: controller.signal })
      status = response.status
      return consume(response, controller.signal, options.onRateLimit, options.readBody ?? true, options.acceptsStatus)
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

export function readTmsJson(request: typeof fetch, apiKey: string, target: ReadTarget, timeoutMs: number,
  options: ReadAttemptOptions = {}) {
  const path = 'pin' in target ? '/v1/pincodes/' + target.pin : 'shipmentAwb' in target ? '/v1/shipments/' + encodeURIComponent(target.shipmentAwb) : '/v1/ndr'
  const url = new URL(path, sandboxOrigin)
  if ('params' in target) url.search = new URLSearchParams(target.params).toString()
  return requestJson(request, url, { method: 'GET', headers: { Authorization: 'Bearer ' + apiKey } }, timeoutMs,
    { ...options, readBody: true })
}

export function postReattemptJson(request: typeof fetch, apiKey: string, wire: ReattemptWire, timeoutMs: number,
  options: ReadAttemptOptions = {}) {
  return postSandboxJson(request, apiKey, '/v1/shipments/' + encodeURIComponent(wire.awb) + '/reattempt', wire, timeoutMs,
    { ...options, readBody: options.readBody === true,
      ...(options.readBody ? { acceptsStatus: (status: number) => status >= 200 && status < 300 } : {}) })
}

export function postFixtureJson(request: typeof fetch, apiKey: string, wire: Omit<ReattemptWire, 'awb'>, timeoutMs: number,
  options: ReadAttemptOptions) {
  return postSandboxJson(request, apiKey, '/v1/sandbox/ndr', wire, timeoutMs,
    { ...options, readBody: true, acceptsStatus: status => status >= 200 && status < 300 })
}

function postSandboxJson(request: typeof fetch, apiKey: string, path: string, wire: Omit<ReattemptWire, 'awb'>,
  timeoutMs: number, options: ReadAttemptOptions) {
  return requestJson(request, new URL(path, sandboxOrigin), { method: 'POST', body: wire.body, headers: {
    Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': wire.idempotencyKey,
  } }, timeoutMs, options)
}

export function postAddressJson(request: typeof fetch, key: string, wire: ReattemptWire, timeout: number,
  options: ReadAttemptOptions) {
  return postSandboxJson(request, key, '/v1/shipments/' + encodeURIComponent(wire.awb) + '/address', wire,
    timeout, { ...options, readBody: true, acceptsStatus: status => status >= 200 && status < 300 })
}

const deliveryPaths: Record<DeliveryAction, string> = { prepaid: 'payment-mode', rto: 'rto', opt_out: 'opt-out' }

export function postDeliveryJson(request: typeof fetch, key: string, kind: DeliveryAction, wire: ReattemptWire,
  timeout: number, options: ReadAttemptOptions) {
  return postSandboxJson(request, key, '/v1/shipments/' + encodeURIComponent(wire.awb) + '/' + deliveryPaths[kind],
    wire, timeout, { ...options, readBody: true, acceptsStatus: status => status >= 200 && status < 300 })
}
