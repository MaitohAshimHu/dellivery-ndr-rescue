import { describe, expect, it } from 'vitest'
import { createApp } from '../server/app.ts'
import { deliveryWindow } from '../server/window.ts'
import { poolOptions } from '../server/db.ts'
import { messageInput, startInput, startOutput, turnOutput } from '../shared/contracts.ts'

const app = createApp(() => new Date('2026-12-25T10:00:00+05:30'), { enabled: false })
const send = (body: unknown) => app.request('/api/preview', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

describe('Delivery window in India', () => {
  it('rolls over at midnight in IST across a year boundary', () => {
    expect(deliveryWindow(new Date('2026-12-31T18:29:59Z'))[0]?.date).toBe('2026-12-31')
    expect(deliveryWindow(new Date('2026-12-31T18:30:00Z'))[0]?.date).toBe('2027-01-01')
  })
  it('keeps four calendar dates even with a Sunday inside', async () => {
    const res = await app.request('/api/window')
    expect(await res.json()).toEqual([
      { date: '2026-12-25', eligible: true }, { date: '2026-12-26', eligible: true },
      { date: '2026-12-27', eligible: false }, { date: '2026-12-28', eligible: true },
    ])
  })
  it.each(['2026-12-25', '2026-12-28'])('allows boundary %s', async date => {
    const res = await send({ date, slot: 'evening' })
    expect(await res.json()).toEqual({ date, slot: 'evening', kind: 'preview' })
  })
  it.each(['2026-12-24', '2026-12-27', '2026-12-29'])('rejects %s without substituting a date', async date => {
    expect((await send({ date, slot: 'morning' })).status).toBe(422)
  })
  it('rejects invalid slots, impossible dates and extra fields without echoing input', async () => {
    for (const data of [{ slot: 'midnight' }, { date: '2026-02-30' }, { phone: 'SECRET_SENTINEL' }]) {
      const res = await send({ date: '2026-12-25', slot: 'morning', ...data })
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain('SECRET_SENTINEL')
    }
  })
})
it('checks evaluator envelopes independently from implementation', () => {
  expect(startInput.safeParse({ awb: 'sample', tms_api_key: 'placeholder' }).success).toBe(true)
  expect(startInput.safeParse({ awb: 'sample' }).success).toBe(false)
  expect(messageInput.safeParse({ text: 'हाँ' }).success).toBe(true)
  expect(startOutput.safeParse({ conversation_id: 'c', messages: [{ text: 'hello' }] }).success).toBe(true)
  expect(turnOutput.safeParse({ messages: [] }).success).toBe(true)
  expect(turnOutput.safeParse({ messages: [], tms_api_key: 'placeholder' }).success).toBe(false)
})
it('leaves both evaluation routes unavailable when disabled', async () => {
  for (const path of ['/api/eval/conversations', '/api/eval/conversations/id/messages']) {
    expect((await app.request(path, { method: 'POST' })).status).toBe(404)
  }
})
it('enforces remote database verification even with a conflicting URL option', () => {
  const config = poolOptions('postgresql://example.invalid/db?sslmode=disable')
  expect(config.ssl).toEqual({ rejectUnauthorized: true })
  expect(config.connectionString).not.toContain('sslmode')
  expect(poolOptions('postgresql://127.0.0.1/db').ssl).toBe(false)
})
