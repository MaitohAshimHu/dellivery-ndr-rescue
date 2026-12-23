const windowMs = 60_000

export type RequestPriority = 'interactive' | 'background'

export type RateLimitSource = 'local' | 'upstream' | 'unknown'

export type Admission = { kind: 'admitted' } | {
  kind: 'deferred'
  delayMs: number
  source?: RateLimitSource
  // False when delayMs is just a recheck interval for unresolved capacity.
  delayKnown?: false
}

// Reserve atomically immediately before dispatch. The identifier is an opaque
// credential fingerprint. Admission consumes a slot even if cancellation or
// deadline expiry wins the final pre-dispatch check. Tracking a response ends
// when fetch settles, independently of the caller's timeout. Only admitted
// attempts may impose cooldowns.
export interface AttemptLimiter {
  tryAcquire(credentialId: string, priority: RequestPriority): Admission
  trackResponse?(credentialId: string): () => void
  imposeCooldown(credentialId: string, delayMs: number): void
}

interface CredentialWindow {
  attempts: number[]
  cooldownUntil: number
  pending: number
}

export function createInProcessLimiter(options: {
  now?: () => number
  maxCredentials?: number
} = {}): AttemptLimiter {
  const now = options.now ?? (() => performance.now())
  const maxCredentials = options.maxCredentials ?? 4096
  if (!Number.isInteger(maxCredentials) || maxCredentials < 1 || maxCredentials > 4096) {
    throw new RangeError('Invalid limiter capacity')
  }
  const windows = new Map<string, CredentialWindow>()
  // A transport can ignore abort and report a 429 after its minute expires.
  // Keep those fingerprints separate from the active request windows.
  const late = new Map<string, CredentialWindow>()

  function expiresAt(window: CredentialWindow): number {
    const latest = window.attempts.at(-1)
    return Math.max(window.cooldownUntil, latest === undefined ? 0 : latest + windowMs)
  }

  function prune(time: number) {
    // No idle timers. Reclaim expired windows on access and never evict active
    // quota or cooldown state just to make room for a new credential.
    for (const [id, window] of late) {
      if (!window.pending && window.cooldownUntil <= time) late.delete(id)
    }
    for (const [id, window] of windows) {
      if (expiresAt(window) > time) continue
      if (window.pending) {
        // If both tables fill, retain the outstanding reservation in place.
        if (late.size >= maxCredentials) continue
        window.attempts = []
        late.set(id, window)
      }
      windows.delete(id)
    }
  }

  return {
    tryAcquire(credentialId, priority) {
      const time = now()
      prune(time)
      let window = windows.get(credentialId)
      if (!window) {
        const previous = late.get(credentialId)
        if (previous && previous.cooldownUntil > time) {
          return { kind: 'deferred', delayMs: previous.cooldownUntil - time, source: 'upstream' }
        }
        if (windows.size >= maxCredentials) {
          const nextExpiry = Math.min(...Array.from(windows.values(), expiresAt))
          // A pending response has no known completion time. Recheck in a second.
          return nextExpiry > time
            ? { kind: 'deferred', delayMs: nextExpiry - time, source: 'local' }
            : { kind: 'deferred', delayMs: 1000, source: 'local', delayKnown: false }
        }
        window = previous ?? { attempts: [], cooldownUntil: 0, pending: 0 }
        late.delete(credentialId)
        windows.set(credentialId, window)
      }
      window.attempts = window.attempts.filter(attempt => attempt > time - windowMs)
      const limit = priority === 'background' ? 24 : 30
      // Background calls may consume only the first 24 slots of the total
      // window. Waiting callers reserve nothing until they actually dispatch.
      const blockingAttempt = window.attempts[window.attempts.length - limit]
      const eligibleAt = Math.max(window.cooldownUntil, blockingAttempt === undefined ? time : blockingAttempt + windowMs)
      if (eligibleAt > time) {
        return {
          kind: 'deferred', delayMs: eligibleAt - time,
          source: eligibleAt === window.cooldownUntil ? 'upstream' : 'local',
        }
      }
      window.attempts.push(now())
      return { kind: 'admitted' }
    },

    trackResponse(credentialId) {
      const window = windows.get(credentialId)
      if (!window) throw new Error('Response tracking requires an admitted attempt')
      window.pending++
      return () => { window.pending-- }
    },

    imposeCooldown(credentialId, delayMs) {
      const time = now()
      prune(time)
      const window = windows.get(credentialId) ?? late.get(credentialId)
      const until = time + delayMs
      if (window) {
        window.cooldownUntil = Math.max(window.cooldownUntil, until)
      } else if (late.size < maxCredentials && delayMs > 0) {
        late.set(credentialId, { attempts: [], cooldownUntil: until, pending: 0 })
      }
    },
  }
}
