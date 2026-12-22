import { createHmac, randomBytes } from 'node:crypto'
import { createInProcessLimiter } from './rate-limiter.ts'
import type { AttemptLimiter, RequestPriority, RateLimitSource } from './rate-limiter.ts'
import { readNdrJson } from './read-json.ts'
import type { ReadResult } from './read-json.ts'

export const maxAttemptTimeoutMs = 4000
const maxTimerMs = 2_147_483_647
const fingerprintSecret = randomBytes(32)

export interface OperationOptions {
  // Absolute Unix time in milliseconds. Convert it once to an elapsed budget.
  deadlineMs?: number
  timeoutMs?: number
  priority?: RequestPriority
  signal?: AbortSignal
}

type ReadOptions = OperationOptions & { maxAttempts?: 1 | 2 | 3; deferRateLimit?: boolean }
type Sleep = (ms: number, signal?: AbortSignal) => Promise<boolean>

export type ReliableReadResult = (
  | ReadResult
  | { kind: 'invalid_input'; status?: undefined }
  | { kind: 'rate_limit'; status?: undefined }
) & { rateLimitSource?: RateLimitSource; retryAfterSeconds?: number }

export interface TmsReliability {
  read(request: typeof fetch, apiKey: string, params: Record<string, string>, options?: ReadOptions): Promise<ReliableReadResult>
}

export function sleepUntilReady(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const finish = (ready: boolean) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      resolve(ready)
    }
    const cancel = () => finish(false)
    const timer = setTimeout(() => finish(true), ms)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

function isRetryable(result: ReadResult): boolean {
  return result.kind === 'unavailable' || result.kind === 'timeout'
    || (result.kind === 'http_failure' && !result.redirected && [500, 502, 503, 504].includes(result.status))
}

export function createTmsReliability(options: {
  now?: () => number
  sleep?: Sleep
  random?: () => number
  limiter?: AttemptLimiter
} = {}): TmsReliability {
  const now = options.now ?? (() => performance.now())
  const sleep = options.sleep ?? sleepUntilReady
  const random = options.random ?? Math.random
  const limiter = options.limiter ?? createInProcessLimiter({ now })

  function backoff(attempt: number): number {
    return Math.ceil(300 * 2 ** (attempt - 1) * (0.5 + random()))
  }

  return {
    async read(request, apiKey, params, {
      timeoutMs = maxAttemptTimeoutMs, deadlineMs, priority = 'interactive', signal, maxAttempts = 3, deferRateLimit = false,
    } = {}) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxAttemptTimeoutMs
        || (deadlineMs !== undefined && !Number.isFinite(deadlineMs))) return { kind: 'invalid_input' }

      const budget = deadlineMs === undefined ? timeoutMs : deadlineMs - Date.now()
      const deadline = now() + budget
      const credentialId = createHmac('sha256', fingerprintSecret).update(apiKey).digest('hex')
      let attempts = 0

      while (true) {
        if (signal?.aborted) return { kind: 'cancelled' }
        if (deadline - now() < 1) return { kind: 'timeout' }

        const admission = limiter.tryAcquire(credentialId, priority)
        // Admission and any future persistence coordination consume budget too.
        const remaining = Math.floor(deadline - now())
        if (signal?.aborted) return { kind: 'cancelled' }
        if (remaining < 1) return { kind: 'timeout' }
        if (admission.kind === 'deferred') {
          const waitMs = Math.ceil(admission.delayMs)
          if (deferRateLimit || waitMs >= remaining) {
            return {
              kind: 'rate_limit', rateLimitSource: admission.source ?? 'unknown',
              ...(admission.delayKnown === false ? {} : { retryAfterSeconds: Math.ceil(admission.delayMs / 1000) }),
            }
          }
          if (!await sleep(Math.min(waitMs, maxTimerMs), signal)) return { kind: 'cancelled' }
          continue
        }

        const attempt = ++attempts
        let rateDelay = 0
        let observedRateLimit: { rateLimitSource: 'upstream'; retryAfterSeconds?: number } | undefined
        const result = await readNdrJson(request, apiKey, params, Math.min(timeoutMs, remaining), {
          signal,
          onResponseSettled: limiter.trackResponse?.(credentialId),
          onRateLimit(seconds) {
            observedRateLimit = { rateLimitSource: 'upstream', retryAfterSeconds: seconds }
            rateDelay = seconds === undefined ? backoff(attempt) : seconds * 1000
            limiter.imposeCooldown(credentialId, rateDelay)
          },
        })
        if (signal?.aborted) return { kind: 'cancelled' }

        const timeLeft = deadline - now()
        if (timeLeft <= 0) return { kind: 'timeout', ...observedRateLimit }
        if (result.kind === 'http_failure' && result.status === 429 && !result.redirected) {
          if (attempt >= maxAttempts || rateDelay >= timeLeft
            || (deferRateLimit && result.retryAfterSeconds !== undefined)) {
            return { ...result, rateLimitSource: 'upstream' }
          }
          // Every retry goes through admission again and observes shared cooldown.
          continue
        }
        if (attempt >= maxAttempts || !isRetryable(result)) return result
        const delay = backoff(attempt)
        if (delay >= timeLeft) return result
        if (!await sleep(delay, signal)) return { kind: 'cancelled' }
      }
    },
  }
}

// Shared across all default application clients and manual read entry points.
export const sharedTmsReliability = createTmsReliability()
