import { isStop, normalize } from '../shared/withdrawal.ts'
export { isStop } from '../shared/withdrawal.ts'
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
      | 'address' | 'prepaid' | 'refusal' | 'dispute' | 'phone' | 'accept' | 'failure' | 'tracking' | 'support' }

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
  ['day after tomorrow', 'aane wala parson', 'आने वाला परसों', 'நாளை மறுநாள்'],
]
// Sunday is zero, as in UTC arithmetic on deliveryWindow's civil dates.
const weekdays = [
  ['sunday', 'ravivar', 'रविवार', 'ஞாயிறு', 'ஞாயிற்றுக்கிழமை'],
  ['monday', 'somvar', 'somvaar', 'सोमवार', 'திங்கள்', 'திங்கட்கிழமை'],
  ['tuesday', 'mangalvar', 'mangalvaar', 'मंगलवार', 'செவ்வாய்', 'செவ்வாய்க்கிழமை'],
  ['wednesday', 'budhvar', 'बुधवार', 'புதன்', 'புதன்கிழமை'],
  ['thursday', 'guruvar', 'गुरुवार', 'बृहस्पतिवार', 'வியாழன்', 'வியாழக்கிழமை'],
  ['friday', 'shukravar', 'शुक्रवार', 'வெள்ளி', 'வெள்ளிக்கிழமை'],
  ['saturday', 'shanivar', 'शनिवार', 'சனி', 'சனிக்கிழமை'],
]
const slotWords = [
  ['morning', 'subah', 'सुबह', 'காலை'],
  ['afternoon', 'dopahar', 'दोपहर', 'மதியம்'],
  ['evening', 'shaam', 'शाम', 'மாலை'],
]
const affirmative = /^(?:yes|confirm|haan|han|pakka|हाँ|हां|पुष्टि करें|ஆம்|உறுதி செய்கிறேன்|உறுதி)(?:,? |$)/u
const correction = /^(?:(?:yes|okay|ok|haan|han|हाँ|हां|ஆம்),? (?:but|lekin|लेकिन|ஆனால்)|(?:no|नहीं|இல்லை|nahi),) /u

// Bypass the question guard only when the entire remaining phrase is a date
// and optional slot. The normal IST window check still decides eligibility.
const englishChoice = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|(?:the )?day after tomorrow|in \d+ days?|\d{4}-\d{2}-\d{2})(?: (?:in (?:the )?)?(?:morning|afternoon|evening))?$/u
const deliveryQuestionPrefixes = [
  /^(?:can|could) we (?:make it |move (?:it|(?:the |my )?delivery) to )/u,
  /^(?:can|could|would) you (?:please )?deliver(?: it| (?:my|the) (?:parcel|package|order))? (?:for |on )?/u,
  /^(?:can|could|would) you (?:please )?reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^(?:can|could) i (?:please )?get (?:it|(?:my|the) (?:parcel|package|order))(?: delivered)? (?:for |on )?/u,
]
const deliveryStatementPrefixes = [
  /^deliver(?: it| (?:my|the) (?:parcel|package|order))? (?:for |on )?/u,
  /^reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^i(?: would|'d) like delivery (?:for |on )?/u,
]
const availabilitySuffix = / (?:works(?: for me)?|would (?:work|be (?:better|convenient))(?: for me)?|is better)$/u
const singleSlot = /^(?:in (?:the )?)?(?:morning|afternoon|evening)$/u

function deliveryChoice(request: string, question: boolean) {
  const prefixes = question ? deliveryQuestionPrefixes : [...deliveryQuestionPrefixes, ...deliveryStatementPrefixes]
  const prefix = prefixes.find(pattern => pattern.test(request))
  if (!question || prefix) {
    const appointment = prefix ? request.replace(prefix, '').replace(/ instead$/u, '')
      : request.replace(availabilitySuffix, '')
    if (appointment !== request && (englishChoice.test(appointment) || singleSlot.test(appointment)))
      return appointment.replace(/^(?:in (?:the )?(?=morning|afternoon|evening)|the )/u, '')
  }

  // Accept only full delivery constructions. A bare kal / कल is ambiguous.
  const tamil = /^(?:தயவுசெய்து )?([\p{L}\p{M} ]+?) (?:டெலிவரி )?(செய்ய முடியுமா|செய்யுங்கள்|வேண்டும்|அனுப்புங்கள்)$/u.exec(request)
  if (tamil && (!question || tamil[2] === 'செய்ய முடியுமா')) return tamil[1]
  const roman = /^(?:kya (?:aap )?)?([a-z ]+?) (?:deliver|delivery) (kar do|karna|kar dena|karo|kar dijiye|kar sakte ho)$/u.exec(request)
  if (roman && (!question || roman[2] === 'kar sakte ho')) return roman[1]!.replace(/^kal(?= |$)/u, 'aane wala kal')
  const hindi = /^(?:कृपया |क्या (?:आप )?)?([\p{L}\p{M} ]+?) (?:डिलीवरी|डिलिवरी|डिलीवर) (करें|कर दो|करना|कर देना|कर दीजिए|कर सकते हैं|हो सकती है)$/u.exec(request)
  if (hindi && (!question || /है|हैं/u.test(hindi[2]!))) return hindi[1]!.replace(/^परसों(?= |$)/u, 'आने वाला परसों').replace(/^कल(?= |$)/u, 'आने वाला कल')
}

function languageRequest(words: string) {
  if (/^(?:தமிழில் (?:பதில் சொல்லுங்கள்|பதில் அளிக்கவும்|பதிலளிக்கவும்|பேசுங்கள்|பேசவும்))$/u.test(words)) return 'ta'
  if (/^(?:(?:हिंदी|हिन्दी) में (?:जवाब दें|बात करें|बात कीजिए|बोलिए|बताइए)|hindi mein (?:bolo|batao|baat karo))$/u.test(words)) return 'hi'
  const match = /^(?:in )?(?:(?:please )?(?:(?:can|could) (?:we|you) )?(?:continue|speak|talk|reply|respond|switch to|language) (?:in )?)?(.+?)(?: please| mein| में| இல்)?$/u.exec(words)
  return storedLanguage(match?.[1])
}

export function languagePrefix(words: string) {
  const separator = words.indexOf(':')
  if (separator < 0 || separator > 30) return undefined
  const language = languageRequest(normalize(words.slice(0, separator)))
  return language ? { language, rest: words.slice(separator + 1).trim() } : undefined
}

// No tracking API is implied by these questions. Keep the recognizer bounded
// and separate from booking status (an existing action reconciliation command).
function assistance(words: string): Intent | undefined {
  if (words.length > 160 || /[;:=\d!?]/u.test(words)) return
  if (/^(?:i (?:need|want) (?:a |an )?(?:human|agent|operator|live agent)|can (?:someone|a person) help me|put me through to (?:a |an )?(?:agent|operator|human))$/u.test(words))
    return { kind: 'support' }
  if (/^(?:agent|human|operator|(?:mujhe )?(?:agent|operator) se baat karni hai|(?:मुझे )?(?:एजेंट|ऑपरेटर) से बात करनी है|உதவியாளரிடம் பேச வேண்டும்)$/u.test(words) ||
      /^(?:i want to |can i |could i |let me )?(?:talk|speak|connect me) (?:to|with) (?:a |an )?(?:human|agent|operator|person|support agent|live agent|customer service representative)$/u.test(words))
    return { kind: 'support' }
  const shipment = /\b(?:delivery|deliver(?:ed)?|parcel|shipment|package|order|samaan|saman|courier)\b|डिलीवरी|डिलिवरी|पार्सल|सामान|ऑर्डर|பார்சல்|டெலிவரி|ஆர்டர்/u
  if (!shipment.test(words) || /\b(?:cancel|stop|instead|change|reschedule|confirm|return|refuse|prepaid|don't|do not|mat)\b|रद्द|बदल|मत |வேண்டாம்|ரத்து/u.test(words)) return
  if (/\b(?:why|reason|kyun?|kyon)\b|क्यों|क्यूँ|காரணம்|ஏன்/u.test(words) &&
      /\b(?:unsuccessful|fail(?:ed|ure)?|missed|undelivered|couldn't|didn't|wasn't|not|nahi|nhi|cancelled)\b|नहीं|असफल|தோல்வி|வில்லை/u.test(words))
    return { kind: 'failure' }
  if (/\b(?:where|when|what time|how soon|on (?:its|the) way|status|tracking|track|eta|kab|kahan|kaha)\b|कब|कहाँ|कहां|स्थिति|स्टेटस|எப்போது|எப்போ|எங்கே|எங்கு|நிலை/u.test(words))
    return { kind: 'tracking' }
}

function otherIntent(words: string, question: boolean): Intent | undefined {
  if (/^(?:booking status|booking ka status|बुकिंग की स्थिति|முன்பதிவு நிலை)$/u.test(words)) return { kind: 'status' }
  if (/^(?:ok(?:ay)?(?:[, ]+thanks)?|thanks|thank you|theek hai|ठीक है|धन्यवाद|சரி|நன்றி)$/u.test(words))
    return { kind: 'ack' }
  if (/(?:^|[,.!?;।] *| and )(?:stop wasting my time|(?:you(?: are|'re) (?:an? )?)?(?:idiot|moron)|shut up|time waste mat karo|बकवास बंद करो|முட்டாள்)(?=$|[,.!?;।])/u.test(words))
    return { kind: 'abuse' }
  if (/\b(?:discounts?|refunds?|money back|free (?:delivery|shipping)|coupon)\b|छूट|रिफंड|रिफ़ंड|பணத்தைத் திரும்ப|தள்ளுபடி/u.test(words)) return { kind: 'commercial' }
  if (/\b(?:cricket|weather|football)\b|क्रिकेट|கிரிக்கெட்/u.test(words)) return { kind: 'off_topic' }
  if (/\b(?:phone|mobile|telephone)\b|फ़ोन|फोन|தொலைபேசி/u.test(words)) return { kind: 'phone' }
  if (/\b(?:not my order|(?:never|did not|didn't) (?:order(?:ed)?|place[dr]? (?:this|that|the|an) order)|(?:no one|nobody|none of us)(?: (?:in|from) my (?:family|household|house))? (?:ordered|placed)|wrong order|maine (?:yeh? )?order nahi kiya|ghar (?:me|mein) kisi ne (?:bhi )?order nahi kiya|yeh mera order nahi hai)\b|मेरा ऑर्डर नहीं|मैंने (?:यह )?ऑर्डर नहीं किया|किसी ने (?:भी )?ऑर्डर नहीं किया|யாரும் ஆர்டர் செய்யவில்லை|என் ஆர்டர் இல்லை|நான் இந்த ஆர்டரை செய்யவில்லை/u.test(words))
    return { kind: 'dispute' }
  // A question by itself cannot request a change. In a compound message,
  // retain the non-informational topic for guidance, never confirmation.
  if (question) {
    if (/[,.!;?।]|\band\b/u.test(words)) {
      const mixed = otherIntent(words, false)
      if (mixed && ['address', 'refusal', 'prepaid', 'unknown'].includes(mixed.kind)) return mixed
    }
    return assistance(words) ?? { kind: 'unknown' }
  }
  if (/^(?:(?:yes|okay|ok|haan|han|हाँ|ஆம்),? )?(?:(?:but|lekin|लेकिन|ஆனால்) )?(?:no|cancel(?: it| (?:the )?(?:appointment|booking|delivery|order|return|payment change|prepaid change)(?: \d+)?)?|change(?: it)?|(?:do not|don't) confirm|रद्द करें|ரத்து செய்யுங்கள்|cancel karo|nahi|नहीं|இல்லை)$/u.test(words))
    return { kind: 'decline' }
  if (/^i (?:do not|don't) want (?:(?:this|the) )?delivery$/u.test(words)) return { kind: 'refusal' }
  if (/\b(?:do not|don't)\b/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:not|never|mat|nahi) (?:want )?(?:to )?(?:refuse|return|pay|switch|change|prepaid)|\b(?:return|prepaid) (?:mat|nahi)\b|वापस मत|திருப்பி அனுப்பாதீர்கள்/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:refuse|rto|return to sender|return (?:it|this|the (?:shipment|parcel|order))|send it back|wapas bhej do|reject delivery|delivery nahi chahiye|delivery lene se mana karta hoon)\b|वापस भेज|திருப்பி அனுப்புங்கள்|डिलीवरी नहीं चाहिए|டெலிவரி வேண்டாம்|டெலிவரியை மறுக்கிறேன்/u.test(words))
    return { kind: 'refusal' }
  if (/^(?:no|nahi) delivery\b|^(?:नहीं डिलीवरी|இல்லை டெலிவரி)(?: |$)/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:address|landmark|pin code|pincode)\b|(?:^| )पता(?! नहीं)(?: |$)|முகவரி/u.test(words)) return { kind: 'address' }
  if (/\b(?:prepaid|pay online|online pay|payment link|pay by link)\b|प्रीपेड|ऑनलाइन (?:भुगतान|पेमेंट)|முன்பணம்|முன்பணமாக|ஆன்லைனில் (?:பணம்|செலுத்த)/u.test(words)) return { kind: 'prepaid' }
  if (/^(?:(?:i )?accept(?: delivery)?|i still want (?:it|the shipment|the delivery)|i want (?:the shipment|the delivery)|delivery chahiye|डिलीवरी लूँगा|डिलीवरी चाहिए|டெலிவரியை ஏற்கிறேன்|டெலிவரி வேண்டும்)$/u.test(words)) return { kind: 'accept' }
}

export function interpret(text: string, now: Date, storedDate?: string): Intent {
  if (isStop(text)) return { kind: 'stop' }
  const wordsWithLanguage = normalize(text)
  const normalized = languagePrefix(wordsWithLanguage)?.rest ?? wordsWithLanguage
  const question = /\?[.!?।]*$/u.test(normalized)
  const words = normalized.replace(/[.!?।]+$/u, '').trimEnd()
  const language = languageRequest(words.replace(/^please /u, ''))
  if (language) return { kind: 'choose_language', language }
  const request = words.replace(/^please /, '').replace(/,? please$/, '').replace(/^actually,? /u, '')
  const appointment = deliveryChoice(request, question)
  const special = otherIntent(request, question && !appointment)
  if (special) return special
  const help = assistance(request)
  if (help) return help
  const adjustment = correction.exec(request)
  const confirmation = adjustment ? null : affirmative.exec(request)
  let rest = appointment ?? request.slice(adjustment?.[0].length ?? confirmation?.[0].length ?? 0)
  if (!confirmation) {
    rest = rest.replace(/^ok(?:ay)?, /u, '').replace(/^(?:change (?:it )?to |make it |reschedule(?: (?:it )?to)? |delivery )/u, '')
      .replace(/ (?:instead|कर दो|कर दीजिए|बेहतर (?:है|होगा)|க்கு மாற்றுங்கள்|மாற்றுங்கள்|நன்றாக இருக்கும்)$/u, '')
  }
  if (confirmation && !rest) return { kind: 'confirm', choice: {} }
  rest = rest.replace(/ (?:mein|me|में|ko|को)$/u, '')
    .replace(/(காலை|மாலை)(?:க்கு|யில்)$/u, '$1').replace(/மதிய(?:த்தில்|த்திற்கு)$/u, 'மதியம்')
  const choice: Choice = {}
  for (const [index, variants] of slotWords.entries()) {
    const slot = variants.find(word => rest === word || rest.endsWith(' ' + word))
    if (!slot) continue
    choice.slot = slots[index]
    rest = rest.slice(0, -slot.length).trim().replace(/ (?:in the|in|ko|को)$/u, '')
    break
  }
  if (rest) {
    const days = deliveryWindow(now)
    const weekday = weekdays.findIndex(variants => variants.includes(rest))
    const relative = dates.findIndex(variants => variants.includes(rest))
    const offset = /^in (-?\d+) days?$/.exec(rest)
    let date = rest
    if (weekday >= 0) date = days.find(day => new Date(day.date).getUTCDay() === weekday)?.date ?? ''
    if (relative >= 0) date = days[relative]?.date ?? ''
    if (offset) date = days[Number(offset[1])]?.date ?? ''
    const historicalMatch = confirmation && storedDate && rest === storedDate
    if (!historicalMatch && !days.some(day => day.eligible && day.date === date)) {
      const calendarWord = /(?:\b(?:today|tomorrow|aaj|kal|sunday)\b|आज|कल|परसों|रविवार|இன்று|நாளை|ஞாயிறு)/u
      if (!confirmation && /^(?:kal|कल|परसों)$/u.test(rest)) return { kind: 'invalid', slot: choice.slot }
      if (!confirmation && (offset || weekday >= 0 || relative >= 0 || /^\d{4}-\d{1,2}-\d{1,2}$/u.test(rest)))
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
  if (prior && (intent.kind === 'choice' || intent.kind === 'invalid') &&
      englishChoice.test(words.replace(/[.!]+$/u, ''))) return prior
  const completeOrCorrected = intent.kind === 'choice' && intent.choice.slot &&
    (intent.choice.date || correction.test(words))
  const assistanceTurn = ['failure', 'tracking', 'support'].includes(intent.kind)
  const conversational = (intent.kind === 'choice' || (intent.kind === 'invalid' && intent.slot)) &&
    /(?:\b(?:deliver|delivery|reschedule|would|make it|can i|could i)\b|डिलीवरी|डिलिवरी|डिलीवर|டெலிவரி|செய்யுங்கள்)/u.test(words)
  const addressRequest = intent.kind === 'address' && !/[:=,;\d]/u.test(words) &&
    /(?:change|update|correct|wrong|badal|गलत|बदल|மாற்ற)/u.test(words)
  if (intent.kind === 'invalid' && /^(?:कल|परसों)(?: सुबह| दोपहर| शाम)?[।.]?$/u.test(words)) return 'hi'
  if (intent.kind === 'support' && /^(?:agent|human|operator)$/u.test(words)) return prior ?? 'en'
  if (assistanceTurn || conversational || completeOrCorrected || addressRequest || (intent.kind === 'invalid' && intent.slot) ||
    intent.kind === 'prepaid' || intent.kind === 'refusal' || intent.kind === 'dispute' || intent.kind === 'accept') {
    if (/\p{Script=Tamil}/u.test(words)) return 'ta'
    if (/\p{Script=Devanagari}/u.test(words)) return 'hi'
    if (/\b(?:aaj|kal|subah|dopahar|shaam|lekin|nahi|karo|kar do|karna|kab|kahan|kaha|kyun|kyon|kyu|mera|meri|baat)\b/u.test(words)) return 'hinglish'
    if (assistanceTurn || conversational || (completeOrCorrected && /\b(?:would|works|better)\b/u.test(words))) return 'en'
    if (intent.kind === 'refusal' && /^(?:return to sender|return (?:this|the) (?:shipment|parcel)|reject delivery|i (?:do not|don't) want .*delivery)$/u.test(explicitRequest(text)))
      return 'en'
    if (/\b(?:today|tomorrow|reschedule|address|prepaid|refuse|my order|i (?:never|want)|pay online)\b/u.test(words)) return 'en'
  }
  if (!prior && !['unknown', 'ack', 'stop', 'address'].includes(intent.kind)) {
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
