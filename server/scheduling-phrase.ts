import type { slots } from '../shared/contracts.ts'
import { looksLikeAddressEdit } from './address.ts'
import type { Language } from './conversation-intent.ts'

type Day = 0 | 1 | 2
type Slot = typeof slots[number]
type Word<T> = readonly [text: string, language: Language, value: T]

const days: readonly Word<Day>[] = [
  ['today', 'en', 0], ['tomorrow', 'en', 1], ['day after tomorrow', 'en', 2],
  ['aaj', 'hinglish', 0], ['aane wala kal', 'hinglish', 1], ['aane wala parson', 'hinglish', 2], ['kal', 'hinglish', 1],
  ['आज', 'hi', 0], ['आने वाला कल', 'hi', 1], ['परसों', 'hi', 2], ['कल', 'hi', 1],
  ['இன்று', 'ta', 0], ['நாளை', 'ta', 1], ['நாளை மறுநாள்', 'ta', 2],
]
const times: readonly Word<Slot>[] = [
  ['morning', 'en', 'morning'], ['afternoon', 'en', 'afternoon'], ['evening', 'en', 'evening'],
  ['subah', 'hinglish', 'morning'], ['dopahar', 'hinglish', 'afternoon'], ['shaam', 'hinglish', 'evening'],
  ['सुबह', 'hi', 'morning'], ['दोपहर', 'hi', 'afternoon'], ['शाम', 'hi', 'evening'],
  ['காலை', 'ta', 'morning'], ['மதியம்', 'ta', 'afternoon'], ['மாலை', 'ta', 'evening'],
]
const tentative = ['maybe', 'shayad', 'शायद', 'ஒருவேளை']
const either = 'or|ya|या|அல்லது'
const dayWords = days.map(([word]) => word).join('|')
const slotWords = times.map(([word]) => word).join('|')
const phrase = new RegExp(
  `^(?:(?<tentative>${tentative.join('|')}) )?` +
  `(?:(?<day>${dayWords})(?: (?:${either}) (?<nextDay>${dayWords}))?(?: |$))?` +
  `(?:(?<slot>${slotWords})(?: (?:${either}) (?<nextSlot>${slotWords}))?)?$`, 'u',
)

function literals<T>(words: readonly Word<T>[], first?: string, second?: string) {
  return words.filter(([word]) => word === first || word === second)
}

// Full matching is the privacy boundary. Unknown words are never removed and the
// remainder is never forwarded. Even accepted words become fixed enum values.
export function localSchedulingPhrase(text: string) {
  if (text.length > 160 || !/^[\p{L}\p{M}\p{Zs}?.।]+$/u.test(text) || looksLikeAddressEdit(text)) return
  const words = text.normalize('NFKC').toLowerCase().trim().replace(/\p{Zs}+/gu, ' ').replace(/[?.।]$/u, '').trimEnd()
  const match = phrase.exec(words)?.groups
  if (!match) return
  const dates = literals(days, match.day, match.nextDay)
  const slots = literals(times, match.slot, match.nextSlot)
  const relativeDays = [...new Set(dates.map(([, , day]) => day))]
  const slotOptions = [...new Set(slots.map(([, , slot]) => slot))]
  if (!relativeDays.length && !slotOptions.length) return
  const languages = new Set([...dates, ...slots].map(([, language]) => language))
  const ambiguousDay = [match.day, match.nextDay].some(day => day === 'kal' || day === 'कल' || day === 'परसों')
  const cue = ambiguousDay ? 'ambiguous_day' : relativeDays.length > 1 || slotOptions.length > 1 ? 'alternatives'
    : match.tentative ? 'tentative' : undefined
  if (cue) return {
    language: languages.size === 1 ? languages.values().next().value! : 'mixed' as const,
    cue, relativeDays, slots: slotOptions,
  } as const
}
