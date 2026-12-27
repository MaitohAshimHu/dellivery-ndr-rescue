import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDemoAutomation,
  defaultAutomationIntervalMs,
  maxAutomationIntervalMs,
  minAutomationIntervalMs,
  resolveDemoAutomationPlan,
  runDemoAutomationTick,
  defaultOpeningBatchLimit,
  type OpeningCursor,
  startDemoAutomation,
  stopDemoAutomation,
} from '../server/demo-automation.ts'
import * as openings from '../server/persistence/demo-opening.ts'
import * as jobs from '../server/persistence/jobs.ts'
import type { Store } from '../server/persistence/records.ts'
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

// Exercise the real controller and tick. Only the persistence operations and
// elapsed work are simulated. This is a scheduler model, not a DB benchmark.
it('drains 550 eligible openings alongside 550 due jobs, then resumes normal polling', async () => {
  const count = 550
  const baseline = (Math.ceil(count / defaultOpeningBatchLimit) - 1) * defaultAutomationIntervalMs
  expect(baseline).toBe(2_055_000)
  const binding = { tenant: 'synthetic-burst', credentialFingerprint: randomBytes(32) }
  const store = { pool: { query: async () => ({ rows: [{ credential_fingerprint: binding.credentialFingerprint }] }) } } as unknown as Store
  const backlog = Array.from({ length: count }, (_, i) => ({ ndrId: String(i).padStart(3, '0'), receivedAt: '2026-12-27' }))
  const opened = new Set<string>()
  const completed = new Set<string>()
  const ticks: number[] = []
  let cursor: OpeningCursor | null = null
  let duplicates = 0
  vi.useFakeTimers({ now: 0 })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(openings, 'listEligibleDemoNdrs').mockImplementation(async (_, __, { limit, after }) =>
    backlog.filter(item => !opened.has(item.ndrId) && (!after || item.ndrId > after.ndrId)).slice(0, limit))
  vi.spyOn(openings, 'openDemoConversation').mockImplementation(async (_, __, id) => {
    if (opened.has(id)) duplicates++
    opened.add(id)
    return 'created'
  })
  vi.spyOn(jobs, 'claimNextJob').mockImplementation(async (_, tenant, options) => {
    if (options?.source !== 'due' || completed.size >= count) return { kind: 'empty' }
    const id = String(completed.size)
    const job = (completed.size % 2 ? 'handoff-' : 'reminder-') + id
    return { kind: 'leased', job: { ...tenant, id, lease: 'synthetic', job } }
  })
  vi.spyOn(jobs, 'completeJob').mockImplementation(async (_, claim) => {
    if (completed.has(claim.job)) duplicates++
    completed.add(claim.job)
    return true
  })
  const worker = createDemoAutomation({
    mode: 'synthetic', intervalMs: defaultAutomationIntervalMs,
    async runTick(signal) {
      ticks.push(Date.now())
      await new Promise(resolve => setTimeout(resolve, 500))
      const result = await runDemoAutomationTick({ ...store, signal }, binding, { mode: 'synthetic', cursor })
      cursor = result.nextCursor
      return result.summary
    },
  })
  try {
    worker.start()
    await vi.advanceTimersByTimeAsync(1_500)
    expect([opened.size, completed.size]).toEqual([4, 4])
    await vi.advanceTimersByTimeAsync(342_499)
    expect([opened.size, completed.size]).toEqual([548, 548])
    await vi.advanceTimersByTimeAsync(1)
    expect(ticks).toHaveLength(138)
    expect([opened.size, completed.size, duplicates]).toEqual([550, 550, 0])
    expect([...completed].filter(id => id.startsWith('handoff-'))).toHaveLength(275)
    await vi.advanceTimersByTimeAsync(defaultAutomationIntervalMs - 1)
    expect(ticks).toHaveLength(138)
    await vi.advanceTimersByTimeAsync(501)
    expect(ticks.at(-1)).toBe(359_000)
    expect([opened.size, completed.size, duplicates]).toEqual([550, 550, 0])
  } finally {
    await worker.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it.each(['ineligible', 'failed', 'due', 'poison', 'tail', 'custom', 'outage'])('checks progress per saturated batch (%s)', async scenario => {
  const binding = { tenant: 'synthetic', credentialFingerprint: randomBytes(32) }
  const store = { pool: { query: async () => ({ rows: [{ credential_fingerprint: binding.credentialFingerprint }] }) } } as unknown as Store
  const limit = scenario === 'custom' ? 2 : 4
  const count = scenario === 'tail' ? 3 : limit
  vi.spyOn(openings, 'listEligibleDemoNdrs').mockResolvedValue(Array.from({ length: count },
    (_, i) => ({ ndrId: String(i), receivedAt: '2026-12-27' })))
  vi.spyOn(openings, 'openDemoConversation').mockImplementation(async (_, __, id) => {
    if (scenario === 'outage') throw Object.assign(Error(), { code: 'ECONNREFUSED' })
    if (scenario === 'poison' || scenario === 'due' || (id === '3' && scenario === 'failed')) throw Error()
    return id === '3' ? 'ineligible' : 'created'
  })
  vi.spyOn(jobs, 'claimNextJob').mockImplementation(async (_, ref, options) =>
    scenario === 'due' && options?.source === 'due'
      ? { kind: 'leased', job: { ...ref, id: randomBytes(4).toString('hex'), lease: 'test', job: 'test' } }
      : { kind: 'empty' })
  vi.spyOn(jobs, 'completeJob').mockResolvedValue(true)
  try {
    for (let pass = 0; pass < 2; pass++) {
      const { summary } = await runDemoAutomationTick(store, binding, { mode: 'synthetic', openingLimit: limit, dueJobLimit: 2 })
      expect(summary.catch_up).toBe(!['tail', 'poison', 'outage'].includes(scenario))
      if (scenario === 'outage') expect(summary.status).toBe('unavailable')
      if (scenario === 'due') expect(summary.jobs_due_completed).toBe(2)
      if (scenario === 'ineligible' || scenario === 'failed') expect(summary.opened).toBe(3)
    }
  } finally { vi.restoreAllMocks() }
})

it('runs sandbox maintenance steps sequentially with max concurrency 1 and survives individual step failures', async () => {
  const { runSandboxMaintenancePass } = await import('../server/demo-automation.ts')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const config = persistenceConfig(validKeys)
  const desk = {
    access: {
      store: { pool: {} as Store['pool'], config, demoCredential: { tenant: 'sandbox-desk-' + '0'.repeat(64), apiKey: 'synth-key' } },
    },
    clients: { delivery: {} },
  } as never
  const events: string[] = []
  let active = 0
  let peak = 0
  const track = async (name: string, fail = false) => {
    active++
    peak = Math.max(peak, active)
    events.push(`start:${name}`)
    await new Promise(resolve => setTimeout(resolve, 10))
    events.push(`end:${name}`)
    active--
    if (fail) throw Error(`boom:${name}`)
  }
  await expect(runSandboxMaintenancePass(desk, {
    delivery: async (_s, _c, scopes, options) => {
      expect(scopes).toEqual({ demo: true, evaluator: false })
      expect(options).toEqual({ sequential: true })
      await track('delivery', true)
    },
    retire: async () => { await track('retire', false); return false },
    automate: async () => {
      await track('automate', false)
      return {
        summary: {
          worker: 'demo_automation', mode: 'configured', status: 'ok',
          opened: 0, open_existing: 0, open_ineligible: 0, open_failed: 0,
          jobs_expired_completed: 0, jobs_due_completed: 0, jobs_skipped: 0, jobs_review: 0, jobs_failed: 0,
          duration_ms: 0,
        },
        nextCursor: null,
      }
    },
  })).rejects.toThrow('Sandbox maintenance failed')
  expect(peak).toBe(1)
  expect(events).toEqual([
    'start:delivery', 'end:delivery',
    'start:retire', 'end:retire',
    'start:automate', 'end:automate',
  ])
})

it('runs deliveryWorkerPass recovery and opt-out targets sequentially without letting one failure suppress the rest', async () => {
  const { deliveryWorkerPass } = await import('../server/delivery-dispatch.ts')
  const actions = await import('../server/persistence/actions.ts')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const config = persistenceConfig(validKeys)
  const tenant = 'sandbox-desk-' + 'f'.repeat(64)
  const store: Store = {
    pool: {} as Store['pool'],
    config,
    demoCredential: { tenant, apiKey: 'synth-key' },
    budget: { signal: new AbortController().signal, deadlineMs: Date.now() + 10_000 },
  }
  let active = 0
  let peak = 0
  const events: string[] = []
  const step = async (label: string, fail = false) => {
    active++
    peak = Math.max(peak, active)
    events.push(`start:${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
    events.push(`end:${label}`)
    active--
    if (fail) throw Error(label)
  }
  const expiredSpy = vi.spyOn(actions, 'expiredDeliveryTargets').mockResolvedValue([
    { tenant, scope: 'demo', action: 'rec-1', kind: 'opt_out' },
    { tenant, scope: 'demo', action: 'rec-2', kind: 'opt_out' },
  ])
  const optOutSpy = vi.spyOn(actions, 'optOutTargets').mockResolvedValue([
    { tenant, scope: 'demo', action: 'opt-1' },
    { tenant, scope: 'demo', action: 'opt-2' },
  ])
  const recoverSpy = vi.spyOn(actions, 'recoverDeliveryAction').mockImplementation(async (_s, _t, _k, action) => {
    await step(action, action === 'rec-1' || action === 'opt-1')
    return true
  })
  const claimSpy = vi.spyOn(actions, 'claimAction').mockResolvedValue(null)
  try {
    await expect(deliveryWorkerPass(store, {} as never, { demo: true, evaluator: false }, { sequential: true }))
      .rejects.toThrow('Delivery maintenance incomplete')
    expect(peak).toBe(1)
    // Opt-out executes FIRST with a reserved sub-budget for recovery.
    expect(events).toEqual([
      'start:opt-1', 'end:opt-1',
      'start:opt-2', 'end:opt-2',
      'start:rec-1', 'end:rec-1',
      'start:rec-2', 'end:rec-2',
    ])
  } finally {
    expiredSpy.mockRestore()
    optOutSpy.mockRestore()
    recoverSpy.mockRestore()
    claimSpy.mockRestore()
  }
})

it('reserves recovery budget when opt-out stalls and keeps slow checkout/SQL bounded without leaked connections', async () => {
  const { deliveryWorkerPass } = await import('../server/delivery-dispatch.ts')
  const { budgetedTransaction } = await import('../server/db.ts')
  const actions = await import('../server/persistence/actions.ts')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const config = persistenceConfig(validKeys)
  const tenant = 'sandbox-desk-' + 'e'.repeat(64)

  // 1) Opt-out target stalls until its reserved sub-budget aborts; recovery STILL executes.
  const controller = new AbortController()
  const budgetMs = 150
  const deadlineMs = Date.now() + budgetMs
  const store: Store = {
    pool: {} as Store['pool'],
    config,
    demoCredential: { tenant, apiKey: 'synth-key' },
    signal: controller.signal,
    budget: { signal: controller.signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() },
  }
  const seen: string[] = []
  const optSpy = vi.spyOn(actions, 'optOutTargets').mockResolvedValue([{ tenant, scope: 'demo', action: 'slow-opt' }])
  const expSpy = vi.spyOn(actions, 'expiredDeliveryTargets').mockResolvedValue([{ tenant, scope: 'demo', action: 'fast-rec', kind: 'opt_out' }])
  const recSpy = vi.spyOn(actions, 'recoverDeliveryAction').mockImplementation(async (scoped, _t, _k, action) => {
    seen.push(action)
    if (action === 'slow-opt') {
      await new Promise<void>((_, reject) => {
        scoped.budget!.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      })
    }
    expect(scoped.budget!.signal.aborted).toBe(false)
    return true
  })
  const claimSpy = vi.spyOn(actions, 'claimAction').mockResolvedValue(null)
  try {
    await expect(deliveryWorkerPass(store, {} as never, { demo: true, evaluator: false }, { sequential: true }))
      .rejects.toThrow('Delivery maintenance incomplete')
    expect(seen).toEqual(['slow-opt', 'fast-rec'])
  } finally {
    optSpy.mockRestore()
    expSpy.mockRestore()
    recSpy.mockRestore()
    claimSpy.mockRestore()
  }

  // 2) Slow DB checkout times out cleanly and releases the late-acquired connection without invoking work.
  let lateResolve!: (client: { release: (discard?: boolean) => void }) => void
  const lateReleased: Array<boolean | undefined> = []
  let workCalled = false
  const latePool = {
    connect: () => new Promise(resolve => { lateResolve = resolve }),
  } as unknown as Store['pool']
  const ac1 = new AbortController()
  const dl1 = Date.now() + 25
  await expect(budgetedTransaction(latePool, { signal: ac1.signal, deadlineMs: dl1 }, async () => {
    workCalled = true
    return 'never'
  })).rejects.toThrow('Database deadline exceeded')
  lateResolve({ release(discard) { lateReleased.push(discard) } })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(workCalled).toBe(false)
  expect(lateReleased).toEqual([undefined])

  // 3) Slow SQL discards the in-flight connection and absorbs the late rejection.
  const discarded: Array<boolean | undefined> = []
  let failQuery!: (err: Error) => void
  const slowPool = {
    connect: async () => ({
      async query(sql: string) {
        if (sql === 'SLOW') return new Promise((_, reject) => { failQuery = reject })
        return { rows: [], rowCount: 0 }
      },
      release(discard?: boolean) { discarded.push(discard) },
    }),
  } as unknown as Store['pool']
  const ac2 = new AbortController()
  const dl2 = Date.now() + 25
  await expect(budgetedTransaction(slowPool, { signal: ac2.signal, deadlineMs: dl2 }, async client => {
    await client.query('SLOW')
  })).rejects.toThrow('Database deadline exceeded')
  failQuery(Error('socket destroyed after timeout'))
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(discarded).toEqual([true])

  // 4) Already-expired budget never connects inside claimNextJob or verifyTenantBinding.
  let connectCount = 0
  const expiredPool = {
    connect: async () => { connectCount++; throw Error('should not connect') },
    query: async () => { connectCount++; throw Error('should not query') },
  } as unknown as Store['pool']
  const expiredAc = new AbortController()
  expiredAc.abort()
  const expiredStore: Store = {
    pool: expiredPool,
    config,
    signal: expiredAc.signal,
    budget: { signal: expiredAc.signal, deadlineMs: Date.now() - 1 },
  }
  await expect(jobs.claimNextJob(expiredStore, { tenant, scope: 'demo' })).rejects.toThrow()
  const tickResult = await runDemoAutomationTick(expiredStore, { tenant, credentialFingerprint: Buffer.alloc(32) }, { mode: 'configured' })
  expect(tickResult.summary.status).toBe('aborted')
  expect(connectCount).toBe(0)
})

it('signals cancellation on sandbox maintenance shutdown and bounds cleanup wait', async () => {
  const { runSandboxMaintenancePass, startSandboxMaintenance } = await import('../server/demo-automation.ts')
  const { persistenceConfig } = await import('../server/persistence/protection.ts')
  const config = persistenceConfig(validKeys)
  const desk = {
    access: {
      store: { pool: {} as Store['pool'], config, demoCredential: { tenant: 'sandbox-desk-' + '0'.repeat(64), apiKey: 'synth-key' } },
    },
    clients: { delivery: {} },
  } as never

  // Pre-aborted shutdown signal skips all steps cleanly without throwing.
  const ac = new AbortController()
  ac.abort()
  const called: string[] = []
  await runSandboxMaintenancePass(desk, {
    signal: ac.signal,
    delivery: async () => { called.push('delivery') },
    retire: async () => { called.push('retire'); return false },
    automate: async () => {
      called.push('automate')
      return {
        summary: {
          worker: 'demo_automation', mode: 'configured', status: 'ok',
          opened: 0, open_existing: 0, open_ineligible: 0, open_failed: 0,
          jobs_expired_completed: 0, jobs_due_completed: 0, jobs_skipped: 0, jobs_review: 0, jobs_failed: 0,
          duration_ms: 0,
        },
        nextCursor: null,
      }
    },
  })
  expect(called).toEqual([])

  // Active maintenance pass receives abort signal on stop() and stop() returns within shutdownWaitMs.
  vi.useFakeTimers()
  let receivedSignal: AbortSignal | undefined
  let stop!: () => Promise<void>
  try {
    stop = startSandboxMaintenance(desk, {
      shutdownWaitMs: 50,
      runPass: async signal => {
        receivedSignal = signal
        await new Promise(() => {})
      },
    })!
    await vi.advanceTimersByTimeAsync(15_000)
    expect(receivedSignal?.aborted).toBe(false)
    const stopping = stop()
    expect(receivedSignal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(50)
    await stopping
  } finally {
    vi.useRealTimers()
  }
})
