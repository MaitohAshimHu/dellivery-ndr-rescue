import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDemoAutomation,
  defaultAutomationIntervalMs,
  maxAutomationIntervalMs,
  minAutomationIntervalMs,
  resolveDemoAutomationPlan,
  startDemoAutomation,
  stopDemoAutomation,
} from '../server/demo-automation.ts'
import { openingReasons } from '../server/ndr-policy.ts'
import { localSyntheticTenant } from '../server/persistence/demo-binding.ts'

const validKeys = {
  IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}

const baseConfiguredEnv = {
  ...validKeys,
  DATABASE_URL: 'postgresql://ndr@127.0.0.1:5432/rescue_demo',
  DEMO_AUTOMATION_ENABLED: 'true',
  DEMO_CHAT_ENABLED: 'true',
  TMS_DEMO_TENANT_ID: 'demo-tenant-a',
  TMS_API_KEY: 'SYNTHETIC-TMS-KEY-21B',
}

const baseSyntheticEnv = {
  ...validKeys,
  DATABASE_URL: 'postgresql://ndr@127.0.0.1:5432/rescue_demo_local',
  DEMO_AUTOMATION_ENABLED: 'true',
  DEMO_AUTOMATION_SYNTHETIC: 'true',
  DEMO_SEED_ALLOW_SYNTHETIC: 'true',
  DEMO_CHAT_ENABLED: 'true',
  HOST: '127.0.0.1',
  BROWSER_AUTH_ORIGIN: 'http://127.0.0.1:3100',
  BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'true',
  NODE_ENV: 'development',
}

afterEach(async () => {
  await stopDemoAutomation()
})

describe('demo automation admission policy and configuration', () => {
  it('defaults off silently when DEMO_AUTOMATION_ENABLED is unset, empty, or false', () => {
    for (const flag of [undefined, '', 'false']) {
      expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_AUTOMATION_ENABLED: flag }))
        .toEqual({ enabled: false })
    }
  })

  it('fails closed on malformed DEMO_AUTOMATION_ENABLED, DEMO_CHAT_ENABLED, or DEMO_AUTOMATION_SYNTHETIC values', () => {
    for (const flag of ['1', 'TRUE', 'yes', ' true']) {
      expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_AUTOMATION_ENABLED: flag })).toMatchObject({
        enabled: false,
        error: 'invalid_configuration',
        variables: ['DEMO_AUTOMATION_ENABLED'],
      })
    }
    for (const flag of ['1', 'TRUE', 'yes']) {
      expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_CHAT_ENABLED: flag })).toMatchObject({
        enabled: false,
        error: 'invalid_configuration',
        variables: ['DEMO_CHAT_ENABLED'],
      })
    }
    for (const flag of ['1', 'TRUE', 'yes']) {
      expect(resolveDemoAutomationPlan({ ...baseSyntheticEnv, DEMO_AUTOMATION_SYNTHETIC: flag })).toMatchObject({
        enabled: false,
        error: 'invalid_configuration',
        variables: ['DEMO_AUTOMATION_SYNTHETIC'],
      })
    }
  })

  it('refuses automation when DEMO_CHAT_ENABLED is disabled', () => {
    for (const flag of [undefined, '', 'false']) {
      expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_CHAT_ENABLED: flag })).toMatchObject({
        enabled: false,
        error: 'demo_chat_disabled',
        variables: ['DEMO_CHAT_ENABLED'],
      })
    }
  })

  it('validates real configured demo tenant binding without requiring DEMO_TMS_ENABLED=true', () => {
    const plan = resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_TMS_ENABLED: 'false' })
    expect(plan.enabled).toBe(true)
    if (!plan.enabled) return
    expect(plan.mode).toBe('configured')
    expect(plan.binding.tenant).toBe('demo-tenant-a')
    expect(plan.binding.credentialFingerprint).toHaveLength(32)
    expect(plan.intervalMs).toBe(defaultAutomationIntervalMs)
    expect(plan.config.reminderMs).toBe(900_000)
    expect(plan.config.handoffMs).toBe(900_000)
    expect(plan.acceleratedTiming).toBe(false)
  })

  it('fails closed on missing, partial, or malformed real demo tenant configuration without synthetic fallback', () => {
    expect(resolveDemoAutomationPlan({
      ...baseConfiguredEnv,
      TMS_DEMO_TENANT_ID: undefined,
      TMS_API_KEY: undefined,
    })).toMatchObject({ enabled: false, error: 'missing_configuration', variables: ['TMS_DEMO_TENANT_ID', 'TMS_API_KEY'] })

    expect(resolveDemoAutomationPlan({
      ...baseConfiguredEnv,
      TMS_API_KEY: undefined,
    })).toMatchObject({ enabled: false, error: 'missing_configuration', variables: ['TMS_API_KEY'] })

    expect(resolveDemoAutomationPlan({
      ...baseConfiguredEnv,
      TMS_DEMO_TENANT_ID: ' demo-tenant-a ',
    })).toMatchObject({ enabled: false, error: 'invalid_configuration' })

    expect(resolveDemoAutomationPlan({
      ...baseConfiguredEnv,
      TMS_API_KEY: 'bad key with spaces',
    })).toMatchObject({ enabled: false, error: 'invalid_configuration' })
  })

  it('allows explicit local synthetic mode only with all loopback and non-production guards', () => {
    const plan = resolveDemoAutomationPlan({
      ...baseSyntheticEnv,
      REMINDER_DELAY_MS: '30000',
      HANDOFF_DELAY_MS: '30000',
      DEMO_AUTOMATION_INTERVAL_MS: '2000',
    })
    expect(plan.enabled).toBe(true)
    if (!plan.enabled) return
    expect(plan.mode).toBe('synthetic')
    expect(plan.binding.tenant).toBe(localSyntheticTenant)
    expect(plan.intervalMs).toBe(2000)
    expect(plan.acceleratedTiming).toBe(true)

    const refusals: Record<string, string | undefined>[] = [
      { DEMO_SEED_ALLOW_SYNTHETIC: 'false' },
      { DEMO_SEED_ALLOW_SYNTHETIC: undefined },
      { NODE_ENV: 'production' },
      { NODE_ENV: 'staging' },
      { EVAL_ENABLED: 'true' },
      { DEMO_TMS_ENABLED: 'true' },
      { TMS_POLL_ENABLED: 'true' },
      { TMS_DEMO_TENANT_ID: 'demo-other' },
      { TMS_API_KEY: 'SYNTHETIC-OTHER' },
      { HOST: '0.0.0.0' },
      { HOST: undefined },
      { BROWSER_AUTH_ORIGIN: 'https://prod.example.invalid' },
      { BROWSER_AUTH_ALLOW_LOOPBACK_HTTP: 'false' },
      { DATABASE_URL: 'postgresql://ndr@db.example.invalid/rescue_demo_local' },
      { DATABASE_URL: 'postgresql://ndr@127.0.0.1:5432/rescue_prod' },
      { DATABASE_URL: 'postgresql://ndr@127.0.0.1:5432/rescue_demo_local?sslmode=disable' },
      { DATABASE_URL: 'postgresql://ndr@localhost:5432/rescue_demo_local' },
      { PG_CA_FILE: '/tmp/nonexistent-ca.pem' },
    ]
    for (const override of refusals) {
      expect(resolveDemoAutomationPlan({ ...baseSyntheticEnv, ...override }).enabled, JSON.stringify(override)).toBe(false)
    }
  })

  it('validates DEMO_AUTOMATION_INTERVAL_MS and delay bounds strictly', () => {
    for (const bad of ['0', '-1', '999', '300001', '1.5', '1e3', ' 5000', 'abc']) {
      expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_AUTOMATION_INTERVAL_MS: bad }), bad).toMatchObject({
        enabled: false,
        error: 'invalid_configuration',
        variables: ['DEMO_AUTOMATION_INTERVAL_MS'],
      })
    }
    for (const ok of [String(minAutomationIntervalMs), String(maxAutomationIntervalMs)]) {
      const plan = resolveDemoAutomationPlan({ ...baseConfiguredEnv, DEMO_AUTOMATION_INTERVAL_MS: ok })
      expect(plan.enabled).toBe(true)
    }
    expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, REMINDER_DELAY_MS: '0' })).toMatchObject({
      enabled: false,
      error: 'invalid_configuration',
      variables: ['REMINDER_DELAY_MS'],
    })
    expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, HANDOFF_DELAY_MS: 'invalid' })).toMatchObject({
      enabled: false,
      error: 'invalid_configuration',
      variables: ['HANDOFF_DELAY_MS'],
    })
    expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, DATABASE_URL: '' })).toMatchObject({
      enabled: false,
      error: 'missing_configuration',
      variables: ['DATABASE_URL'],
    })
    expect(resolveDemoAutomationPlan({ ...baseConfiguredEnv, IDENTITY_HMAC_KEY: '' })).toMatchObject({
      enabled: false,
      error: 'missing_configuration',
      variables: ['IDENTITY_HMAC_KEY'],
    })
  })

  it('prevents overlapping ticks, survives thrown errors, backs off on DB outage, and closes pool cleanly on stop', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      let resolveFirst: (() => void) | undefined
      let closed = 0
      const runTick = vi.fn(async (_signal: AbortSignal) => {
        calls++
        if (calls === 1) {
          await new Promise<void>(resolve => { resolveFirst = resolve })
          throw Error('SYNTHETIC_TICK_FAILURE')
        }
        if (calls === 2) {
          return {
            worker: 'demo_automation' as const,
            mode: 'synthetic' as const,
            status: 'unavailable' as const,
            error: 'database_unavailable' as const,
            opened: 0, open_existing: 0, open_ineligible: 0, open_failed: 0,
            jobs_expired_completed: 0, jobs_due_completed: 0, jobs_skipped: 0, jobs_review: 0, jobs_failed: 0,
            duration_ms: 1,
          }
        }
        return {
          worker: 'demo_automation' as const,
          mode: 'synthetic' as const,
          status: 'ok' as const,
          opened: 1, open_existing: 0, open_ineligible: 0, open_failed: 0,
          jobs_expired_completed: 0, jobs_due_completed: 0, jobs_skipped: 0, jobs_review: 0, jobs_failed: 0,
          duration_ms: 1,
        }
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const controller = createDemoAutomation({
        mode: 'synthetic',
        intervalMs: 1000,
        initialDelayMs: 100,
        tickBudgetMs: 5000,
        runTick,
        close: async () => { closed++ },
      })
      controller.start()
      controller.start()
      await vi.advanceTimersByTimeAsync(100)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls).toBe(1)
      resolveFirst?.()
      await Promise.resolve()
      await Promise.resolve()
      // Thrown error triggers outageStreak=1 -> 2000 ms backoff (2x intervalMs).
      await vi.advanceTimersByTimeAsync(1500)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(calls).toBe(2)
      // Second outage triggers outageStreak=2 -> 4000 ms backoff (4x intervalMs).
      await vi.advanceTimersByTimeAsync(3500)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(500)
      expect(calls).toBe(3)
      // Warning never contains raw thrown message sentinel.
      expect(warn.mock.calls.flat().join(' ')).not.toContain('SYNTHETIC_TICK_FAILURE')
      expect(log).toHaveBeenCalled()
      await controller.stop()
      await controller.stop()
      expect(closed).toBe(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls).toBe(3)
      warn.mockRestore()
      log.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts an in-flight tick on stop before closing its pool', async () => {
    const events: string[] = []
    let signalAborted = false
    const controller = createDemoAutomation({
      mode: 'synthetic',
      intervalMs: 1000,
      initialDelayMs: 10,
      tickBudgetMs: 5000,
      runTick: async signal => {
        events.push('tick_start')
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            signalAborted = true
            events.push('tick_aborted')
            resolve()
          }, { once: true })
        })
        return {
          worker: 'demo_automation',
          mode: 'synthetic',
          status: 'aborted',
          opened: 0, open_existing: 0, open_ineligible: 0, open_failed: 0,
          jobs_expired_completed: 0, jobs_due_completed: 0, jobs_skipped: 0, jobs_review: 0, jobs_failed: 0,
          duration_ms: 1,
        }
      },
      close: async () => { events.push('pool_closed') },
    })
    controller.start()
    await new Promise(resolve => setTimeout(resolve, 30))
    await controller.stop()
    expect(signalAborted).toBe(true)
    expect(events).toEqual(['tick_start', 'tick_aborted', 'pool_closed'])
  })

  it('keeps db/014.sql and demo-opening.ts aligned with openingReasons', () => {
    const migration = readFileSync(new URL('../db/014.sql', import.meta.url), 'utf8')
    const opening = readFileSync(new URL('../server/persistence/demo-opening.ts', import.meta.url), 'utf8')
    for (const reason of openingReasons) {
      expect(migration).toContain(`'${reason}'`)
      expect(opening).toContain(`'${reason}'`)
    }
  })

  it('avoids launching duplicate singleton workers and leaves HTTP alive on invalid config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(startDemoAutomation({ DEMO_AUTOMATION_ENABLED: 'false' })).toBeUndefined()
      expect(warn).not.toHaveBeenCalled()
      expect(startDemoAutomation({ DEMO_AUTOMATION_ENABLED: 'true', DEMO_CHAT_ENABLED: 'false' })).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('demo_chat_disabled')
      const first = startDemoAutomation({ ...baseSyntheticEnv, REMINDER_DELAY_MS: '30000', HANDOFF_DELAY_MS: '30000' })
      const second = startDemoAutomation({ ...baseSyntheticEnv, REMINDER_DELAY_MS: '30000', HANDOFF_DELAY_MS: '30000' })
      expect(first).toBeDefined()
      expect(second).toBe(first)
      expect(log).toHaveBeenCalledTimes(1)
      expect(log.mock.calls[0]?.[0]).toContain('"accelerated_timing":true')
      await first?.stop()
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })
})
