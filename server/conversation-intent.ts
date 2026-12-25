import type { z } from 'zod'
import { slots } from '../shared/contracts.ts'
import type { proposal } from '../shared/contracts.ts'
import { deliveryWindow } from './window.ts'

export type Language = 'en' | 'hinglish' | 'hi' | 'ta'
export type Choice = Partial<z.infer<typeof proposal>>
export type Intent =
  | { kind: 'choose_language'; language: Language }
  | { kind: 'choice' | 'confirm'; choice: Choice }
  | { kind: 'invalid'; slot?: Choice['slot'] }
  | { kind: 'unknown' | 'decline' | 'status' | 'ack' | 'stop' | 'abuse' | 'off_topic' | 'commercial'
      | 'address' | 'prepaid' | 'refusal' | 'dispute' | 'phone' | 'accept' }

function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase().replace(/[’‘]/gu, "'").replace(/\s+/gu, ' ')
    .replace(/[०-९௦-௯]/gu, digit => String(digit.charCodeAt(0) - (digit < '௦' ? 0x966 : 0xBE6)))
}

const withdrawal = [
  'stop messaging me', 'do not contact me again', 'do not contact me', "don't contact me again", "don't contact me",
  'mujhe message mat karo', 'mujhe dobara contact mat karo', 'message band karo',
  'मुझे संदेश मत भेजो', 'मुझे फिर से संपर्क मत करो', 'मुझे दोबारा संपर्क मत करें', 'संदेश भेजना बंद करो',
  'எனக்கு செய்தி அனுப்பாதீர்கள்', 'மீண்டும் என்னை தொடர்பு கொள்ளாதீர்கள்', 'என்னைத் தொடர்பு கொள்ளாதீர்கள்',
]

export function isStop(text: string) {
  // Punctuation separates explicit commands from unrelated shipment instructions.
  const normalized = normalize(text)
  const clauses = (languagePrefix(normalized)?.rest ?? normalized).split(/[.!?,;।]+/u)
  return clauses.some(part => {
    const clause = part.trim().replace(/^please /u, '')
    if (clause === 'stop' || clause === 'unsubscribe' || clause === 'unsubscribe me') return true
    return withdrawal.some(phrase => clause === phrase || clause.startsWith(phrase + ' '))
      || /^(?:stop|unsubscribe) (?:and|please)\b/.test(clause)
  })
}

export function storedLanguage(value?: string | null): Language | undefined {
  switch (value?.toLowerCase()) {
    case 'en': case 'english': return 'en'
    case 'hi': case 'hindi': case 'हिंदी': case 'हिन्दी': return 'hi'
    case 'ta': case 'tamil': case 'தமிழ்': return 'ta'
    case 'hinglish': return 'hinglish'
  }
}

const dates = [
  ['today', 'aaj', 'आज', 'இன்று'],
  ['tomorrow', 'aane wala kal', 'आने वाला कल', 'நாளை'],
  ['day after tomorrow', 'aane wala parson', 'परसों', 'நாளை மறுநாள்'],
]
const slotWords = [
  ['morning', 'subah', 'सुबह', 'காலை'],
  ['afternoon', 'dopahar', 'दोपहर', 'மதியம்'],
  ['evening', 'shaam', 'शाम', 'மாலை'],
]
const affirmative = /^(?:yes|confirm|haan|han|pakka|हाँ|हां|पुष्टि करें|ஆம்|உறுதி செய்கிறேன்|உறுதி)(?:,? |$)/u
const correction = /^(?:(?:yes|okay|ok|haan|han|हाँ|हां|ஆம்),? (?:but|lekin|लेकिन|ஆனால்)|(?:no|नहीं|இல்லை|nahi),?) /u

// Bypass the question guard only when the entire remaining phrase is a date
// and optional slot. The normal IST window check still decides eligibility.
const englishChoice = /^(?:today|tomorrow|(?:the )?day after tomorrow|in \d+ days?|\d{4}-\d{2}-\d{2})(?: (?:in (?:the )?)?(?:morning|afternoon|evening))?$/u
const deliveryQuestionPrefixes = [
  /^(?:can|could|would) you (?:please )?deliver(?: it| (?:my|the) (?:parcel|package|order))? (?:for |on )?/u,
  /^(?:can|could|would) you (?:please )?reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^(?:can|could) i (?:please )?get (?:it|(?:my|the) (?:parcel|package|order))(?: delivered)? (?:for |on )?/u,
]
const deliveryStatementPrefixes = [
  /^deliver(?: it| (?:my|the) (?:parcel|package|order))? (?:for |on )?/u,
  /^reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^i(?: would|'d) like delivery (?:for |on )?/u,
]
const availabilitySuffix = / (?:works for me|would be convenient(?: for me)?)$/u

function deliveryChoice(request: string, question: boolean) {
  const prefixes = question ? deliveryQuestionPrefixes : [...deliveryQuestionPrefixes, ...deliveryStatementPrefixes]
  const prefix = prefixes.find(pattern => pattern.test(request))
  if (!question || prefix) {
    const appointment = request.replace(prefix ?? availabilitySuffix, '')
    if (appointment !== request && englishChoice.test(appointment)) return appointment.replace(/^the /u, '')
  }

  // Only explicit forward-looking delivery verbs disambiguate kal / कल.
  // Statement wrappers never bypass the trailing question guard.
  if (!question) {
    const roman = /^(kal|aaj) (subah|dopahar|shaam) deliver (?:kar do|karo)$/u.exec(request)
    if (roman) return (roman[1] === 'kal' ? 'aane wala kal' : 'aaj') + ' ' + roman[2]
    const hindi = /^(?:कृपया )?(कल|आज) (सुबह|दोपहर|शाम) डिलीवरी (?:करें|कर दो)$/u.exec(request)
    if (hindi) return (hindi[1] === 'कल' ? 'आने वाला कल' : 'आज') + ' ' + hindi[2]
    return /^(?:தயவுசெய்து )?((?:இன்று|நாளை|நாளை மறுநாள்) (?:காலை|மதியம்|மாலை)) டெலிவரி (?:செய்யுங்கள்|செய்ய முடியுமா)$/u.exec(request)?.[1]
  }
  return /^(?:தயவுசெய்து )?((?:இன்று|நாளை|நாளை மறுநாள்) (?:காலை|மதியம்|மாலை)) டெலிவரி செய்ய முடியுமா$/u.exec(request)?.[1]
}

function languageRequest(words: string) {
  if (/^(?:தமிழில் பதில் சொல்லுங்கள்|தமிழில் பேசுங்கள்)$/u.test(words)) return 'ta'
  if (/^(?:हिंदी में जवाब दें|हिंदी में बात करें)$/u.test(words)) return 'hi'
  const match = /^(?:in )?(?:(?:please )?(?:speak|reply|respond|switch to|language) (?:in )?)?(.+?)(?: please| mein| में| இல்)?$/u.exec(words)
  return storedLanguage(match?.[1])
}

export function languagePrefix(words: string) {
  const separator = words.indexOf(':')
  if (separator < 0 || separator > 30) return undefined
  const language = languageRequest(normalize(words.slice(0, separator)))
  return language ? { language, rest: words.slice(separator + 1).trim() } : undefined
}

function otherIntent(words: string, question: boolean): Intent | undefined {
  if (/^(?:booking status|booking ka status|बुकिंग की स्थिति|முன்பதிவு நிலை)$/u.test(words)) return { kind: 'status' }
  if (question) return { kind: 'unknown' }
  if (/^(?:ok(?:ay)?(?:[, ]+thanks)?|thanks|thank you|theek hai|ठीक है|धन्यवाद|சரி|நன்றி)$/u.test(words))
    return { kind: 'ack' }
  if (/^(?:stop wasting my time|you are an idiot|shut up|idiot|time waste mat karo|बकवास बंद करो|முட்டாள்)$/u.test(words))
    return { kind: 'abuse' }
  if (/\b(?:discount|refund|free delivery|coupon)\b|छूट|தள்ளுபடி/u.test(words)) return { kind: 'commercial' }
  if (/\b(?:cricket|weather|football)\b|क्रिकेट|கிரிக்கெட்/u.test(words)) return { kind: 'off_topic' }
  if (/\b(?:phone|mobile|telephone)\b|फ़ोन|फोन|தொலைபேசி/u.test(words)) return { kind: 'phone' }
  if (/\b(?:not my order|did not order|didn't order|wrong order|maine order nahi kiya|yeh mera order nahi hai)\b|मेरा ऑर्डर नहीं|मैंने यह ऑर्डर नहीं किया|என் ஆர்டர் இல்லை|நான் இந்த ஆர்டரை செய்யவில்லை/u.test(words))
    return { kind: 'dispute' }
  if (/^(?:(?:yes|okay|ok|haan|han|हाँ|ஆம்),? )?(?:(?:but|lekin|लेकिन|ஆனால்) )?(?:no|cancel(?: it| (?:the )?(?:appointment|booking|delivery|order|return|payment change|prepaid change)(?: \d+)?)?|change(?: it)?|(?:do not|don't) confirm|रद्द करें|ரத்து செய்யுங்கள்|cancel karo|nahi|नहीं|இல்லை)$/u.test(words))
    return { kind: 'decline' }
  if (/^i (?:do not|don't) want (?:(?:this|the) )?delivery$/u.test(words)) return { kind: 'refusal' }
  if (/\b(?:do not|don't)\b/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:refuse|rto|return to sender|return (?:this|the) (?:shipment|parcel)|reject delivery|delivery nahi chahiye)\b|डिलीवरी नहीं चाहिए|டெலிவரி வேண்டாம்|டெலிவரியை மறுக்கிறேன்/u.test(words))
    return { kind: 'refusal' }
  if (/^(?:no|nahi) delivery\b|^(?:नहीं डिलीवरी|இல்லை டெலிவரி)(?: |$)/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:address|landmark|pin code|pincode)\b|(?:^| )पता(?! नहीं)(?: |$)|முகவரி/u.test(words)) return { kind: 'address' }
  if (/\b(?:prepaid|pay online|payment link)\b|प्रीपेड|ऑनलाइन भुगतान|முன்பணம்|முன்பணமாக|ஆன்லைனில் பணம்/u.test(words)) return { kind: 'prepaid' }
  if (/^(?:(?:i )?accept(?: delivery)?|i still want (?:it|the shipment|the delivery)|i want (?:the shipment|the delivery)|delivery chahiye|डिलीवरी लूँगा|डिलीवरी चाहिए|டெலிவரியை ஏற்கிறேன்|டெலிவரி வேண்டும்)$/u.test(words)) return { kind: 'accept' }
}

export function interpret(text: string, now: Date, storedDate?: string): Intent {
  if (isStop(text)) return { kind: 'stop' }
  const wordsWithLanguage = normalize(text)
  const normalized = languagePrefix(wordsWithLanguage)?.rest ?? wordsWithLanguage
  const question = normalized.endsWith('?')
  const words = normalized.replace(/[.!?।]+$/u, '').trimEnd()
  const language = languageRequest(words)
  if (language) return { kind: 'choose_language', language }
  const request = words.replace(/^please /, '').replace(/,? please$/, '')
  const appointment = deliveryChoice(request, question)
  const special = otherIntent(request, question && !appointment)
  if (special) return special
  const adjustment = correction.exec(request)
  const confirmation = adjustment ? null : affirmative.exec(request)
  let rest = appointment ?? request.slice(adjustment?.[0].length ?? confirmation?.[0].length ?? 0)
  if (!confirmation) {
    rest = rest.replace(/^ok(?:ay)?, /u, '').replace(/^(?:change (?:it )?to |make it |reschedule(?: (?:it )?to)? |delivery )/u, '')
      .replace(/ (?:instead|ko|कर दो|க்கு மாற்றுங்கள்)$/u, '')
  }
  if (confirmation && !rest) return { kind: 'confirm', choice: {} }
  const choice: Choice = {}
  for (const [index, variants] of slotWords.entries()) {
    const slot = variants.find(word => rest === word || rest.endsWith(' ' + word))
    if (!slot) continue
    choice.slot = slots[index]
    rest = rest.slice(0, -slot.length).trim().replace(/ (?:in the|in)$/u, '')
    break
  }
  if (rest) {
    const days = deliveryWindow(now)
    const relative = dates.findIndex(variants => variants.includes(rest))
    const offset = /^in (-?\d+) days?$/.exec(rest)
    let date = rest
    if (relative >= 0) date = days[relative]?.date ?? ''
    if (offset) date = days[Number(offset[1])]?.date ?? ''
    const historicalMatch = confirmation && storedDate && rest === storedDate
    if (!historicalMatch && !days.some(day => day.eligible && day.date === date)) {
      const calendarWord = /(?:\b(?:today|tomorrow|aaj|kal|sunday)\b|आज|कल|रविवार|இன்று|நாளை|ஞாயிறு)/u
      if (!confirmation && (offset || relative >= 0 || /^\d{4}-\d{1,2}-\d{1,2}$/u.test(rest)))
        return { kind: 'invalid', slot: choice.slot }
      if (!confirmation && calendarWord.test(rest)) return { kind: 'invalid' }
      return { kind: 'unknown' }
    }
    choice.date = date
  }
  if (!choice.slot && !choice.date) return { kind: 'unknown' }
  return { kind: confirmation ? 'confirm' : 'choice', choice }
}

export function responseLanguage(text: string, intent: Intent, previous?: string | null) {
  if (intent.kind === 'choose_language') return intent.language
  const prior = storedLanguage(previous)
  const words = normalize(text)
  const explicit = languagePrefix(words)?.language
  if (explicit) return explicit
  // Only a recognized request with clear language evidence can replace a preference.
  // A short affirmative, a slot alone, and unclassified personal details never do.
  const completeOrCorrected = intent.kind === 'choice' && intent.choice.slot &&
    (intent.choice.date || correction.test(words))
  if (completeOrCorrected || intent.kind === 'address' ||
    intent.kind === 'prepaid' || intent.kind === 'refusal' || intent.kind === 'dispute' || intent.kind === 'accept') {
    if (/\p{Script=Tamil}/u.test(words)) return 'ta'
    if (/\p{Script=Devanagari}/u.test(words)) return 'hi'
    if (/\b(?:aaj|kal|subah|dopahar|shaam|lekin|nahi|karo|kar do)\b/u.test(words)) return 'hinglish'
    if (intent.kind === 'refusal' && /^(?:return to sender|return (?:this|the) (?:shipment|parcel)|reject delivery|i (?:do not|don't) want .*delivery)$/u.test(explicitRequest(text)))
      return 'en'
    if (/\b(?:today|tomorrow|reschedule|address|prepaid|refuse|my order)\b/u.test(words)) return 'en'
  }
  if (!prior && !['unknown', 'ack', 'stop'].includes(intent.kind)) {
    if (/\p{Script=Tamil}/u.test(words)) return 'ta'
    if (/\p{Script=Devanagari}/u.test(words)) return 'hi'
    if (/\b(?:aaj|kal|subah|dopahar|shaam)\b/u.test(words)) return 'hinglish'
    return 'en'
  }
  return prior
}

export function explicitRequest(text: string) {
  const normalized = normalize(text)
  const words = languagePrefix(normalized)?.rest ?? normalized
  return words.replace(/[.!।]+$/u, '').replace(/^please /u, '').replace(/,? please$/u, '')
}
