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

// Convert multilingual words to a closed vocabulary locally. No free-form spans,
// identifiers, digit sequences, address fields or redacted transcript leave the service.
const cues = {
  location_query: /\b(?:where|kidhar|kahan|tracking|eta|track)\b|कहाँ|कहां|எங்கே|எப்போது/u,
  explanation: /\b(?:why|kyu|kyun|reason|how come)\b|क्यों|ஏன்/u,
  unsuccessful: /\b(?:failed|missed|undelivered|unsuccessful|nahi mila)\b|असफल|नहीं मिला|கிடைக்கவில்லை/u,
  new_attempt: /\b(?:again|retry|redeliver|reschedule|redelivery|dobara|phir se)\b|दोबारा|फिर से|மீண்டும்/u,
  digital_payment: /\b(?:upi|online|prepay|prepaid|payment link)\b|ऑनलाइन|भुगतान|முன்பணம்|ஆன்லைன்/u,
  assistance: /\b(?:agent|human|representative|executive|insaan|support)\b|एजेंट|इंसान|உதவி|முகவர்/u,
  concession: /\b(?:refund|discount|cheaper|free|waive|chhoot)\b|छूट|मुफ्त|தள்ளுபடி|இலவசம்/u,
}
const cueSchema = z.enum(Object.keys(cues) as (keyof typeof cues)[])
export const maskedHint = z.strictObject({ cues: z.array(cueSchema).min(1).max(Object.keys(cues).length) })
export type MaskedHint = z.infer<typeof maskedHint>
export const intentOutput = z.strictObject({
  intent: z.enum(['tracking', 'failure', 'schedule', 'prepaid', 'support', 'commercial', 'none']),
})
export type MaskedIntent = Exclude<z.infer<typeof intentOutput>['intent'], 'none'>

export function prepareMaskedHint(text: string): MaskedHint | undefined {
  const value = text.normalize('NFKC').toLowerCase()
  const found = cueSchema.options.filter(key => cues[key].test(value))
  if (found.length) return { cues: found }
}

// The model may only select a supported information/clarification template.
export function permitsIntent(hint: MaskedHint, intent: string): intent is MaskedIntent {
  const has = (cue: keyof typeof cues) => hint.cues.includes(cue)
  if (has('concession')) return intent === 'commercial'
  switch (intent) {
    case 'tracking': return has('location_query')
    case 'failure': return has('unsuccessful') || has('explanation')
    case 'schedule': return has('new_attempt')
    case 'prepaid': return has('digital_payment')
    case 'support': return has('assistance')
    default: return false
  }
}
