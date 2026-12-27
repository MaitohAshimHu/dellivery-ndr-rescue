import { z } from 'zod'
import { languagePrefix, storedLanguage } from './conversation-intent.ts'

export const pin = z.string().regex(/^[1-9]\d{5}$/)
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}:=]|(?:\p{N}[\s().+/-]*){4}|\b(?:phone|mobile|otp|telephone|prepaid|cancel|confirm|yes|pin|pincode|tomorrow|reschedule|change|address)\b|फोन|मोबाइल|தொலைபேசி|ஓடிபி/iu
const field = z.string().max(512).refine(s => s.trim() === s && /\p{L}/u.test(s) && !unsafe.test(s))
export const fields = z.strictObject({ line: field, landmark: field, city: field, pin })
export type Draft = Partial<z.infer<typeof fields>>
const names = ['line', 'landmark', 'city', 'pin'] as const
const labels = [
  /^(?:line1?|house|street|address|pata|ghar|पता|घर|முகவரி|வீடு)$/iu,
  /^(?:landmark|nishani|पहचान|लैंडमार्क|அடையாளம்)$/iu,
  /^(?:city|shahar|shehar|शहर|நகரம்)$/iu,
  /^(?:pin(?: code|code)?|पिन(?: कोड)?|பின்(?: கோடு)?|அஞ்சல் குறியீடு)$/iu,
]
export function missing(draft: Draft) {
  return names.find(name => !draft[name])
}

function addressText(text: string) {
  const trimmed = text.trim()
  return languagePrefix(trimmed)?.rest ?? trimmed
}

const naturalLeadClauses = [
  /^(?:sorry[,! ]+)?(?:the |my )?(?:delivery )?address (?:is |seems )?(?:wrong|incorrect|changed|updated|not right|incomplete)[.!।,;:\s-]+/iu,
  /^(?:(?:the |my )?(?:flat|house|door|plot|building|apt|apartment|room|floor)(?:\s+(?:no\.?|number))?\s+(?:is|was)\s+(?:missing|wrong|incorrect|not there|incomplete))[.!।,;:\s-]+/iu,
  /^(?:(?:please )?(?:update|correct|change)(?: (?:the|my) address)?)[.!।,;:\s:-]+/iu,
  /^(?:wrong|incorrect|new|updated|correct|full|complete) (?:address|one)[.!।,;:\s:-]+/iu,
  /^(?:it is|it's|its|here(?:'s| is)|address\s*:|please (?:update|change|send|deliver)(?: it| (?:the |my )?(?:address|parcel|order))? to|update (?:it )?to|change (?:it )?to|deliver (?:it )?(?:to|at)|send (?:it )?(?:to|at)|my (?:new |correct |updated )?address is|the (?:new |correct |updated )?address is|here is (?:my |the )?(?:new |correct )?address)[,:\s-]+/iu,
  /^(?:(?:mera|meri|yeh|ye)\s+)?(?:delivery\s+)?(?:address|pata)\s+(?:galat|wrong|change|badal)\s*(?:hai|ho gaya hai|ho gaya|karna hai|kar do|karo)?[.!।,;:\s-]+/iu,
  /^(?:(?:naya|new|sahi|correct)\s+)?(?:address|pata)\s*(?:yeh|ye|yah)?\s*(?:hai|he)?[.!।,;:\s:-]+/iu,
  /^(?:(?:yeh|ye|yah)\s+(?:hai|he)|(?:ise|isko)\s+(?:yahan|idhar|is\s+(?:address|pate)\s+(?:par|pe))\s+(?:bhej(?:o| do| dena| dijiye)?|deliver\s+kar(?:o| do| dena)?))[,:\s-]+/iu,
  /^(?:मेरा\s+|यह\s+)?पता\s+(?:गलत|बदल(?: गया|ना)?)\s*(?:है|हैं)?[.!।,;:\s-]+/u,
  /^(?:(?:मेरा\s+)?(?:नया|सही)\s+पता(?:\s+यह)?\s*(?:है|हैं)?|यह\s+है|इसे\s+यहाँ\s+भेज(?:ें| दो| दीजिए)?)[,!।;:\s-]+/u,
  /^(?:என்\s+|எனது\s+)?முகவரி\s+(?:தவறானது|தவறு|தப்பு|மாறிவிட்டது|மாற்றவும்|மாற்ற\s+வேண்டும்)[.!।,;:\s-]+/u,
  /^(?:(?:புதிய|சரியான)\s+முகவரி(?:\s+இதுதான்|\s+இது)?|இதுதான்|இங்கே\s+அனுப்புங்கள்)[,!।;:\s-]+/u,
]

const trailingFiller = /(?:[,;.!।\s]+(?:please|hai|hain|he|h|kar\s*do|karo|kar\s*dein|bhej\s*do|bhejo|bhej\s*dein|bhej\s*dijiye|deliver\s+kar(?:o| do| dena| dijiye)?|(?:par|pe|mein|me)\s+(?:bhej|deliver)\s*(?:o|do|dein|dijiye|karo|kar\s*do)?|को\s+भेज(?:ें| दो| दीजिए)|पर\s+भेज(?:ें| दो| दीजिए)|में\s+भेज(?:ें| दो| दीजिए)|डिलीवर\s+कर(?:ें| दो| दीजिए)|कर\s+दें|कर\s+दीजिए|है|हैं|ஆகும்|இருக்கிறது|அனுப்புங்கள்|அனுப்புங்க|மாற்றுங்கள்|செய்(?:யுங்கள்|யவும்)))+$/iu

const landmarkPrefix = /^(?:landmark|nishani|पहचान|लैंडमार्क|அடையாளம்|near|nr\.?|opp\.?|opposite|beside|behind|next\s+to|close\s+to|paas|pas|सामने|पास|नज़दीक|नजदीक|அருகில்|அருகே|எதிரில்)\s+(.+)$/iu
const landmarkPostfix = /^(.+?)\s*(?:(?:\s+)(?:ke\s+paas|ke\s+pas|ke\s+samne|ke\s+saamne|ke\s+peeche|ke\s+bagal\s+(?:mein|me)|ke\s+nazdeek|ke\s+najdeek)|के\s+पास|के\s+सामने|के\s+पीछे|के\s+बगल\s+में|के\s+नज़दीक|के\s+नजदीक|அருகில்|அருகே|எதிரில்|பின்னால்|பக்கத்தில்)(?:\s+(?:hai|hain|है|हैं))?$/iu
const inlineLandmarkPrefix = /^(.+?)\s+(?:landmark|near|nr\.?|opp\.?|opposite|beside|behind|next\s+to|close\s+to)\s+(.+)$/iu
const inlineLandmarkPostfix = /^(.+?)\s+([\p{L}\p{M}\p{N}.'&/ -]+?)\s*(?:(?:\s+)(?:ke\s+paas|ke\s+pas|ke\s+samne|ke\s+saamne|ke\s+peeche)|के\s+पास|के\s+सामने|के\s+पीछे|के\s+नज़दीक|के\s+नजदीक|அருகில்|அருகே|எதிரில்|பக்கத்தில்)$/iu

const trailingPinLabel = /(?:[,;.!।\s]+|\b)(?:pin\s*code|pincode|postal\s*code|pin|पिन\s*कोड|पिनकोड|पिन|பின்\s*கோடு|பின்கோடு|பின்|அஞ்சல்\s*குறியீடு)\s*(?:[:=\-–—]\s*|\s+)(\p{N}{5,6})(?=[.!।,;\s]*$)/iu
const trailingBarePin = /(?:[,;|]\s*|\s+)(\p{N}{5,6})(?=[.!।,;\s]*$)/u
const trailingPinClean = /[,;.!।\s]+(?:hai|hain|है|हैं|please|ஆகும்|இருக்கிறது)?$/iu

function cleanSegment(value: string) {
  return value.trim().replace(/^[,;.!।\-–—\s]+|[,;.!।\-–—\s]+$/gu, '').replace(trailingFiller, '').trim()
}

export function parseNaturalAddress(text: string): { draft: Draft; malformedPin: boolean; natural: boolean } | null {
  if (/[\p{Cc}\p{Cf}\p{Cs}?]/u.test(text)) return null
  const raw = addressText(text)
  if (/^(?:stop|why|where|when|what|how|don't|do not|पता नहीं|मुझे पता नहीं)\b/iu.test(raw)) return null
  if (/\b(?:phone|mobile|otp|telephone)\b|फोन|मोबाइल|தொலைபேசி|ஓடிபி/iu.test(raw)) return null

  let body = raw
  let strippedLead = false
  for (let i = 0; i < 4; i++) {
    const pattern = naturalLeadClauses.find(re => re.test(body))
    if (!pattern) break
    const next = body.replace(pattern, '').trim()
    if (!next || next === body) break
    body = next
    strippedLead = true
  }
  if (!body || /^(?:मेरा पता|पता बदल|என் முகவரி|முகவரியை|i (?:want|need)|please )/iu.test(body)) return null

  // Reject bare lead-only or labeled key:value inputs so existing parsers handle them.
  if (body.includes('=') || /(?<!\b(?:pin\s*code|pincode|pin|पिन\s*कोड|पिन|பின்\s*கோடு|பின்)\s*):/iu.test(body)) {
    if (!/^(?:pin\s*code|pincode|pin|पिन\s*कोड|पिन|பின்\s*கோடு|பின்)\s*:/iu.test(body) && body.includes(':')) return null
  }
  if (/^(?:new\s+|correct\s+|updated\s+)?address\s*$/iu.test(body)) return null

  let extractedPin: string | undefined
  let malformedPin = false
  let hasPinToken = false
  const withoutTrailingFiller = body.replace(trailingFiller, '').trim()
  const pinMatch = trailingPinLabel.exec(withoutTrailingFiller)
  if (pinMatch) {
    hasPinToken = true
    const code = pinMatch[1]!
    if (pin.safeParse(code).success) extractedPin = code
    else malformedPin = true
    body = withoutTrailingFiller.slice(0, pinMatch.index).replace(trailingPinClean, '').trim()
  } else if (strippedLead) {
    const bareMatch = trailingBarePin.exec(withoutTrailingFiller)
    if (bareMatch) {
      hasPinToken = true
      const code = bareMatch[1]!
      if (pin.safeParse(code).success) extractedPin = code
      else malformedPin = true
      body = withoutTrailingFiller.slice(0, bareMatch.index).replace(trailingPinClean, '').trim()
    }
  }
  body = body.replace(trailingFiller, '').replace(/^[,;.!।\-–—\s]+|[,;.!।\-–—\s]+$/gu, '').trim()

  const segments = body.split(/[;|]/u.test(body) ? /\s*[;|]\s*/u : /\s*,\s*/u).map(cleanSegment).filter(Boolean)
  let line: string | undefined
  let landmark: string | undefined
  let city: string | undefined
  let foundLandmark = false

  const lmIndex = segments.findIndex(seg => landmarkPrefix.test(seg) || landmarkPostfix.test(seg))
  if (lmIndex > 0) {
    foundLandmark = true
    const lmSeg = segments[lmIndex]!
    const match = landmarkPrefix.exec(lmSeg) ?? landmarkPostfix.exec(lmSeg)
    landmark = cleanSegment(match![1]!)
    line = segments.slice(0, lmIndex).join(', ')
    const after = segments.slice(lmIndex + 1)
    if (after.length === 1) city = after[0]
    else if (after.length > 1) {
      city = after.at(-1)
      line = [line, ...after.slice(0, -1)].filter(Boolean).join(', ')
    }
  } else if (lmIndex === 0 && segments.length >= 2 && (strippedLead || hasPinToken)) {
    // Allow landmark-first when a street isn't separated by comma, otherwise leave to standalone handler.
    return null
  } else if (segments.length >= 1) {
    // Check inline landmark marker inside a segment (only when it has a preceding street).
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const pre = inlineLandmarkPrefix.exec(seg)
      const post = pre ? null : inlineLandmarkPostfix.exec(seg)
      if (pre && pre[1]!.trim() && pre[2]!.trim()) {
        foundLandmark = true
        line = [...segments.slice(0, i), cleanSegment(pre[1]!)].filter(Boolean).join(', ')
        landmark = cleanSegment(pre[2]!)
        const after = segments.slice(i + 1)
        if (after.length === 1) city = after[0]
        else if (after.length > 1) {
          city = after.at(-1)
          line = [line, ...after.slice(0, -1)].filter(Boolean).join(', ')
        }
        break
      }
      if (post && post[1]!.trim() && post[2]!.trim()) {
        // Split trailing street + landmark when separated by space without comma: keep street tokens before landmark name.
        foundLandmark = true
        line = [...segments.slice(0, i), cleanSegment(post[1]!)].filter(Boolean).join(', ')
        landmark = cleanSegment(post[2]!)
        const after = segments.slice(i + 1)
        if (after.length === 1) city = after[0]
        else if (after.length > 1) {
          city = after.at(-1)
          line = [line, ...after.slice(0, -1)].filter(Boolean).join(', ')
        }
        break
      }
    }
  }

  if (!strippedLead && !hasPinToken && !(foundLandmark && line)) return null

  if (!foundLandmark && segments.length) {
    if (segments.length === 1) line = segments[0]
    else if (segments.length === 2) [line, city] = segments
    else if (segments.length === 3) [line, landmark, city] = segments
    else if (segments.length >= 4) {
      city = segments.at(-1)
      landmark = segments.at(-2)
      line = segments.slice(0, -2).join(', ')
    }
  }

  const candidate: Draft = {
    ...(line ? { line } : {}),
    ...(landmark ? { landmark } : {}),
    ...(city ? { city } : {}),
    ...(extractedPin ? { pin: extractedPin } : {}),
  }
  if (!Object.keys(candidate).length && !malformedPin) return null
  const parsed = fields.partial().safeParse(candidate)
  if (!parsed.success) return null
  return { draft: parsed.data, malformedPin, natural: true }
}

const naturalPinReply = /^(?:(?:sorry|oops|my mistake|maaf (?:karna|kijiye)|माफ़ कीजिए|माफ कीजिए|क्षमा करें|மன்னிக்கவும்)[,!।;\s]+)?(?:(?:it\s+is|it's|its|actually|try|use|(?:the\s+|my\s+|new\s+|correct\s+|sahi\s+)?pin(?:\s*code|code)?(?:\s+is)?|(?:सही\s+|नया\s+)?पिन(?:\s*कोड|कोड)?|சரியான\s+பின்(?:\s*கோடு)?)\s+)?([1-9]\d{5})(?:\s+(?:hai|he|है|ஆகும்))?[.!।,\s]*$/iu

export function parseAddress(text: string, draft: Draft): Draft | null {
  if (/[\p{Cc}\p{Cf}\p{Cs}?]/u.test(text)) return null
  // Normalize only the prefix. Address values retain their original script and case.
  text = addressText(text)
  // An explicit correction replaces the line without moving the field cursor.
  const street = /^my (?:new |correct )?address is (\d{1,3} [^,;|]+)$/iu.exec(text)
  if (street) return field.safeParse(street[1]).success ? { line: street[1] } : null
  const hasExplicitLabel = /[:=]/u.test(text) && !/^(?:pin\s*code|pincode|pin|पिन\s*कोड|पिन|பின்\s*கோடு|பின்)\s*:/iu.test(text)
  const startsWithLabeledKey = hasExplicitLabel && labels.some(pattern => pattern.test(/^([^:=]+)[:=]/u.exec(text)?.[1]?.trim() ?? ''))
  if (!startsWithLabeledKey) {
    const pinOnly = naturalPinReply.exec(text)
    if (pinOnly && (draft.line || draft.landmark || draft.city)) return { pin: pinOnly[1]! }
    const natural = parseNaturalAddress(text)
    if (natural) {
      if (Object.keys(natural.draft).length) return natural.draft
      if (natural.malformedPin) return null
    }
  }
  // Never turn an intent, question or negation into a positional field.
  if (/^(?:मेरा पता|मैं अपना|पता (?:गलत|बदल)|என் முகவரி|முகவரியை|i (?:want|need)|please |why |where |when |what |how |don't |do not |stop |mera pata|mujhe |पता नहीं|मुझे पता नहीं)/iu.test(text)) return null
  const parts = text.split(/[;|]/u.test(text) ? /\s*[;|]\s*/u : /\s*,\s*/u)
  const result: Draft = {}
  if (/[:=]/u.test(text)) {
    for (const part of parts) {
      const pair = /^([^:=]+)[:=](.+)$/u.exec(part)
      if (!pair) return null
      const name = names[labels.findIndex(label => label.test(pair[1]!.trim()))]
      if (!name || name in result) return null
      result[name] = pair[2]!.trim()
    }
  } else if (parts.length === 4) {
    const [line, landmark, city, pin] = parts
    Object.assign(result, { line, landmark, city, pin })
  } else if (parts.length <= 3 && /^(?:house|flat|plot|building|door|मकान|घर|வீடு)\s*(?:no\.?\s*)?[\p{N}#]/iu.test(text)) {
    if (parts.some(part => !part)) return null
    result.line = text
  } else if (parts.length === 1) {
    const name = pin.safeParse(text).success ? 'pin' : /^(?:near |opposite |पास |அருகில் )/iu.test(text) ? 'landmark' : missing(draft)
    if (!name || /^(?:ok|no|thanks|haan|हाँ|ஆம்|retry|status)$/iu.test(text)) return null
    result[name] = text
  } else return null
  const parsed = fields.partial().safeParse(result)
  if (parsed.success) return parsed.data
  // Retain independently labeled text when the only invalid field is the PIN.
  if (result.pin && Object.keys(result).length > 1 &&
    parsed.error.issues.every(issue => issue.path[0] === 'pin')) {
    return { ...result, pin: undefined }
  }
  return null
}

export function looksLikeAddressEdit(text: string) {
  const value = addressText(text)
  if (value.endsWith('?')) return false
  const label = /^([^:=]+)[:=]/u.exec(value)?.[1]?.trim()
  if (label && labels.some(pattern => pattern.test(label))) return true
  return /^\p{N}+$/u.test(value) || /^(?:pin(?: code|code)?|पिन|பின்)\s+\p{N}/iu.test(value) ||
    value.split(/[;,|]/u).length === 4
}

const unclear = {
  en: 'I couldn’t identify an address change. Please label the field you want to correct.',
  hinglish: 'Address ka badlav samajh nahi aaya. Field ka naam aur nayi value bhejein.',
  hi: 'पते में बदलाव समझ नहीं आया। कृपया फ़ील्ड का नाम और नई जानकारी भेजें।',
  ta: 'முகவரி மாற்றம் புரியவில்லை. மாற்ற வேண்டிய பகுதியின் பெயரையும் புதிய விவரத்தையும் அனுப்பவும்.',
}

const writeUnavailable = {
  en: 'Address changes are unavailable here.',
  hinglish: 'Yahan address update nahi ho sakta.',
  hi: 'यहाँ पता बदलने की सुविधा उपलब्ध नहीं है।',
  ta: 'இங்கு முகவரியை மாற்ற முடியாது.',
}

const copy = {
  en: ['House and street', 'Landmark', 'City', 'PIN', 'Confirm', 'Please send another PIN.', 'PIN check unavailable. Retry with the same message.', 'Address updated.', 'Address update rejected.', 'Address update unverified.'],
  hinglish: ['Ghar aur gali', 'Landmark', 'Shehar', 'PIN', 'Pakka', 'Doosra PIN bhejein.', 'PIN check abhi nahi hua. Wahi message dobara bhejein.', 'Address update ho gaya.', 'Address update reject hua.', 'Address update ki pushti nahi hui.'],
  hi: ['घर और गली', 'लैंडमार्क', 'शहर', 'पिन', 'पुष्टि', 'दूसरा पिन भेजें।', 'पिन जाँच उपलब्ध नहीं है। वही संदेश फिर भेजें।', 'पता बदल गया है।', 'पता अस्वीकार हुआ।', 'पता बदलने की पुष्टि नहीं हुई।'],
  ta: ['வீடு மற்றும் தெரு', 'அடையாளம்', 'நகரம்', 'பின்', 'உறுதி', 'வேறு பின் அனுப்பவும்.', 'பின் சரிபார்க்க இயலவில்லை. அதே செய்தியை மீண்டும் அனுப்பவும்.', 'முகவரி மாற்றப்பட்டது.', 'முகவரி மாற்றம் நிராகரிக்கப்பட்டது.', 'முகவரி மாற்றம் உறுதியாகவில்லை.'],
} as const

const promptOption = {
  en: 'or reply "Yes, correct"',
  hinglish: 'ya "Haan, sahi hai" likhein',
  hi: 'या "हाँ, सही है" लिखें',
  ta: 'அல்லது "ஆம், சரி" என எழுதுங்கள்',
} as const

export function addressCopy(language?: string | null) {
  const mode = storedLanguage(language) ?? 'en'
  const words = copy[mode]
  return {
    ask(draft: Draft) {
      const name = missing(draft)
      return name ? words[names.indexOf(name)] + '?' : unclear[mode]
    },
    prompt: (value: Draft, revision?: number) => names.map((name, i) => words[i] + ': ' + value[name]).join('\n')
      + '\n' + (revision === undefined ? writeUnavailable[mode] : `${words[4]} #${revision} ${promptOption[mode]}`),
    writeUnavailable: writeUnavailable[mode],
    unserviceable: words[5], unavailable: words[6], confirmed: words[7], rejected: words[8], review: words[9],
  }
}

export function matchesConfirmation(text: string, revision: number) {
  const phrase = text.trim().replace(/[.!।]$/u, '').toLowerCase()
  return Object.values(copy).some(words => phrase === words[4].toLowerCase() + ' #' + revision)
}
