import type { Pool } from 'pg'
import type { Config } from '../persistence/protection.ts'
import type { Admission, RequestPriority } from './rate-limiter.ts'

export type CoordinationFailure =
  | 'missing_configuration'
  | 'invalid_configuration'
  | 'migration_required'
  | 'database_unavailable'
  | 'quota_coordination_unavailable'

export function databaseFailure(error: unknown) {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  if (['42P01', '42703', '42883'].includes(code)) return 'migration_required'
  if (/^(08|28|57P0|ECONN|ETIMEDOUT|EAI_|ENOTFOUND|3D000|53300)/.test(code)) return 'database_unavailable'
  return 'quota_coordination_unavailable'
}

export function postgresLimiter(pool: Pool, config: Config) {
  // A failed cooldown write must also block the observing process until it can persist the delay.
  const outstanding = new Map<string, number>()
  // Under extreme load prefer blocking every local read to dropping a live embargo.
  let overflowUntil = 0

  async function persist(id: string, delayMs: number) {
    await pool.query(
      `INSERT INTO tms_rate_limits(quota_ref,cooldown_until_ms)
      VALUES (decode($1,'hex'),extract(epoch FROM clock_timestamp())*1000+$2::numeric)
      ON CONFLICT (quota_ref) DO UPDATE SET updated_at=clock_timestamp(),
        cooldown_until_ms=greatest(tms_rate_limits.cooldown_until_ms,excluded.cooldown_until_ms)`,
      [id, delayMs],
    )
  }

  async function imposeCooldown(id: string, delayMs: number) {
    const until = Math.max(outstanding.get(id) ?? 0, performance.now() + delayMs)
    if (!outstanding.has(id) && outstanding.size >= 4096) {
      for (const [key, deadline] of outstanding) if (deadline <= performance.now()) outstanding.delete(key)
    }
    if (!outstanding.has(id) && outstanding.size >= 4096) {
      overflowUntil = Math.max(overflowUntil, until)
    } else {
      outstanding.set(id, until)
    }
    await persist(id, Math.max(delayMs, Math.ceil(until - performance.now())))
    if (outstanding.get(id) === until) outstanding.delete(id)
  }

  async function tryAcquire(id: string, priority: RequestPriority): Promise<Admission> {
    if (overflowUntil > performance.now()) throw Error('Quota coordination unavailable')
    const until = outstanding.get(id)
    if (until !== undefined) {
      await persist(id, Math.max(0, Math.ceil(until - performance.now())))
      if (outstanding.get(id) === until) outstanding.delete(id)
    }
    const result = await pool.query<{ source: 'local' | 'upstream' | 'admitted'; delay_ms: string }>(
      "SELECT * FROM reserve_tms_attempt(decode($1,'hex'),$2)",
      [id, priority === 'background' ? 24 : 30],
    )
    const row = result.rows[0]!
    if (row.source === 'admitted') return { kind: 'admitted' }
    return { kind: 'deferred', source: row.source, delayMs: Number(row.delay_ms) }
  }

  return {
    fingerprint: (apiKey: string) => config.digest('quota', apiKey).toString('hex'),
    tryAcquire,
    imposeCooldown,
  }
}
