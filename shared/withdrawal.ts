export function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase().replace(/[’‘]/gu, "'").replace(/\s+/gu, ' ')
    .replace(/[०-९௦-௯]/gu, digit => String(digit.charCodeAt(0) - (digit < '௦' ? 0x966 : 0xBE6)))
}

const withdrawal = [
  "don't message me", 'do not message me', 'stop sending me messages', 'stop texting me',
  "don't text me", 'do not text me', 'no more messages', 'stop messaging me', 'do not contact me again', 'do not contact me', "don't contact me again", "don't contact me",
  "i don't want any further messages", 'i do not want any further messages', 'remove me from this messaging list',
  'मुझे अब संदेश न भेजें', 'मुझे मैसेज मत भेजना', 'मुझे दोबारा मैसेज मत करना',
  'ab mujhe message mat karo', 'mujhe dobara message mat karna', 'message bhejna band karo',
  'இனி செய்தி அனுப்ப வேண்டாம்', 'எனக்கு இனி செய்தி அனுப்ப வேண்டாம்', 'இனி என்னை தொடர்பு கொள்ள வேண்டாம்',
  'mujhe phir message mat karna', 'mujhe dobara message mat karo', 'mujhe message mat karna',
  'mujhe message mat karo', 'mujhe dobara contact mat karo', 'message band karo',
  'मुझे दोबारा संदेश न भेजें', 'मुझे फिर संदेश मत भेजो', 'मुझे मैसेज मत करो', 'मुझसे दोबारा संपर्क न करें',
  'मुझे संदेश मत भेजो', 'मुझे फिर से संपर्क मत करो', 'मुझे दोबारा संपर्क मत करें', 'संदेश भेजना बंद करो',
  'இனி எனக்கு செய்தி அனுப்பாதீர்கள்', 'மீண்டும் செய்தி அனுப்ப வேண்டாம்', 'செய்தி அனுப்புவதை நிறுத்துங்கள்',
  'எனக்கு செய்தி அனுப்பாதீர்கள்', 'மீண்டும் என்னை தொடர்பு கொள்ளாதீர்கள்', 'என்னைத் தொடர்பு கொள்ளாதீர்கள்',
]

export function isStop(text: string) {
  // Punctuation separates explicit commands from unrelated shipment instructions.
  const normalized = normalize(text.replace(/[\r\n]+/gu, ';'))
  const clauses = normalized.split(/[.!?,;:।]+| and (?=(?:please )?(?:stop messaging|unsubscribe|do not contact|don't message))/u)
  return clauses.some(part => {
    const clause = part.trim().replace(/^please /u, '')
    if (clause === 'stop' || clause === 'unsubscribe' || clause === 'unsubscribe me') return true
    if (/^stop (?:ab )?(?:bhejna|send karna) band (?:karo|kar|kijiye)$/u.test(clause)) return true
    return withdrawal.some(phrase => clause === phrase || clause.startsWith(phrase + ' '))
      || /^(?:stop|unsubscribe) (?:and|please)\b/.test(clause)
  })
}

