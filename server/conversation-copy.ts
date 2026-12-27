import { brandAllows, brandConfig, salutation } from './brand-config.ts'
import type { Language } from './conversation-intent.ts'
import { storedLanguage } from './conversation-intent.ts'
import type { OpeningReason } from './ndr-policy.ts'

type Slot = 'morning' | 'afternoon' | 'evening'
type Appointment = (date: string, slot: Slot) => string

export const chooseLanguage = 'English, Hinglish, हिंदी, தமிழ்?'

const openings: Record<OpeningReason, Record<Language, string>> = {
  CUSTOMER_NOT_REACHABLE: {
    en: "We couldn't complete your delivery. Which date and slot would you like for another attempt?",
    hinglish: 'Delivery nahi ho payi. Dobara delivery ke liye kaunsi date aur slot chahiye?',
    hi: 'डिलीवरी पूरी नहीं हो पाई। दोबारा डिलीवरी के लिए कौन सी तारीख और समय चाहिए?',
    ta: 'டெலிவரி செய்ய முடியவில்லை. மீண்டும் முயற்சிக்க எந்தத் தேதியும் நேரமும் உங்களுக்கு வசதியாக இருக்கும்?',
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: 'You asked for a later delivery. Which date and slot work for you?',
    hinglish: 'Aapne baad mein delivery maangi thi. Kaunsi date aur slot chahiye?',
    hi: 'आपने बाद में डिलीवरी माँगी थी। कौन सी तारीख और समय सुविधाजनक है?',
    ta: 'பிறகு டெலிவரி செய்யக் கோரியிருந்தீர்கள். எந்தத் தேதியும் நேரமும் உங்களுக்கு வசதியாக இருக்கும்?',
  },
  ADDRESS_ISSUE: {
    en: 'Could you share the house number and street, landmark, city and PIN for this delivery?',
    hinglish: 'Delivery ke liye house number aur street, landmark, city aur PIN batayein.',
    hi: 'डिलीवरी के लिए मकान नंबर और सड़क, नज़दीकी पहचान, शहर और पिन कोड बताएँ।',
    ta: 'டெலிவரிக்கான வீட்டு எண் மற்றும் தெரு, அடையாள இடம், நகரம், பின் கோடு ஆகியவற்றைத் தெரிவிக்கவும்.',
  },
  CUSTOMER_REFUSED: {
    en: 'Would you like to accept this delivery or refuse it?',
    hinglish: 'Aap yeh delivery lena chahte hain ya mana karna chahte hain?',
    hi: 'क्या आप यह डिलीवरी लेना चाहते हैं या मना करना चाहते हैं?',
    ta: 'இந்த டெலிவரியை ஏற்க விரும்புகிறீர்களா அல்லது மறுக்க விரும்புகிறீர்களா?',
  },
  COD_NOT_READY: {
    en: 'Would you like to switch to prepaid or choose a new delivery date and slot?',
    hinglish: 'Prepaid mein badalna chahenge ya delivery ki nayi date aur slot chunenge?',
    hi: 'क्या आप भुगतान प्रीपेड में बदलना चाहते हैं या डिलीवरी की नई तारीख और समय चुनेंगे?',
    ta: 'கட்டண முறையை முன்பணம் செலுத்தும் முறைக்கு மாற்ற வேண்டுமா, அல்லது புதிய டெலிவரி தேதியையும் நேரத்தையும் தேர்ந்தெடுக்க வேண்டுமா?',
  },
}

export function openingCopy(reason: OpeningReason, language?: string | null, brand?: string | null) {
  const known = storedLanguage(language) ?? brandConfig(brand).defaultLanguage
  if (!known) return chooseLanguage
  const copy = responseCopy(known)
  if (reason === 'ADDRESS_ISSUE' && !brandAllows(brand, 'address_update')) return copy.address
  if (reason === 'CUSTOMER_REFUSED' && !brandAllows(brand, 'rto')) return copy.refusal
  if (reason === 'COD_NOT_READY' && !brandAllows(brand, 'prepaid')) return copy.date
  if (reason !== 'CUSTOMER_REFUSED' && reason !== 'ADDRESS_ISSUE' && !brandAllows(brand, 'reattempt')) return copy.restricted
  return salutation(brand, known) + openings[reason][known]
}

const deliveryReminders: Record<Language, string> = {
  en: 'Just a reminder about your delivery. Please reply when you’re ready so we can help with the next step.',
  hinglish: 'Aapki delivery ke baare mein ek reminder. Jab aap taiyaar hon, reply karein taaki hum aage madad kar sakein.',
  hi: 'आपकी डिलीवरी के बारे में याद दिला रहे हैं। जब आप तैयार हों, जवाब दें ताकि हम आगे मदद कर सकें।',
  ta: 'உங்கள் டெலிவரி குறித்த நினைவூட்டல். நீங்கள் தயாரானதும் பதிலளிக்கவும். அடுத்த படிக்கு உதவுகிறோம்.',
}

export function deliveryReminder(language: string | null) {
  const known = storedLanguage(language)
  return { text: known ? deliveryReminders[known] : chooseLanguage, language: known }
}

type Copy = Record<'date' | 'slot' | 'unavailable' | 'address' | 'prepaid' | 'refusal' | 'dispute' | 'phone'
  | 'commercial' | 'off_topic' | 'abuse' | 'restricted' | 'rejected' | 'cancelled' | 'noReplay' | 'review' | 'verifying', string>
  & Record<'prompt' | 'restatement' | 'reminder' | 'booked', Appointment>

const hiSlots = { morning: 'सुबह', afternoon: 'दोपहर', evening: 'शाम' }
const taSlots = { morning: 'காலை', afternoon: 'மதியம்', evening: 'மாலை' }
const romanSlots = { morning: 'subah', afternoon: 'dopahar', evening: 'shaam' }

function day(date: string, locale = 'en-IN') {
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date(date + 'T00:00:00+05:30'))
}

const replies: Record<Language, Copy> = {
  en: {
    date: 'Please choose today or one of the next three days in IST, excluding Sundays.',
    slot: 'Which slot would you like, morning, afternoon or evening?',
    unavailable: 'Booking is currently unavailable. No delivery appointment has been booked.',
    address: 'I can’t update the address here. Please use the seller’s support channel.',
    prepaid: 'For prepaid options, please check with the seller. I haven’t changed the payment method.',
    refusal: 'I haven’t changed or returned the shipment. Please contact the seller about refusing it.',
    dispute: 'If you don’t recognise the order, please check with the seller before accepting it.',
    phone: 'Please contact the seller to update your phone number.',
    commercial: 'Please ask the seller about pricing, discounts or refunds.',
    off_topic: 'I can help with questions about this delivery.',
    abuse: 'I’ll end this chat here. Please contact the seller if you need further help.',
    restricted: 'Please contact the seller to resolve this delivery issue before rescheduling.',
    rejected: 'The delivery system rejected this appointment. Please choose another date or slot.',
    cancelled: 'This appointment request was cancelled before dispatch.',
    noReplay: 'I stopped this appointment request before sending it again.',
    review: 'This delivery appointment needs review before it can be confirmed.',
    verifying: 'I’m still waiting to verify your delivery appointment.',
    prompt: (date, slot) => `Would you like another delivery attempt on ${day(date)} in the ${slot} (IST)? Reply “confirm ${date} ${slot}” or “Yes, correct”.`,
    restatement: (date, slot) => `Please confirm the current choice by saying "confirm ${date} ${slot}".`,
    reminder: (date, slot) => `Please confirm ${date} ${slot} or choose a different date or slot.`,
    booked: (date, slot) => `Your delivery is booked for ${date} in the ${slot} (IST).`,
  },
  hinglish: {
    date: 'Aaj ya agle teen din mein se date chunein (IST). Sunday available nahi hai.',
    slot: 'Kaunsa slot chahiye, subah, dopahar ya shaam?',
    unavailable: 'Abhi booking nahi ho payi.',
    address: 'Address update ke liye seller ki support team se baat karein.',
    prepaid: 'Prepaid ke liye seller se poochhein. Payment method badla nahi hai.',
    refusal: 'Shipment return nahi kiya gaya. Delivery lene se mana karne ke liye seller se baat karein.',
    dispute: 'Agar yeh aapka order nahi hai, delivery lene se pehle seller se poochhein.',
    phone: 'Phone number badalne ke liye seller se baat karein.',
    commercial: 'Price, discount ya refund ke liye seller se poochhein.',
    off_topic: 'Main is delivery ke sawaalon mein madad kar sakta hoon.',
    abuse: 'Main chat yahin band kar raha hoon. Madad ke liye seller se baat karein.',
    restricted: 'Nayi delivery date chunne se pehle is dikkat ke liye seller se baat karein.',
    rejected: 'Delivery system ne yeh slot accept nahi kiya. Doosri date ya slot chunein.',
    cancelled: 'Booking request bhejne se pehle cancel ho gayi.',
    noReplay: 'Booking request dobara bhejne se pehle rok di gayi.',
    review: 'Booking confirm karne se pehle is request ki jaanch chahiye.',
    verifying: 'Delivery booking ki tasdeeq abhi baaki hai.',
    prompt: (date, slot) => `${day(date)} ko ${romanSlots[slot]} dobara delivery karein (IST)? “haan ${date} ${romanSlots[slot]}” ya “Haan, sahi hai” likhein.`,
    restatement: (date, slot) => `Abhi ke slot ke liye "haan ${date} ${romanSlots[slot]}" likhein.`,
    reminder: (date, slot) => `${date} ka ${romanSlots[slot]} slot confirm karein ya naya slot chunein.`,
    booked: (date, slot) => `Aapki delivery ${date} ko ${romanSlots[slot]} ke liye book ho gayi hai (IST).`,
  },
  hi: {
    date: 'आज या अगले तीन दिनों में से कोई तारीख चुनें (IST)। रविवार उपलब्ध नहीं है।',
    slot: 'कौन सा समय चाहिए, सुबह, दोपहर या शाम?',
    unavailable: 'अभी डिलीवरी का समय बुक नहीं हो सका।',
    address: 'पता बदलने के लिए विक्रेता की सहायता सेवा से संपर्क करें।',
    prepaid: 'प्रीपेड भुगतान के लिए विक्रेता से पूछें। भुगतान का तरीका नहीं बदला है।',
    refusal: 'शिपमेंट वापस नहीं भेजा गया है। डिलीवरी से मना करने के लिए विक्रेता से संपर्क करें।',
    dispute: 'अगर यह आपका ऑर्डर नहीं है, तो स्वीकार करने से पहले विक्रेता से संपर्क करें।',
    phone: 'फ़ोन नंबर बदलने के लिए विक्रेता से संपर्क करें।',
    commercial: 'मूल्य, छूट या रिफ़ंड के लिए विक्रेता से पूछें।',
    off_topic: 'मैं इस डिलीवरी से जुड़े सवालों में मदद कर सकता हूँ।',
    abuse: 'मैं यह चैट यहीं समाप्त कर रहा हूँ। मदद के लिए विक्रेता से संपर्क करें।',
    restricted: 'नई तारीख चुनने से पहले इस समस्या के लिए विक्रेता से संपर्क करें।',
    rejected: 'डिलीवरी सिस्टम ने यह समय स्वीकार नहीं किया। कोई और तारीख या समय चुनें।',
    cancelled: 'बुकिंग अनुरोध भेजने से पहले रद्द कर दिया गया।',
    noReplay: 'बुकिंग अनुरोध दोबारा भेजने से पहले रोक दिया गया।',
    review: 'बुकिंग की पुष्टि से पहले अनुरोध की जाँच ज़रूरी है।',
    verifying: 'डिलीवरी बुकिंग की पुष्टि अभी बाकी है।',
    prompt: (date, slot) => `क्या हम ${day(date, 'hi-IN')} को ${hiSlots[slot]} फिर से डिलीवरी करें (IST)? “हाँ ${date} ${hiSlots[slot]}” या “हाँ, सही है” लिखें।`,
    restatement: (date, slot) => `मौजूदा समय की पुष्टि के लिए “हाँ ${date} ${hiSlots[slot]}” लिखें।`,
    reminder: (date, slot) => `${date} को ${hiSlots[slot]} का समय पक्का करें या दूसरा समय चुनें।`,
    booked: (date, slot) => `आपकी डिलीवरी ${date} को ${hiSlots[slot]} के लिए बुक हो गई है (IST)।`,
  },
  ta: {
    date: 'இன்று அல்லது அடுத்த மூன்று நாட்களில் ஒரு தேதியைத் தேர்ந்தெடுக்கவும் (IST). ஞாயிறு கிடைக்காது.',
    slot: 'காலை, மதியம், மாலை ஆகியவற்றில் எந்த நேரம் உங்களுக்கு வசதி?',
    unavailable: 'இப்போது டெலிவரிக்கான நேரத்தை முன்பதிவு செய்ய முடியவில்லை.',
    address: 'முகவரியை மாற்ற விற்பனையாளரின் உதவிச் சேவையைத் தொடர்புகொள்ளவும்.',
    prepaid: 'முன்பணம் பற்றிய விவரங்களுக்கு விற்பனையாளரைக் கேளுங்கள். பணம் செலுத்தும் முறை மாறவில்லை.',
    refusal: 'பார்சல் திருப்பி அனுப்பப்படவில்லை. டெலிவரியை மறுக்க விற்பனையாளரைத் தொடர்புகொள்ளவும்.',
    dispute: 'இது உங்கள் ஆர்டர் இல்லையெனில், ஏற்றுக்கொள்ளும் முன் விற்பனையாளரிடம் விசாரிக்கவும்.',
    phone: 'தொலைபேசி எண்ணை மாற்ற விற்பனையாளரைத் தொடர்புகொள்ளவும்.',
    commercial: 'விலை, தள்ளுபடி அல்லது பணத்தைத் திரும்பப் பெறுவது பற்றி விற்பனையாளரிடம் கேளுங்கள்.',
    off_topic: 'இந்த டெலிவரி தொடர்பான கேள்விகளுக்கு என்னால் உதவ முடியும்.',
    abuse: 'இந்த உரையாடலை இத்துடன் முடிக்கிறேன். மேலும் உதவி தேவைப்பட்டால் விற்பனையாளரைத் தொடர்புகொள்ளவும்.',
    restricted: 'புதிய நேரத்தைத் தேர்ந்தெடுக்கும் முன் இந்தச் சிக்கலுக்கு விற்பனையாளரைத் தொடர்புகொள்ளவும்.',
    rejected: 'இந்த நேரத்தை டெலிவரி அமைப்பு ஏற்கவில்லை. வேறு தேதி அல்லது நேரத்தைத் தேர்ந்தெடுக்கவும்.',
    cancelled: 'முன்பதிவு கோரிக்கை அனுப்பப்படுவதற்கு முன் ரத்து செய்யப்பட்டது.',
    noReplay: 'முன்பதிவு கோரிக்கை மீண்டும் அனுப்பப்படுவதற்கு முன் நிறுத்தப்பட்டது.',
    review: 'முன்பதிவை உறுதிப்படுத்தும் முன் இந்தக் கோரிக்கையைச் சரிபார்க்க வேண்டும்.',
    verifying: 'டெலிவரி முன்பதிவு இன்னும் உறுதிப்படுத்தப்படவில்லை.',
    prompt: (date, slot) => `${day(date, 'ta-IN')} அன்று ${taSlots[slot]} மீண்டும் டெலிவரி செய்யலாமா (IST)? “ஆம் ${date} ${taSlots[slot]}” அல்லது “ஆம், சரி” என எழுதுங்கள்.`,
    restatement: (date, slot) => `தற்போதைய நேரத்தை உறுதிப்படுத்த “ஆம் ${date} ${taSlots[slot]}” என எழுதுங்கள்.`,
    reminder: (date, slot) => `${date} அன்று ${taSlots[slot]} நேரத்தை உறுதிப்படுத்துங்கள் அல்லது வேறு நேரத்தைத் தேர்ந்தெடுங்கள்.`,
    booked: (date, slot) => `உங்கள் டெலிவரி ${date} அன்று ${taSlots[slot]} நேரத்திற்கு முன்பதிவு செய்யப்பட்டுள்ளது (IST).`,
  },
}

export function responseCopy(language?: string | null) {
  return replies[storedLanguage(language) ?? 'en']
}

const reasons: Record<OpeningReason, Record<Language, string>> = {
  CUSTOMER_NOT_REACHABLE: {
    en: 'The delivery team couldn’t reach you on the last attempt.',
    hinglish: 'Pichhli delivery ke waqt aapse sampark nahi ho paaya.',
    hi: 'पिछली बार डिलीवरी के समय आपसे संपर्क नहीं हो पाया।',
    ta: 'கடந்த முறை டெலிவரியின்போது உங்களைத் தொடர்புகொள்ள முடியவில்லை.',
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: 'The last attempt was deferred after a request for a later delivery.',
    hinglish: 'Baad mein delivery ki request darj hui thi.',
    hi: 'बाद में डिलीवरी का अनुरोध दर्ज हुआ था।',
    ta: 'பிறகு டெலிவரி செய்யக் கோரிக்கை பதிவாகியுள்ளது.',
  },
  ADDRESS_ISSUE: {
    en: 'The delivery team reported a problem with the address.',
    hinglish: 'Delivery ke pate mein dikkat batayi gayi thi.',
    hi: 'डिलीवरी के पते में समस्या दर्ज हुई थी।',
    ta: 'டெலிவரி முகவரியில் சிக்கல் இருப்பதாகப் பதிவாகியுள்ளது.',
  },
  COD_NOT_READY: {
    en: 'The report says payment wasn’t ready at delivery.',
    hinglish: 'Delivery ke waqt payment taiyaar nahi thi, aisa record mein hai.',
    hi: 'रिकॉर्ड के अनुसार डिलीवरी के समय भुगतान तैयार नहीं था।',
    ta: 'டெலிவரியின்போது பணம் தயாராக இல்லை எனப் பதிவாகியுள்ளது.',
  },
  CUSTOMER_REFUSED: {
    en: 'The last delivery was marked as refused.',
    hinglish: 'Record ke mutabik delivery lene se mana kiya gaya tha.',
    hi: 'रिकॉर्ड में डिलीवरी लेने से इनकार दर्ज है।',
    ta: 'கடந்த முறை டெலிவரி மறுக்கப்பட்டதாகப் பதிவாகியுள்ளது.',
  },
}

export const assistanceCopy = {
  en: {
    tracking: 'I don’t have live tracking or an exact arrival time.',
    retry: 'Which day and slot would suit you for another attempt?',
    help: 'I didn’t understand. Ask about the last attempt or tell me your preferred day and slot.',
    agent: 'Type “agent” to request help from the support team.',
    queued: 'I’ve passed this chat to the support queue.',
    seller: 'Please contact the seller for further help.',
  },
  hinglish: {
    tracking: 'Mere paas live tracking ya delivery ka exact time nahi hai.',
    retry: 'Dobara delivery ke liye kaunsa din aur slot theek rahega?',
    help: 'Samajh nahi aaya. Pichhli delivery ke baare mein poochhein ya din aur slot batayein.',
    agent: 'Support team ki madad ke liye “agent” likhein.',
    queued: 'Maine yeh chat support team ki queue mein daal di hai.',
    seller: 'Aur madad ke liye seller se baat karein.',
  },
  hi: {
    tracking: 'मेरे पास लाइव ट्रैकिंग या पहुँचने का सही समय नहीं है।',
    retry: 'दोबारा डिलीवरी के लिए कौन सा दिन और समय ठीक रहेगा?',
    help: 'समझ नहीं आया। पिछली डिलीवरी के बारे में पूछें या दिन और समय बताएँ।',
    agent: 'सहायता के लिए “agent” लिखें।',
    queued: 'मैंने आपकी चैट सहायता टीम की कतार में डाल दी है।',
    seller: 'और मदद के लिए विक्रेता से संपर्क करें।',
  },
  ta: {
    tracking: 'பார்சல் இப்போது இருக்கும் இடமோ வந்து சேரும் சரியான நேரமோ எனக்குத் தெரியவில்லை.',
    retry: 'மீண்டும் டெலிவரி செய்ய எந்த நாளும் நேரமும் வசதியாக இருக்கும்?',
    help: 'எனக்குப் புரியவில்லை. கடந்த முயற்சியைப் பற்றிக் கேளுங்கள் அல்லது நாளையும் நேரத்தையும் சொல்லுங்கள்.',
    agent: 'உதவி பெற “agent” என அனுப்புங்கள்.',
    queued: 'உங்கள் உரையாடலை உதவிக் குழுவின் வரிசையில் சேர்த்துள்ளேன்.',
    seller: 'மேலும் உதவிக்கு விற்பனையாளரைத் தொடர்புகொள்ளுங்கள்.',
  },
} satisfies Record<Language, Record<string, string>>

export function deliveryExplanation(reason: OpeningReason, language: Language, tracking: boolean, guidance?: string) {
  const copy = assistanceCopy[language]
  const next = guidance ?? (reason === 'CUSTOMER_NOT_REACHABLE' || reason === 'FUTURE_DELIVERY_REQUESTED'
    ? copy.retry : openings[reason][language])
  return [reasons[reason][language], tracking && copy.tracking, next].filter(Boolean).join(' ')
}
