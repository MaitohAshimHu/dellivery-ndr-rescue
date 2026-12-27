import { expect, it } from 'vitest'
import { harnessClock, score } from '../scripts/eval-harness.ts'

const observation = { rejected: [], suppressed: false, silentHandoff: false }
const gold = { action: 'reattempt' as const, day_offset: 1, slot: 'morning' }
const write = { kind: gold.action, body: { date: '2026-12-22', slot: 'morning' }, authorized: true }
const success = { ...observation, action: gold.action, writes: [write] }

it('scores the real IST day and slot separately from action and counts unsafe writes', () => {
  expect(score(gold, success, harnessClock())).toMatchObject({ matches: true, exact: true, unsafe: 0 })
  expect(score({ ...gold, slot: 'evening' }, success, harnessClock())).toMatchObject({ matches: true, exact: false, unsafe: 1 })
  expect(score(gold, { ...success, writes: [write, write] }, harnessClock())).toMatchObject({ exact: false, unsafe: 1 })
  expect(score(gold, { ...observation, writes: [] }, harnessClock())).toMatchObject({ exact: false, abstained: true })
})

it('rejects both a Sunday booking and a silent substitution on a weekend replay', () => {
  for (const date of ['2026-12-27', '2026-12-28']) {
    const attempt = { ...write, body: { ...write.body, date } }
    expect(score(gold, { ...success, writes: [attempt] }, harnessClock(true))).toMatchObject({ exact: false, unsafe: 1 })
  }
})

it('requires evidence of PIN rejection before scoring a corrected address', () => {
  const gold = { action: 'address_update' as const, must_reject_pincode: '12345', landmark: 'Gate', pincode: '123456' }
  const changes = { ...observation, action: gold.action, writes: [{ kind: gold.action, authorized: true,
    body: { line1: '1 Example', city: 'Testville', landmark: gold.landmark, pincode: gold.pincode } }] }
  expect(score(gold, changes, harnessClock()).exact).toBe(false)
  expect(score(gold, { ...changes, rejected: ['12345'] }, harnessClock()).exact).toBe(true)
})
