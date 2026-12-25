import { createHmac, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { poolOptions } from '../db.ts'
import { ConfigurationError, persistenceConfig } from '../persistence/protection.ts'
import type { CoordinationFailure } from './postgres-rate-limiter.ts'
import { databaseFailure, postgresLimiter } from './postgres-rate-limiter.ts'
import { createInProcessLimiter } from './rate-limiter.ts'
import type { AttemptLimiter, RequestPriority, RateLimitSource } from './rate-limiter.ts'
import type { DeliveryAction } from './delivery-actions.ts'
import { postDeliveryJson, postAddressJson, postFixtureJson, postReattemptJson, readTmsJson } from './read-json.ts'
import type { ReadResult, ReadTarget, ReattemptWire } from './read-json.ts'
import { isValidApiKey, isValidShipmentAwb } from './request-values.ts'

export const maxAttemptTimeoutMs = 4000
// Allow time to commit the marker and begin the address POST after admission.
export const addressDispatchMarginMs = 100
const maxTimerMs = 2_147_483_647
const fingerprintSecret = randomBytes(32)

export interface OperationOptions {
  // Absolute Unix time in milliseconds. Convert it once to an elapsed budget.
  deadlineMs?: number
  timeoutMs?: number
  priority?: RequestPriority
  signal?: AbortSignal
}

type ReadOptions = OperationOptions & { maxAttempts?: 1 | 2 | 3; deferRateLimit?: boolean; stopOn429?: boolean }
type PinReadOptions = OperationOptions & { maxAttempts?: 1 | 3 }
type ShipmentReadOptions = ReadOptions & { beforeRead?: () => Promise<boolean> }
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

export interface ShipmentReliability extends TmsReliability {
  readShipment(request: typeof fetch, apiKey: string, awb: string, options?: ShipmentReadOptions): Promise<ReliableReadResult>
}

export type MutationResult = ReliableReadResult | { kind: 'not_dispatched'; status?: undefined }
export type ReattemptWriteOptions = OperationOptions & { readBody?: boolean }
export interface ReattemptReliability extends ShipmentReliability {
  writeReattempt(request: typeof fetch, apiKey: string, authorize: () => Promise<ReattemptWire | null>,
    options: ReattemptWriteOptions): Promise<MutationResult>
}
export interface SandboxReliability extends ReattemptReliability {
  readPin(request: typeof fetch, key: string, pin: string, options: PinReadOptions): Promise<ReliableReadResult>
  writeAddress: ReattemptReliability['writeReattempt']
  writeDelivery(request: typeof fetch, key: string, kind: DeliveryAction, authorize: () => Promise<ReattemptWire | null>,
    options: OperationOptions): Promise<MutationResult>
  createFixture(request: typeof fetch, apiKey: string, wire: Omit<ReattemptWire, 'awb'>,
    options: OperationOptions): Promise<MutationResult>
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
} = {}): SandboxReliability {
  const now = options.now ?? (() => performance.now())
  const sleep = options.sleep ?? sleepUntilReady
  const random = options.random ?? Math.random
  const limiter = options.limiter ?? createInProcessLimiter({ now })

  function backoff(attempt: number): number {
    return Math.ceil(300 * 2 ** (attempt - 1) * (0.5 + random()))
  }

  function fingerprint(apiKey: string) {
    return 'fingerprint' in limiter
      ? limiter.fingerprint(apiKey) : createHmac('sha256', fingerprintSecret).update(apiKey).digest('hex')
  }

  function admit(id: string, priority: RequestPriority, remaining: number, signal?: AbortSignal) {
    const reservation = limiter.tryAcquire(id, priority)
    return reservation instanceof Promise ? boundedAdmission(reservation, remaining, signal) : reservation
  }

  async function readTarget(request: typeof fetch, apiKey: string, target: ReadTarget, {
    timeoutMs = maxAttemptTimeoutMs, deadlineMs, priority = 'interactive', signal, maxAttempts = 3, deferRateLimit = false,
    beforeRead, stopOn429 = false,
  }: ShipmentReadOptions = {}): Promise<ReliableReadResult> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxAttemptTimeoutMs
      || (deadlineMs !== undefined && !Number.isFinite(deadlineMs))) return { kind: 'invalid_input' }

    const budget = deadlineMs === undefined ? timeoutMs : deadlineMs - Date.now()
    const deadline = now() + budget
    const credentialId = fingerprint(apiKey)
    let attempts = 0

    while (true) {
      if (signal?.aborted) return { kind: 'cancelled' }
      if (deadline - now() < 1) return { kind: 'timeout' }

      let admission
      try {
        const pending = admit(credentialId, priority, deadline - now(), signal)
        admission = pending instanceof Promise ? await pending : pending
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

      if (beforeRead && !await beforeRead()) return { kind: 'cancelled' }
      const fetchBudget = Math.floor(deadline - now())
      if (signal?.aborted) return { kind: 'cancelled' }
      if (fetchBudget < 1) return { kind: 'timeout' }
      const attempt = ++attempts
      let rateDelay = 0
      let observedRateLimit: { rateLimitSource: 'upstream'; retryAfterSeconds?: number } | undefined
      const result = await readTmsJson(request, apiKey, target, Math.min(timeoutMs, fetchBudget), {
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
          || stopOn429 || (deferRateLimit && result.retryAfterSeconds !== undefined)) {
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
  }

  async function mutate<Wire>(request: typeof fetch, apiKey: string, authorize: () => Promise<Wire | null>,
    send: (request: typeof fetch, key: string, wire: Wire, timeout: number,
      options: NonNullable<Parameters<typeof postReattemptJson>[4]>) => Promise<MutationResult>,
    { deadlineMs, signal, readBody, priority = 'interactive' }: ReattemptWriteOptions, marginMs = 0): Promise<MutationResult> {
    if (!isValidApiKey(apiKey) || deadlineMs === undefined || !Number.isFinite(deadlineMs)) return { kind: 'invalid_input' }
    const deadline = now() + (deadlineMs - Date.now())
    const remaining = () => Math.floor(deadline - now())
    if (signal?.aborted || remaining() <= marginMs) return { kind: 'not_dispatched' }
    const id = fingerprint(apiKey)
    let admission
    try {
      const pending = admit(id, priority, remaining(), signal)
      admission = pending instanceof Promise ? await pending : pending
    } catch (error) {
      if (signal?.aborted || remaining() <= marginMs) return { kind: 'not_dispatched' }
      return { kind: 'fingerprint' in limiter ? databaseFailure(error) : 'unavailable' }
    }
    if (signal?.aborted || remaining() <= marginMs) return { kind: 'not_dispatched' }
    if (admission.kind === 'deferred') return { kind: 'rate_limit', rateLimitSource: admission.source ?? 'unknown',
      retryAfterSeconds: admission.delayKnown === false ? undefined : Math.ceil(admission.delayMs / 1000) }
    const wire = await authorize()
    if (!wire || signal?.aborted || remaining() < 1) return { kind: 'not_dispatched' }
    let observedRateLimit: { rateLimitSource: 'upstream'; retryAfterSeconds?: number } | undefined
    const result = await send(request, apiKey, wire, Math.min(maxAttemptTimeoutMs, remaining()), {
      signal,
      readBody: readBody === true,
      onResponseSettled: 'trackResponse' in limiter ? limiter.trackResponse?.(id) : undefined,
      onRateLimit(seconds) {
        observedRateLimit = { rateLimitSource: 'upstream', ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) }
        return limiter.imposeCooldown(id, seconds === undefined ? backoff(1) : seconds * 1000)
      },
    })
    if (observedRateLimit && (result.kind === 'timeout' || result.kind === 'cancelled')) {
      return { kind: 'http_failure', status: 429, redirected: false, ...observedRateLimit,
        cooldownError: 'quota_coordination_unavailable' }
    }
    if (result.kind === 'http_failure' && result.status === 429 && !result.redirected) {
      return { ...result, rateLimitSource: 'upstream' }
    }
    return result
  }

  return {
    read(request, apiKey, params, options) {
      return readTarget(request, apiKey, { params }, options)
    },
    async readShipment(request, apiKey, awb, options) {
      if (!isValidApiKey(apiKey) || !isValidShipmentAwb(awb)) return { kind: 'invalid_input' }
      return readTarget(request, apiKey, { shipmentAwb: awb }, options)
    },
    writeReattempt(request, apiKey, authorize, options) {
      return mutate(request, apiKey, authorize, (fetch, key, wire, timeout, attempt) =>
        isValidShipmentAwb(wire.awb) ? postReattemptJson(fetch, key, wire, timeout, attempt)
          : Promise.resolve({ kind: 'invalid_input' as const }), options)
    },
    async readPin(request, key, pin, options) {
      if (!isValidApiKey(key) || !/^[1-9]\d{5}$/.test(pin)) return { kind: 'invalid_input' }
      // Only runtime checks opt into retries. Discovery gets one attempt per candidate.
      return readTarget(request, key, { pin }, { ...options, maxAttempts: options.maxAttempts === 3 ? 3 : 1, stopOn429: true })
    },
    writeAddress(request, key, authorize, options) {
      return mutate(request, key, authorize, (fetch, credential, wire, timeout, attempt) =>
        isValidShipmentAwb(wire.awb) ? postAddressJson(fetch, credential, wire, timeout, attempt)
          : Promise.resolve({ kind: 'invalid_input' as const }), options, addressDispatchMarginMs)
    },
    writeDelivery(request, key, kind, authorize, options) {
      return mutate(request, key, authorize, (fetch, credential, wire, timeout, attempt) =>
        isValidShipmentAwb(wire.awb) ? postDeliveryJson(fetch, credential, kind, wire, timeout, attempt)
          : Promise.resolve({ kind: 'invalid_input' as const }), options, addressDispatchMarginMs)
    },
    createFixture(request, apiKey, wire, options) {
      return mutate(request, apiKey, async () => wire, postFixtureJson, options)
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
let coordinated: SandboxReliability | undefined
async function coordinatedRead<T extends MutationResult>(run: (reliability: SandboxReliability) => Promise<T>):
  Promise<T | Extract<ReliableReadResult, { kind: CoordinationFailure }>> {
  try {
    if (!coordinated) {
      if (!process.env.DATABASE_URL?.trim()) return { kind: 'missing_configuration', variables: ['DATABASE_URL'] }
      const config = persistenceConfig(process.env,'quota')
      const pool = new Pool({
        ...poolOptions(process.env.DATABASE_URL ?? '', process.env.PG_CA_FILE),
        max: 2, allowExitOnIdle: true, statement_timeout: 2500, lock_timeout: 1500, connectionTimeoutMillis: 2500,
      })
      pool.on('error', () => console.error('quota_coordination_unavailable'))
      coordinated = createTmsReliability({ limiter: postgresLimiter(pool, config) })
    }
    return await run(coordinated)
  } catch (error) {
    if (error instanceof ConfigurationError) return { kind: error.kind, variables: error.variables }
    if (!coordinated) return { kind: 'invalid_configuration', variables: ['DATABASE_URL', 'PG_CA_FILE'] }
    return { kind: 'quota_coordination_unavailable' }
  }
}

export const sharedTmsReliability: SandboxReliability = {
  read(...args) {
    return coordinatedRead(reliability => reliability.read(...args))
  },
  readShipment(...args) {
    return coordinatedRead(reliability => reliability.readShipment(...args))
  },
  writeReattempt(...args) {
    return coordinatedRead(reliability => reliability.writeReattempt(...args))
  },
  readPin(...args) {
    return coordinatedRead(reliability => reliability.readPin(...args))
  },
  writeAddress(...args) {
    return coordinatedRead(reliability => reliability.writeAddress(...args))
  },
  writeDelivery(...args) {
    return coordinatedRead(reliability => reliability.writeDelivery(...args))
  },
  createFixture(...args) {
    return coordinatedRead(reliability => reliability.createFixture(...args))
  },
}
