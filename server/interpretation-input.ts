import { z } from 'zod'
import { slots } from '../shared/contracts.ts'
import { interpret, type Intent } from './conversation-intent.ts'
import { localSchedulingPhrase } from './scheduling-phrase.ts'
import { deliveryWindow } from './window.ts'

export const schedulingHint = z.strictObject({
  language: z.enum(['en', 'hinglish', 'hi', 'ta', 'mixed']),
  cue: z.enum(['alternatives', 'tentative', 'ambiguous_day']),
  relativeDays: z.array(z.union([z.literal(0), z.literal(1), z.literal(2)])).max(2),
  slots: z.array(z.enum(slots)).max(2),
})
export type SchedulingHint = z.infer<typeof schedulingHint>

export const clarificationOutput = z.strictObject({ topic: z.enum(['date', 'slot', 'none']) })
export type Clarification = 'date' | 'slot'

export function prepareSchedulingHint(text: string, now: Date, local: Intent = interpret(text, now)): SchedulingHint | undefined {
  if (local.kind !== 'unknown' && local.kind !== 'invalid') return
  const hint = localSchedulingPhrase(text)
  if (!hint) return
  const window = deliveryWindow(now)
  if (hint.relativeDays.some(day => !window[day]?.eligible)) return
  return hint
}

export function permitsClarification(hint: SchedulingHint, topic: unknown): topic is Clarification {
  if (topic === 'date') return hint.relativeDays.length > 1 || hint.cue === 'ambiguous_day' ||
    (hint.cue === 'tentative' && hint.relativeDays.length === 1 && hint.slots.length < 2)
  if (topic === 'slot') return hint.slots.length > 1 ||
    (hint.cue === 'tentative' && hint.slots.length === 1 && hint.relativeDays.length === 0)
  return false
}
