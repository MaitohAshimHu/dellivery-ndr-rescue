import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createTmsClient } from '../server/tms/client.ts'
import { shipmentTimeline } from '../server/tms/reattempt.ts'
import { sharedTmsReliability } from '../server/tms/reliability.ts'
import type { MutationResult, SandboxReliability } from '../server/tms/reliability.ts'
import { describeSandboxShipment, sandboxFixtureBody, sandboxFixtureResponse, scheduleCount } from '../server/tms/sandbox.ts'
import { VerifyFailure } from './eval-verify.ts'
import type { ScheduleFixtureProvider } from './eval-verify.ts'
import { sanitizeActionSnapshot, type ActionFixtureProvider } from './eval-verify-actions.ts'

function checkQuota(result: MutationResult) {
  if (result.kind === 'rate_limit' || (result.kind === 'http_failure' && result.status === 429 && !result.redirected))
    throw new VerifyFailure('rate_limited')
}

export function sandboxActionFixtureProvider(request: typeof fetch = fetch,
  reliability: SandboxReliability = sharedTmsReliability): ActionFixtureProvider {
  const reader = createTmsClient({ fetch: request, reliability, deferRateLimit: true })
  return {
    async create(credential, reasonCode, budget) {
      const result = await reliability.createFixture(request, credential, {
        idempotencyKey: randomUUID(),
        body: sandboxFixtureBody(reasonCode),
      }, budget)
      checkQuota(result)
      const fixture = sandboxFixtureResponse.extend({ reason_code: z.string().optional() })
        .safeParse(result.kind === 'ok' && result.status === 201 ? result.body : null)
      if (!fixture.success) throw new VerifyFailure('fixture_invalid')
      return fixture.data.awb
    },
    lookup(apiKey, awb, budget) {
      return reader.lookupNdr({ ...budget, apiKey, awb })
    },
    async snapshot(kind, credential, awb, budget) {
      const result = await reliability.readShipment(request, credential, awb, { ...budget, deferRateLimit: true, stopOn429: true })
      checkQuota(result)
      return sanitizeActionSnapshot(kind, awb, result.status ?? null, result.kind === 'ok' ? result.body : null)
    },
  }
}

export function sandboxFixtureProvider(request: typeof fetch = fetch,
  reliability: SandboxReliability = sharedTmsReliability): ScheduleFixtureProvider {
  const reader = createTmsClient({ fetch: request, reliability, deferRateLimit: true })
  return {
    async create(credential, budget) {
      const result = await reliability.createFixture(request, credential, {
        idempotencyKey: randomUUID(),
        body: sandboxFixtureBody(),
      }, budget)
      checkQuota(result)
      const fixture = sandboxFixtureResponse.safeParse(result.kind === 'ok' && result.status === 201 ? result.body : null)
      if (!fixture.success) throw new VerifyFailure('fixture_invalid')
      return fixture.data.awb
    },
    lookup(apiKey, awb, budget) {
      return reader.lookupNdr({ ...budget, apiKey, awb })
    },
    async scheduleSnapshot(credential, awb, budget, appointment) {
      const result = await reliability.readShipment(request, credential, awb, { ...budget, deferRateLimit: true, stopOn429: true })
      checkQuota(result)
      const body = result.kind === 'ok' ? result.body : undefined
      const timeline = shipmentTimeline(body, awb)
      return { count: timeline ? scheduleCount(timeline) : null, diagnostics: describeSandboxShipment(body, { awb, ...appointment }) }
    },
  }
}
