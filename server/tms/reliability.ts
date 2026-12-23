import { createHmac, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { poolOptions } from '../db.ts'
import { ConfigurationError, persistenceConfig } from '../persistence/protection.ts'
import type { CoordinationFailure } from './postgres-rate-limiter.ts'
import { databaseFailure, postgresLimiter } from './postgres-rate-limiter.ts'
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
  | { kind: CoordinationFailure; status?: undefined; variables?: string[] }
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
  limiter?: AttemptLimiter | ReturnType<typeof postgresLimiter>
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
      const credentialId = 'fingerprint' in limiter
        ? limiter.fingerprint(apiKey)
        : createHmac('sha256', fingerprintSecret).update(apiKey).digest('hex')
      let attempts = 0

      while (true) {
        if (signal?.aborted) return { kind: 'cancelled' }
        if (deadline - now() < 1) return { kind: 'timeout' }

        let admission
        try {
          const reservation = limiter.tryAcquire(credentialId, priority)
          admission = reservation instanceof Promise
            ? await boundedAdmission(reservation, deadline - now(), signal) : reservation
        } catch (error) {
          if (signal?.aborted) return { kind: 'cancelled' }
          if (deadline - now() < 1) return { kind: 'timeout' }
          return { kind: 'fingerprint' in limiter ? databaseFailure(error) : 'unavailable' }
        }
        // Include PostgreSQL coordination time before deciding whether to dispatch.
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
          onResponseSettled: 'trackResponse' in limiter ? limiter.trackResponse?.(credentialId) : undefined,
          onRateLimit(seconds) {
            observedRateLimit = { rateLimitSource: 'upstream', retryAfterSeconds: seconds }
            rateDelay = seconds === undefined ? backoff(attempt) : seconds * 1000
            return limiter.imposeCooldown(credentialId, rateDelay)
          },
        })
        if (signal?.aborted) return { kind: 'cancelled' }

        if (result.kind === 'timeout' && observedRateLimit) {
          return { kind: 'http_failure', status: 429, redirected: false, ...observedRateLimit,
            cooldownError: 'quota_coordination_unavailable' }
        }
        if (result.kind === 'http_failure' && result.cooldownError) return { ...result, rateLimitSource: 'upstream' }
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

async function boundedAdmission<T>(reservation: Promise<T>, remaining: number, signal?: AbortSignal) {
  const controller = new AbortController()
  const abort = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  const cutoff = sleepUntilReady(Math.min(maxTimerMs, Math.ceil(remaining)), abort).then(() => {
    throw Error('Admission interrupted')
  })
  try {
    return await Promise.race([reservation, cutoff])
  } finally {
    controller.abort()
  }
}

// Separate bounded capacity: no checkout depends on releasing a scan's session lock.
let coordinated: TmsReliability | undefined
export const sharedTmsReliability: TmsReliability = {
  async read(...args) {
    try {
      if (!coordinated) {
        if (!process.env.DATABASE_URL?.trim()) return { kind: 'missing_configuration', variables: ['DATABASE_URL'] }
        const config = persistenceConfig(process.env,'quota')
        const pool = new Pool({
          ...poolOptions(process.env.DATABASE_URL ?? '', process.env.PG_CA_FILE),
          max: 2, allowExitOnIdle: true, statement_timeout: 2500, lock_timeout: 1500, connectionTimeoutMillis: 2500,
        })
        pool.on('error', () => console.error('Quota connection unavailable'))
        coordinated = createTmsReliability({ limiter: postgresLimiter(pool, config) })
      }
      return await coordinated.read(...args)
    } catch (error) {
      if (error instanceof ConfigurationError) return { kind: error.kind, variables: error.variables }
      if (!coordinated) return { kind: 'invalid_configuration', variables: ['DATABASE_URL', 'PG_CA_FILE'] }
      return { kind: 'quota_coordination_unavailable' }
    }
  },
}
