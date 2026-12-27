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
  ['tomorrow', 'aane wala kal', 'आने वाला कल', 'நாளை', 'நாளைக்கு'],
  ['day after tomorrow', 'aane wala parson', 'aane wala parso', 'आने वाला परसों', 'நாளை மறுநாள்'],
]
// Sunday is zero, as in UTC arithmetic on deliveryWindow's civil dates.
const weekdays = [
  ['sunday', 'ravivar', 'ravivaar', 'रविवार', 'ஞாயிறு', 'ஞாயிற்றுக்கிழமை'],
  ['monday', 'somvar', 'somvaar', 'सोमवार', 'திங்கள்', 'திங்கட்கிழமை'],
  ['tuesday', 'mangalvar', 'mangalvaar', 'मंगलवार', 'செவ்வாய்', 'செவ்வாய்க்கிழமை'],
  ['wednesday', 'budhvar', 'budhvaar', 'बुधवार', 'புதன்', 'புதன்கிழமை'],
  ['thursday', 'guruvar', 'guruvaar', 'गुरुवार', 'बृहस्पतिवार', 'வியாழன்', 'வியாழக்கிழமை'],
  ['friday', 'shukravar', 'shukravaar', 'शुक्रवार', 'வெள்ளி', 'வெள்ளிக்கிழமை'],
  ['saturday', 'shanivar', 'shanivaar', 'शनिवार', 'சனி', 'சனிக்கிழமை'],
]
const slotWords = [
  ['morning', 'subah', 'subha', 'savere', 'सुबह', 'காலை'],
  ['afternoon', 'dopahar', 'dopaher', 'duphar', 'दोपहर', 'மதியம்'],
  ['evening', 'shaam', 'sham', 'शाम', 'மாலை'],
]
const affirmative = /^(?:yes|confirm|haan|han|ha|pakka|हाँ|हां|पुष्टि करें|ஆம்|உறுதி செய்கிறேன்|உறுதி)(?:,? |$)/u
const correction = /^(?:(?:yes|okay|ok|haan|han|ha|हाँ|हां|ஆம்),? (?:but|lekin|लेकिन|ஆனால்)|(?:no|नहीं|இல்லை|nahi),) /u

const naturalConfirmPhrases = new Set([
  'yes', 'yes please', 'yes correct', 'yes confirm', 'yes confirmed', 'yes go ahead', 'yes proceed',
  'yes that is correct', 'yes thats correct', 'yes it is correct', 'yes its correct', 'confirm',
  'haan', 'han', 'ha', 'pakka', 'haan ji', 'ha ji', 'han ji', 'haan please', 'haan confirm', 'haan correct',
  'haan sahi', 'ha sahi', 'han sahi', 'haan sahi hai', 'ha sahi hai', 'han sahi hai',
  'haan theek hai', 'ha theek hai', 'han theek hai', 'haan bilkul', 'ha bilkul',
  'हाँ', 'हां', 'जी हाँ', 'हाँ जी', 'हां जी', 'हाँ सही', 'हां सही', 'हाँ सही है', 'हां सही है',
  'हाँ ठीक है', 'हां ठीक है', 'हाँ पुष्टि', 'पुष्टि', 'हाँ कर दें', 'हाँ कर दो', 'हाँ कर दीजिए', 'जी सही है',
  'ஆம்', 'ஆம் சரி', 'ஆம் சரிதான்', 'ஆம் உறுதி', 'உறுதி', 'ஆம் தயவுசெய்து', 'ஆமா', 'ஆமா சரி', 'ஆமாம்', 'ஆமாம் சரி',
])

export function isNaturalConfirmation(text: string) {
  if (!text || isStop(text) || /[\p{Cc}\p{Cf}\p{Cs}?#;:=]/u.test(text)) return false
  const raw = normalize(text)
  const stripped = languagePrefix(raw)?.rest ?? raw
  if (/[0-9]/u.test(stripped)) return false
  const cleaned = stripped.replace(/[,!.।'"]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return naturalConfirmPhrases.has(cleaned)
}

// Bypass the question guard only when the entire remaining phrase is a date
// and optional slot. The normal IST window check still decides eligibility.
const englishChoice = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|(?:the )?day after tomorrow|in \d+ days?|\d{4}-\d{2}-\d{2})(?: (?:in (?:the )?)?(?:morning|afternoon|evening))?$/u
const deliveryQuestionPrefixes = [
  /^(?:can|could) we (?:make it |try(?: again)? |move (?:it|(?:the |my )?delivery) to )/u,
  /^(?:can|could|would) you (?:please )?(?:deliver|re-?attempt|retry|try(?: again)?|bring|send)(?: it| (?:my|the) (?:parcel|package|order|shipment))? (?:again )?(?:for |on |at )?/u,
  /^(?:can|could|would) you (?:please )?reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^(?:can|could) i (?:please )?get (?:it|(?:my|the) (?:parcel|package|order|shipment))(?: delivered)? (?:for |on )?/u,
]
const deliveryStatementPrefixes = [
  /^(?:deliver|re-?attempt|retry|try|bring|send|drop)(?: it| (?:my|the) (?:parcel|package|order|shipment))? (?:again )?(?:for |on |at )?/u,
  /^(?:please )?(?:come(?: back)?|attempt again) (?:for |on |at )?/u,
  /^reschedule(?: it| (?:my|the) delivery)? (?:for |on |to )?/u,
  /^i(?: would|'d) like (?:delivery|it delivered|a reattempt|another attempt) (?:for |on |at )?/u,
]
const availabilitySuffix = / (?:works(?: for me)?|would (?:work|be (?:better|convenient))(?: for me)?|is better|is fine|is good|suits me)$/u
const singleSlot = /^(?:in (?:the )?)?(?:morning|afternoon|evening)$/u

function normalizeRomanSchedule(text: string) {
  return text
    .replace(/\b(?:mein|me|ko|par|pe|ke liye)\b/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
    .replace(/^parso(?:n)?(?= |$)/u, 'aane wala parson')
    .replace(/^kal(?= |$)/u, 'aane wala kal')
    .replace(/\bsham\b/gu, 'shaam')
    .replace(/\b(?:subha|savere)\b/gu, 'subah')
    .replace(/\b(?:dopaher|duphar)\b/gu, 'dopahar')
}

function normalizeHindiSchedule(text: string) {
  return text
    .replace(/(?:^| )(?:में|को|पर|के लिए)(?= |$)/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
    .replace(/^परसों(?= |$)/u, 'आने वाला परसों')
    .replace(/^कल(?= |$)/u, 'आने वाला कल')
}

function normalizeTamilSchedule(text: string) {
  return text
    .replace(/நாளைக்கு/gu, 'நாளை')
    .replace(/(காலை|மாலை)(?:க்கு|யில்)$/u, '$1')
    .replace(/மதிய(?:த்தில்|த்திற்கு)$/u, 'மதியம்')
    .replace(/(?:^| )(?:அன்று|வேளை)(?= |$)/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
}

function deliveryChoice(request: string, question: boolean) {
  const prefixes = question ? deliveryQuestionPrefixes : [...deliveryQuestionPrefixes, ...deliveryStatementPrefixes]
  const prefix = prefixes.find(pattern => pattern.test(request))
  if (!question || prefix) {
    const appointment = prefix ? request.replace(prefix, '').replace(/ instead$/u, '').replace(/,$/, '')
      : request.replace(availabilitySuffix, '')
    if (appointment !== request && (englishChoice.test(appointment) || singleSlot.test(appointment)))
      return appointment.replace(/^(?:in (?:the )?(?=morning|afternoon|evening)|the )/u, '')
  }

  // Accept only full delivery constructions. A bare kal / कल / परसों is ambiguous.
  const tamil = /^(?:தயவுசெய்து )?([\p{L}\p{M} ]+?) (?:டெலிவரி |மீண்டும் டெலிவரி |மறுபடியும் டெலிவரி |கொண்டு |அனுப்ப)?(செய்ய முடியுமா|வர முடியுமா|செய்யுங்கள்|செய்யுங்க|செய்யவும்|பண்ணுங்கள்|பண்ணுங்க|வேண்டும்|வேணும்|அனுப்புங்கள்|அனுப்புங்க|அனுப்பவும்|வாருங்கள்|வாங்க|வரலாம்|முயற்சிக்கவும்|முயற்சி செய்யுங்கள்)$/u.exec(request)
  if (tamil && (!question || tamil[2] === 'செய்ய முடியுமா' || tamil[2] === 'வர முடியுமா')) return normalizeTamilSchedule(tamil[1]!)
  const roman = /^(?:kya (?:aap )?)?([a-z ]+?) (?:deliver|delivery|reattempt|attempt|try) (kar do|kardo|karna|kar dena|karo|kar dijiye|kar sakte ho|kar sakte hain|karna hai|karwa do|karwa dena|bhej do|bhej dena|bhejo|bhej dijiye)(?: (?:bhaiya|ji|sir|madam))?$/u.exec(request)
  if (roman && (!question || roman[2] === 'kar sakte ho' || roman[2] === 'kar sakte hain')) return normalizeRomanSchedule(roman[1]!)
  const romanSend = /^(?:kya (?:aap )?)?([a-z ]+?) (?:bhej do|bhej dena|bhejo|bhej dijiye|bhej sakte ho|la do|la dena|pahuncha do|aa jao|aa jaiye|aa jana|theek hai|theek rahega|sahi rahega|chalega)(?: (?:bhaiya|ji|sir|madam))?$/u.exec(request)
  if (romanSend && (!question || romanSend[2] === 'bhej sakte ho')) return normalizeRomanSchedule(romanSend[1]!)
  const hindi = /^(?:कृपया |क्या (?:आप )?)?([\p{L}\p{M} ]+?) (?:डिलीवरी|डिलिवरी|डिलीवर|दोबारा डिलीवरी|फिर से डिलीवरी) (करें|कर दो|करना|कर देना|कर दीजिए|कर दें|करवा दें|करवा दीजिए|कर सकते हैं|कर सकती हैं|हो सकती है)(?: (?:भैया|जी|सर))?$/u.exec(request)
  if (hindi && (!question || /है|हैं/u.test(hindi[2]!))) return normalizeHindiSchedule(hindi[1]!)
  const hindiSend = /^(?:कृपया |क्या (?:आप )?)?([\p{L}\p{M} ]+?) (?:भेज दें|भेज दो|भेज दीजिए|भेजें|भेजो|पहुँचा दें|पहुंचा दें|ला दें|भेज सकते हैं|आ जाइए|आ जाएं|आ जाओ|आ जाना|आएं|आइए|ठीक है|ठीक रहेगा|सही रहेगा|चलेगा)(?: (?:भैया|जी|सर))?$/u.exec(request)
  if (hindiSend && (!question || /हैं/u.test(hindiSend[2]!))) return normalizeHindiSchedule(hindiSend[1]!)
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

const abusePattern = /(?:^|[,.!?;।] *| and )(?:stop wasting my time|waste (?:of )?time|don't waste my time|do not waste my time|(?:you(?: are|'re) (?:an? |so )?)?(?:idiot|moron|stupid|useless|pathetic|fool|dumb|scammer|cheater|thief|liar)|shut up|get lost|go to hell|what (?:a )?(?:rubbish|nonsense|garbage|joke|scam)|(?:worst|horrible|terrible|pathetic) (?:service|delivery|company)|(?:fuck|fucking|bullshit|bastard|bloody hell|asshole)|time waste mat karo|bakwa?s (?:band karo|mat karo|service)?|dimaag (?:kharab (?:mat karo|kar diya)|mat khao)|(?:tum log |aap log |yeh )?bekaa?r(?: ho| hai| service)?|faltu (?:baat|service|log)|chup (?:karo|ho ja|rah|raho)|(?:tum|aap|tum log) (?:bewakoof|pagal|gadhe|ullu) ho|pagal ho(?: kya)?|pareshan mat karo|गाली|बकवास(?: बंद करो)?|समय बर्बाद(?: मत करो)?|बदतमी[ज़ज]|घटिया सेवा|(?:तुम लोग |आप लोग )?बेकार(?: हो| सेवा)?|परेशान मत करो|चुप रहो|चुप हो जाओ|मुँह बंद|फालतू (?:बात|सेवा)|आप बेवकूफ|तुम बेवकूफ|पागल हो|முட்டாள்|வாயை மூடு|நேரத்தை வீணாக்காதே|கேவலமான சேவை|பயனற்ற(?:வர்கள்)?|குப்பை|தொல்லை செய்யாதீர்கள்)(?=$|[,.!?;।])/iu
const offTopicPattern = /\b(?:cricket|weather|football|soccer|ipl|match|movies?|films?|songs?|music|jokes?|recipes?|cooking|restaurants?|pizza|biryani|rain|temperature|forecast|news|elections?|politics|prime minister|president|stocks?|share market|crypto|bitcoin|capital of|homework|math|exams?|doctors?|medicines?|trains?|flights?|taxi|cab|coffee|chai|world cup|(?:which|best|new|good|accha|acha|recommend.*|suggest.*) phone|iphone|laptop)\b|क्रिकेट|मौसम|बारिश|समाचार|खबर|चुनाव|फिल्म|गाना|जोक|चुटकुला|रेसिपी|बिरयानी|राजधानी|प्रधानमंत्री|मैच|स्कोर|ट्रेन|फ़्लाइट|फ्लाइट|चाय|कॉफी|கிரிக்கெட்|வானிலை|மழை|செய்தி(?:கள்)?|தேர்தல்|திரைப்படம்|பாடல்|பாட்டு|நகைச்சுவை|ஜோக்|சமையல்|பிரியாணி|தலைநகர்|பிரதமர்|போட்டி|மேட்ச்|ஸ்கோர்|ரயில்|விமானம்|தேநீர்|காபி|உலகக்கோப்பை|\b(?:mausam|baarish|barish|khabar|samachar|chunav|chutkula|gaana|gana)\b/iu
const phoneChangePattern = /\b(?:(?:change|update|correct|edit|replace|switch|wrong|different|new)\b.{0,20}\b(?:phone|mobile|telephone)(?:\s+(?:number|no\.?))?|(?:phone|mobile|telephone)(?:\s+(?:number|no\.?))?\s+(?:change|update|correct|badal|badlo|badalna|galat|wrong))\b|(?:फ़ोन|फोन|मोबाइल)(?:\s*नंबर)?\s*(?:बदल|गलत)|தொலைபேசி(?:\s*எண்)?\s*(?:மாற்ற|தவறு)/iu
const disputePattern = /\b(?:not my order|(?:never|did not|didn't) (?:order(?:ed)?|place[dr]? (?:this|that|the|an) order)|(?:no one|nobody|none of us)(?: (?:in|from) my (?:family|household|house))? (?:ordered|placed)|wrong order|maine (?:yeh? )?order (?:hi )?nahi kiya|ghar (?:me|mein) kisi ne (?:bhi )?order nahi kiya|yeh mera order nahi hai)\b|मेरा ऑर्डर नहीं|मैंने (?:यह )?ऑर्डर नहीं किया|किसी ने (?:भी )?ऑर्डर नहीं किया|யாரும் ஆர்டர் செய்யவில்லை|என் ஆர்டர் இல்லை|நான் இந்த ஆர்டரை செய்யவில்லை/iu
const explicitCancelOrReturn = /\b(?:cancel(?: it| this| that| (?:the|this|my) (?:order|parcel|shipment|delivery|product))?|cancel (?:kar\s*do|kardo|karo|karna|kar\s*dein|kar\s*dijiye)|return(?: it| this| that| (?:the|this|my) (?:order|parcel|shipment|delivery|product)| to sender)?|refuse|reject|rto|send it back|wapas (?:bhej|kar|le))\b|रद्द|वापस|ரத்து|திருப்பி|மறுக்கிறேன்/iu
const politePrepaidQuestion = /^(?:(?:i (?:did not|didn't|do not|don't) have cash|no cash|cash nahi (?:tha|hai)|नकद नहीं (?:था|है)|कैश नहीं (?:था|है)|பணம் (?:தயாராக )?இல்லை)[.!।,;\s]+)?(?:(?:can|could|may) i pay online(?: instead)?|(?:can|could) you send (?:me )?(?:a |the )?payment link|online (?:pay|payment) kar (?:sakta|sakti) hoon kya|payment link bhej (?:sakte ho|sakte hain|do) kya|क्या मैं ऑनलाइन (?:भुगतान|पेमेंट) कर (?:सकता|सकती) हूँ|क्या (?:आप )?(?:भुगतान|पेमेंट) लिंक भेज सकते हैं|ஆன்லைனில் (?:பணம் )?செலுத்தலாமா|முன்பணமாக மாற்றலாமா|கட்டண இணைப்பு அனுப்ப முடியுமா)$/iu
const deliveryCue = /\b(?:delivery|deliver|parcel|package|order|shipment|courier|slot|reschedule|reattempt|address|prepaid|cod|refund|discount)\b|डिलीवरी|पार्सल|ऑर्डर|पता|प्रीपेड|டெலிவரி|பார்சல்|ஆர்டர்|முகவரி|முன்பணம்/iu

function otherIntent(words: string, question: boolean): Intent | undefined {
  if (/^(?:booking status|booking ka status|बुकिंग की स्थिति|முன்பதிவு நிலை)$/u.test(words)) return { kind: 'status' }
  if (/^(?:ok(?:ay)?(?:[, ]+thanks)?|thanks|thank you|theek hai|ठीक है|धन्यवाद|சரி|நன்றி)$/u.test(words))
    return { kind: 'ack' }
  if (abusePattern.test(words)) return { kind: 'abuse' }
  if (/\b(?:discounts?|refunds?|money back|free (?:delivery|shipping)|coupon|cashback|waive|price match|cheaper)\b|छूट|रिफंड|रिफ़ंड|मुफ्त|पैसे वापस|பணத்தைத் திரும்ப|தள்ளுபடி|இலவச/u.test(words)) return { kind: 'commercial' }
  if (phoneChangePattern.test(words)) return { kind: 'phone' }
  if (offTopicPattern.test(words) && !deliveryCue.test(words)) return { kind: 'off_topic' }
  const hasDispute = disputePattern.test(words)
  if (hasDispute) {
    // Explicit cancel/return/refusal combined with dispute resolves directly to refusal (no household question needed).
    if (!question && explicitCancelOrReturn.test(words) &&
      !/\b(?:do not|don't|mat|nahi)\s+(?:cancel|return|refuse)\b|रद्द मत|वापस मत|திருப்பி அனுப்பாதீர்கள்/iu.test(words))
      return { kind: 'refusal' }
    return { kind: 'dispute' }
  }
  // A question by itself cannot request a change. In a compound message,
  // retain the non-informational topic for guidance, never confirmation.
  if (question) {
    if (politePrepaidQuestion.test(words)) return { kind: 'prepaid' }
    if (/[,.!;?।]|\band\b/u.test(words)) {
      const mixed = otherIntent(words, false)
      if (mixed && ['address', 'refusal', 'prepaid', 'unknown'].includes(mixed.kind)) return mixed
    }
    return assistance(words) ?? { kind: 'unknown' }
  }
  if (/^(?:(?:yes|okay|ok|haan|han|हाँ|ஆம்),? )?(?:(?:but|lekin|लेकिन|ஆனால்) )?(?:no|cancel(?: it| (?:the )?(?:appointment|booking|delivery|order|return|payment change|prepaid change)(?: \d+)?)?|change(?: it)?|(?:do not|don't) confirm|रद्द करें|ரத்து செய்யுங்கள்|cancel karo|nahi|नहीं|இல்லை)$/u.test(words))
    return { kind: 'decline' }
  if (/^i (?:do not|don't) want (?:(?:this|the) )?(?:delivery|order|parcel|shipment|product|it)$/u.test(words)) return { kind: 'refusal' }
  if (/\b(?:do not|don't)\b/u.test(words) && !/\b(?:do not|don't) want (?:it|this|that|(?:the|this|my) (?:delivery|order|parcel|shipment|product))\b/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:not|never|mat|nahi) (?:want )?(?:to )?(?:refuse|return|pay|switch|change|prepaid)|\b(?:return|prepaid) (?:mat|nahi)\b|वापस मत|திருப்பி அனுப்பாதீர்கள்/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:refuse|rto|return to sender|return (?:it|this|that|(?:the|this|my) (?:shipment|parcel|order|product))|send it back|reject delivery|wapas (?:bhej do|bhejo|bhej dein|bhej dijiye|kar do|karo|le jao)|return (?:kar do|kardo|karo|kar dein|kar dijiye)|delivery nahi chahiye|order nahi chahiye|nahi chahiye|nahi lena|delivery lene se mana karta hoon)\b|(?:^|[.!।,;]\s*)(?:(?:order|parcel|delivery|shipment)\s+cancel\s+(?:kar do|kardo|karo|kar dein|kar dijiye)|cancel\s+(?:the|this|my)\s+(?:order|parcel|shipment))|वापस (?:भेज|कर|ले)|रद्द (?:कर दें|कर दो|कर दीजिए|करें|करो|कीजिए)|திருப்பி அனுப்பு(?:ங்கள்|ங்க|வும்)?|ரத்து செய்(?:யுங்கள்|யுங்க|யவும்)?|டெலிவரி வேண்டாம்|ஆர்டர் வேண்டாம்|நहीं चाहिए|डिलीवरी नहीं चाहिए|டெலிவரியை மறுக்கிறேன்/u.test(words))
    return { kind: 'refusal' }
  if (/^(?:no|nahi) delivery\b|^(?:नहीं डिलीवरी|இல்லை டெலிவரி)(?: |$)/u.test(words)) return { kind: 'unknown' }
  if (/\b(?:address|landmark|pin code|pincode)\b|(?:^| )पता(?! नहीं)(?: |$)|முகவரி/u.test(words)) return { kind: 'address' }
  if (/\b(?:prepaid|pay online|online pay(?:ment)?|payment (?:ka )?link|pay (?:by|via|using|through) (?:link|upi)|upi (?:se|link|payment))\b|प्रीपेड|ऑनलाइन (?:भुगतान|पेमेंट)|यूपीआई|(?:भुगतान|पेमेंट) लिंक|முன்பணம்|முன்பணமாக|ஆன்லைன?(?:ில்)? (?:பணம்|கட்டணம்|பேமெண்ட்|செலுத்த)|கட்டண இணைப்பு|பேமெண்ட் லிங்க்/u.test(words)) return { kind: 'prepaid' }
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
  if (isNaturalConfirmation(text)) return { kind: 'confirm', choice: {} }
  const request = words.replace(/^please /, '').replace(/,? please$/, '').replace(/^actually,? /u, '')
  let appointment = deliveryChoice(request, question)
  const special = otherIntent(request, question && !appointment)
  if (special) return special
  const help = assistance(request)
  if (help) return help
  // In a multi-clause natural message (e.g. "Phone was silent. Deliver tomorrow morning." or
  // "Main ghar pe nahi tha, parso subah theek hai"), allow the trailing clause to supply a
  // clear delivery choice when that clause itself has no negation/alternatives/quotes.
  if (!appointment && !/["“”]|(?:\b(?:unless|if i|no delivery)\b|डिलीवरी मत|டெலிவரி வேண்டாம்)/iu.test(request) &&
    /[.,!।]/u.test(request)) {
    const clauses = request.split(/[.,!।]+/u).map(part => part.trim().replace(/^please /, '').replace(/,? please$/, '').replace(/^actually,? /u, '')).filter(Boolean)
    if (clauses.length >= 2) {
      const last = clauses.at(-1)!
      const prior = clauses.slice(0, -1).join(' ')
      const negatedClause = /\b(?:don't|do not|not|never|mat|no|nahi)\b|मत|नहीं|வேண்டாம்|இல்லை/iu.test(last)
      const negatedPriorDelivery = /\b(?:no|nahi)\s+delivery\b|नहीं\s+डिलीवरी|இல்லை\s+டெலிவரி|\bdon't\b|\bdo not\b/iu.test(prior)
      if (!negatedClause && !negatedPriorDelivery && !/\b(?:no|nahi|नहीं|இல்லை)\b/iu.test(clauses.at(-2)!)) {
        appointment = deliveryChoice(last, question)
      } else if (!negatedClause && !negatedPriorDelivery &&
        /\b(?:ghar (?:pe|par)|home|available|cash|phone|call)\b|घर पर|फ़ोन|फोन|வீட்டில்|போன்/iu.test(prior)) {
        appointment = deliveryChoice(last, question)
      }
    }
  }
  const adjustment = correction.exec(request)
  const confirmation = adjustment ? null : affirmative.exec(request)
  let rest = appointment ?? request.slice(adjustment?.[0].length ?? confirmation?.[0].length ?? 0)
  if (!confirmation) {
    rest = rest.replace(/^ok(?:ay)?, /u, '').replace(/^(?:change (?:it )?to |make it |reschedule(?: (?:it )?to)? |delivery )/u, '')
      .replace(/ (?:instead|कर दो|कर दीजिए|बेहतर (?:है|होगा)|க்கு மாற்றுங்கள்|மாற்றுங்கள்|நன்றாக இருக்கும்)$/u, '')
  }
  if (confirmation && !rest) return { kind: 'confirm', choice: {} }
  rest = rest.replace(/ (?:mein|me|में|ko|को)$/u, '')
    .replace(/நாளைக்கு/gu, 'நாளை')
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
