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

export function parseAddress(text: string, draft: Draft): Draft | null {
  if (/[\p{Cc}\p{Cf}\p{Cs}?]/u.test(text)) return null
  // Normalize only the prefix. Address values retain their original script and case.
  text = addressText(text)
  // Never turn an intent, question or negation into a positional field.
  if (/^(?:मेरा पता|मैं अपना|पता (?:गलत|बदल)|என் முகவரி|முகவரியை|i (?:want|need)|please |why |where |when |what |how |don't |do not |stop |mera pata|mujhe |पता नहीं|मुझे पता नहीं)/iu.test(text)) return null
  // An explicit correction replaces the line without moving the field cursor.
  const street = /^my (?:new |correct )?address is (\d{1,3} [^,;|]+)$/iu.exec(text)
  if (street) return field.safeParse(street[1]).success ? { line: street[1] } : null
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

export function addressCopy(language?: string | null) {
  const mode = storedLanguage(language) ?? 'en'
  const words = copy[mode]
  return {
    ask(draft: Draft) {
      const name = missing(draft)
      return name ? words[names.indexOf(name)] + '?' : unclear[mode]
    },
    prompt: (value: Draft, revision?: number) => names.map((name, i) => words[i] + ': ' + value[name]).join('\n')
      + '\n' + (revision === undefined ? writeUnavailable[mode] : words[4] + ' #' + revision),
    writeUnavailable: writeUnavailable[mode],
    unserviceable: words[5], unavailable: words[6], confirmed: words[7], rejected: words[8], review: words[9],
  }
}

export function matchesConfirmation(text: string, revision: number) {
  const phrase = text.trim().replace(/[.!।]$/u, '').toLowerCase()
  return Object.values(copy).some(words => phrase === words[4].toLowerCase() + ' #' + revision)
}
