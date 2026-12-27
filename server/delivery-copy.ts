import { storedLanguage, type Language } from './conversation-intent.ts'
import type { ConfirmedDeliveryAction } from './tms/delivery-actions.ts'

const copy = {
  en: {
    prepaid: 'Switch this shipment from cash on delivery to prepaid?',
    rto: 'Return this shipment to the sender? If it is returned, this delivery will end.',
    confirm: 'Reply with',
    paymentInfo: 'For prepaid conversion, ask me to switch to prepaid. The transport system sends the payment link.',
    clarify: 'I understand you did not place this order. Could someone else in your household have ordered it?',
    reconsider: 'I’ve noted that you still want the delivery. Please contact the seller to arrange another attempt.',
    reconsiderPending: 'I’ve recorded that you still want the delivery for review. A new attempt has yet to be arranged.',
    processing: 'This change is still being processed. You can send the same confirmation to check its status.',
    prepaidDone: 'The transport system sent the payment link. Payment is still pending.',
    rtoDone: 'The transport system confirmed the return to sender. Physical return is not confirmed yet.',
    review: 'I can’t confirm this change yet. It needs review.',
    rejected: 'The transport system rejected this change.',
    unavailable: 'I can’t make this change here. Please contact the seller.',
  },
  hinglish: {
    prepaid: 'Is shipment ko cash on delivery se prepaid mein badal dein?',
    rto: 'Shipment sender ko lauta dein? Wapas hone par yeh delivery band ho jayegi.',
    confirm: 'Jawaab dein',
    paymentInfo: 'Prepaid ke liye prepaid mein badalne ko kahein. Payment link transport system bhejta hai.',
    clarify: 'Kya aapke ghar mein kisi aur ne yeh order kiya ho sakta hai?',
    reconsider: 'Maine note kiya hai ki aap delivery chahte hain. Dobara delivery ke liye seller se baat karein.',
    reconsiderPending: 'Maine review ke liye darj kiya hai ki aap delivery chahte hain. Nayi delivery abhi tay nahi hai.',
    processing: 'Yeh badlaav abhi process ho raha hai. Status jaanne ke liye wahi confirmation bhejein.',
    prepaidDone: 'Transport system ne payment link bhej diya hai. Payment abhi pending hai.',
    rtoDone: 'Transport system ne sender ko return instruction confirm kar diya hai. Abhi physical return confirm nahi hua hai.',
    review: 'Is badlaav ki abhi pushti nahi hui hai. Iski jaanch zaroori hai.',
    rejected: 'Transport system ne yeh badlaav reject kar diya hai.',
    unavailable: 'Yeh badlaav yahan se nahi ho sakta. Seller se baat karein.',
  },
  hi: {
    prepaid: 'क्या इस शिपमेंट का भुगतान कैश ऑन डिलीवरी से प्रीपेड में बदल दें?',
    rto: 'क्या शिपमेंट प्रेषक को लौटा दें? लौटने पर यह डिलीवरी समाप्त हो जाएगी।',
    confirm: 'जवाब में लिखें',
    paymentInfo: 'प्रीपेड के लिए भुगतान का तरीका बदलने को कहें। भुगतान लिंक परिवहन प्रणाली भेजती है।',
    clarify: 'क्या आपके घर में किसी और ने यह ऑर्डर किया हो सकता है?',
    reconsider: 'मैंने दर्ज किया है कि आप डिलीवरी चाहते हैं। दोबारा डिलीवरी के लिए विक्रेता से संपर्क करें।',
    reconsiderPending: 'समीक्षा के लिए दर्ज किया गया है कि आप डिलीवरी चाहते हैं। नई डिलीवरी अभी तय नहीं हुई है।',
    processing: 'इस बदलाव पर कार्रवाई चल रही है। स्थिति जानने के लिए वही पुष्टि फिर भेजें।',
    prepaidDone: 'परिवहन प्रणाली ने भुगतान लिंक भेज दिया है। भुगतान अभी बाकी है।',
    rtoDone: 'परिवहन प्रणाली ने प्रेषक को वापसी के निर्देश की पुष्टि की है। अभी भौतिक वापसी की पुष्टि नहीं हुई है।',
    review: 'इस बदलाव की अभी पुष्टि नहीं हुई है। इसकी समीक्षा ज़रूरी है।',
    rejected: 'परिवहन प्रणाली ने इस बदलाव को अस्वीकार कर दिया है।',
    unavailable: 'यह बदलाव यहाँ से नहीं हो सकता। विक्रेता से संपर्क करें।',
  },
  ta: {
    prepaid: 'இந்தப் பார்சலுக்கான கட்டணத்தைப் பெறும்போது செலுத்துவதிலிருந்து முன்பணமாக மாற்றவா?',
    rto: 'இந்தப் பார்சலை அனுப்பியவரிடமே திருப்பி அனுப்பவா? திருப்பியனுப்பினால் இந்த டெலிவரி முடிவடையும்.',
    confirm: 'இவ்வாறு பதிலளிக்கவும்',
    paymentInfo: 'முன்பணமாக மாற்றச் சொல்லுங்கள். கட்டண இணைப்பை போக்குவரத்து அமைப்பு அனுப்பும்.',
    clarify: 'உங்கள் வீட்டில் வேறு யாராவது இந்த ஆர்டரைச் செய்திருக்க முடியுமா?',
    reconsider: 'நீங்கள் டெலிவரியை விரும்புவதாகப் பதிவு செய்துள்ளோம். மீண்டும் டெலிவரி செய்ய விற்பனையாளரைத் தொடர்புகொள்ளுங்கள்.',
    reconsiderPending: 'நீங்கள் டெலிவரியை விரும்புவதாக மதிப்பாய்வுக்குப் பதிவு செய்துள்ளோம். புதிய டெலிவரி இன்னும் ஏற்பாடு செய்யப்படவில்லை.',
    processing: 'இந்த மாற்றம் செயலாக்கத்தில் உள்ளது. அதன் நிலையை அறிய அதே உறுதிப்படுத்தலை மீண்டும் அனுப்புங்கள்.',
    prepaidDone: 'போக்குவரத்து அமைப்பு கட்டண இணைப்பை அனுப்பியுள்ளது. கட்டணம் இன்னும் நிலுவையில் உள்ளது.',
    rtoDone: 'அனுப்பியவரிடம் திருப்பி அனுப்பும் அறிவுறுத்தலை போக்குவரத்து அமைப்பு உறுதிசெய்துள்ளது. பொருள் திரும்பிச் சேர்ந்தது இன்னும் உறுதியாகவில்லை.',
    review: 'இந்த மாற்றம் இன்னும் உறுதியாகவில்லை. அதைச் சரிபார்க்க வேண்டும்.',
    rejected: 'போக்குவரத்து அமைப்பு இந்த மாற்றத்தை நிராகரித்தது.',
    unavailable: 'இந்த மாற்றத்தை இங்கே செய்ய இயலாது. விற்பனையாளரைத் தொடர்புகொள்ளுங்கள்.',
  },
} satisfies Record<Language, Record<string, string>>

const commands: Record<Language, Record<ConfirmedDeliveryAction, string>> = {
  en: { prepaid: 'Confirm prepaid', rto: 'Confirm return' },
  hinglish: { prepaid: 'Pakka prepaid', rto: 'Pakka return' },
  hi: { prepaid: 'प्रीपेड की पुष्टि', rto: 'वापसी की पुष्टि' },
  ta: { prepaid: 'முன்பணத்தை உறுதி செய்', rto: 'திருப்பத்தை உறுதி செய்' },
}

export function deliveryCopy(language?: string | null) {
  return copy[storedLanguage(language) ?? 'en']
}

export function deliveryPrompt(language: string | null, kind: ConfirmedDeliveryAction, revision: number) {
  const lang = storedLanguage(language) ?? 'en'
  return `${copy[lang][kind]} ${copy[lang].confirm} “${commands[lang][kind]} #${revision}”.`
}

export function deliveryCompletion(language: string | null, kind: ConfirmedDeliveryAction) {
  return deliveryCopy(language)[kind === 'prepaid' ? 'prepaidDone' : 'rtoDone']
}

export function deliveryConfirmation(text: string) {
  const words = text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
    .replace(/[०-९௦-௯]/gu, digit => String(digit.charCodeAt(0) - (digit < '௦' ? 0x966 : 0xBE6)))
  const match = /^(.+) #([1-9]\d{0,9})[.!।]?$/u.exec(words)
  if (!match) return null
  for (const localized of Object.values(commands)) {
    if (match[1] === localized.prepaid.toLowerCase()) return { kind: 'prepaid' as const, revision: Number(match[2]) }
    if (match[1] === localized.rto.toLowerCase()) return { kind: 'rto' as const, revision: Number(match[2]) }
  }
  return null
}

export function requestsPrepaid(words: string) {
  return /^(?:switch to prepaid|convert to prepaid|(?:i want to |i would like to |i'd like to )?pay (?:online|by link)|send (?:me )?(?:a |the )?payment link|online pay karna hai|ऑनलाइन भुगतान करना है|ஆன்லைனில் பணம் செலுத்த வேண்டும்|i want prepaid|change (?:the )?payment (?:mode|method) to prepaid|make it prepaid|prepaid kar do|prepaid karo|प्रीपेड कर दें|प्रीपेड में बदलें|முன்பணமாக மாற்றுங்கள்)$/u.test(words)
}

export function requestsReturn(words: string) {
  return /^(?:i refuse(?: (?:this|the) delivery)?|i (?:do not|don't) want (?:(?:this|the) )?delivery|refuse(?: delivery)?|reject delivery|return to sender|(?:(?:i want to|i would like to|i'd like to) )?(?:return (?:it|(?:this|the) (?:shipment|parcel|order|product))|send it back)|wapas bhej do|वापस भेज(?:ें| दो)|திருப்பி அனுப்புங்கள்|rto|delivery nahi chahiye|delivery lene se mana karta hoon|डिलीवरी नहीं चाहिए|டெலிவரி வேண்டாம்|டெலிவரியை மறுக்கிறேன்)$/u.test(words)
}

export function withdrawsDeliveryChange(words: string, kind: ConfirmedDeliveryAction) {
  return kind === 'prepaid' ?
    /^(?:keep (?:cod|cash on delivery)|(?:do not|don't) (?:switch to|convert to) prepaid|cod hi rakho|कैश ऑन डिलीवरी ही रखें|கையில் பணம் செலுத்துவேன்)$/u.test(words) :
    /^(?:(?:do not|don't) return (?:it|the shipment)|return mat karo|वापस मत भेजें|திருப்பி அனுப்பாதீர்கள்)$/u.test(words)
}
