import type { OpsLanguage, OpsTemplateId } from './ops.ts'

export type OperatorTemplate = {
  id: OpsTemplateId
  label: string
  category: 'status' | 'scheduling' | 'address' | 'payment' | 'return' | 'commercial' | 'account'
  text: Record<OpsLanguage, string>
}

export const operatorTemplates: readonly OperatorTemplate[] = [
  {
    id: 'checking_status',
    label: 'Reviewing shipment',
    category: 'status',
    text: {
      en: 'An operations desk agent is now reviewing your delivery details and will share an update shortly.',
      hinglish: 'Operations desk team aapki delivery details review kar rahi hai. Jald hi update diya jayega.',
      hi: 'ऑपरेशंस डेस्क आपकी डिलीवरी की जानकारी देख रहा है। जल्द ही अपडेट दिया जाएगा।',
      ta: 'செயல்பாட்டுக் குழு உங்கள் டெலிவரி விவரங்களைப் பரிசீலித்து வருகிறது. விரைவில் தகவல் தெரிவிக்கப்படும்.',
    },
  },
  {
    id: 'reattempt_followup',
    label: 'Ask preferred slot',
    category: 'scheduling',
    text: {
      en: 'Please share your preferred delivery date and time slot (morning, afternoon or evening, IST). We will verify availability before confirming.',
      hinglish: 'Apni pasand ki delivery date aur slot (subah, dopahar ya shaam, IST) batayein. Availability check karke confirm kiya jayega.',
      hi: 'कृपया अपनी पसंद की डिलीवरी तारीख और समय (सुबह, दोपहर या शाम, IST) बताएँ। उपलब्धता की जाँच के बाद ही पुष्टि की जाएगी।',
      ta: 'உங்களுக்கு வசதியான டெலிவரி தேதியையும் நேரத்தையும் (காலை, மதியம் அல்லது மாலை, IST) தெரிவிக்கவும். கிடைக்கும்தன்மையைச் சரிபார்த்த பின்னரே உறுதி செய்யப்படும்.',
    },
  },
  {
    id: 'address_under_review',
    label: 'Address review note',
    category: 'address',
    text: {
      en: 'I have noted your address query for review. No address change has been applied yet.',
      hinglish: 'Aapki address request review ke liye note kar li gayi hai. Abhi address change nahi hua hai.',
      hi: 'पते से जुड़ा आपका अनुरोध समीक्षा के लिए दर्ज किया गया है। अभी पते में कोई बदलाव नहीं हुआ है।',
      ta: 'உங்கள் முகவரி தொடர்பான கோரிக்கை பரிசீலனைக்காகப் பதிவு செய்யப்பட்டுள்ளது. முகவரியில் இன்னும் மாற்றம் செய்யப்படவில்லை.',
    },
  },
  {
    id: 'prepaid_seller_guidance',
    label: 'Prepaid guidance',
    category: 'payment',
    text: {
      en: 'Prepaid payment links are issued only by the transport system. I cannot confirm payment completion in this chat.',
      hinglish: 'Prepaid payment link sirf transport system bhejta hai. Main is chat mein payment settlement confirm nahi kar sakta.',
      hi: 'प्रीपेड भुगतान लिंक केवल परिवहन प्रणाली भेजती है। मैं इस चैट में भुगतान पूरा होने की पुष्टि नहीं कर सकता।',
      ta: 'முன்பணக் கட்டண இணைப்பைப் போக்குவரத்து அமைப்பு மட்டுமே அனுப்பும். இந்த உரையாடலில் கட்டணம் முடிந்ததை உறுதிப்படுத்த முடியாது.',
    },
  },
  {
    id: 'rto_clarification',
    label: 'Clarify return request',
    category: 'return',
    text: {
      en: 'Before proceeding further, please confirm whether you still want this delivery or if you want to raise a return request with the seller.',
      hinglish: 'Aage badhne se pehle batayein ki kya aap yeh delivery chahte hain ya seller ke saath return request raise karni hai.',
      hi: 'आगे बढ़ने से पहले कृपया बताएँ कि क्या आप यह डिलीवरी चाहते हैं या विक्रेता के पास वापसी अनुरोध दर्ज करना चाहते हैं।',
      ta: 'தொடர்வதற்கு முன், இந்த டெலிவரியை நீங்கள் ஏற்க விரும்புகிறீர்களா அல்லது விற்பனையாளரிடம் திருப்பி அனுப்பும் கோரிக்கை வைக்க விரும்புகிறீர்களா என்பதைத் தெரிவிக்கவும்.',
    },
  },
  {
    id: 'commercial_seller_redirect',
    label: 'Redirect pricing/refund',
    category: 'commercial',
    text: {
      en: 'For pricing, discounts, free delivery or refunds, please contact the seller directly. I cannot authorize those changes here.',
      hinglish: 'Price, discount, free delivery ya refund ke liye seedhe seller se sampark karein. Yeh yahan se authorize nahi ho sakta.',
      hi: 'मूल्य, छूट, निःशुल्क डिलीवरी या रिफ़ंड के लिए कृपया सीधे विक्रेता से संपर्क करें। यहाँ से इसकी अनुमति नहीं दी जा सकती।',
      ta: 'விலை, தள்ளுபடி, இலவச டெலிவரி அல்லது பணம் திரும்பப் பெறுவது குறித்து விற்பனையாளரை நேரடியாகத் தொடர்புகொள்ளவும். இங்கே அவற்றை அனுமதிக்க இயலாது.',
    },
  },
  {
    id: 'phone_seller_redirect',
    label: 'Redirect phone update',
    category: 'account',
    text: {
      en: 'To change the phone number on this order, please reach out to the seller support team.',
      hinglish: 'Is order ka phone number badalne ke liye seller ki support team se sampark karein.',
      hi: 'इस ऑर्डर का फ़ोन नंबर बदलने के लिए कृपया विक्रेता की सहायता टीम से संपर्क करें।',
      ta: 'இந்த ஆர்டரின் தொலைபேசி எண்ணை மாற்ற விற்பனையாளரின் உதவிக்குழுவைத் தொடர்புகொள்ளவும்.',
    },
  },
]

const templateById = new Map<OpsTemplateId, OperatorTemplate>(
  operatorTemplates.map(item => [item.id, item]),
)

export function getOperatorTemplateText(id: OpsTemplateId, language: OpsLanguage) {
  return templateById.get(id)?.text[language] ?? null
}

export type OperatorPolicyResult =
  | { allowed: true }
  | { allowed: false; reason: 'commercial_promise' | 'unverified_outcome' | 'external_link' | 'invalid_text' }

const linkPattern = /(?:https?:\/\/|upi:\/\/|www\.[^\s]+)/iu

const commercialPatterns: readonly RegExp[] = [
  /\b(?:refund|cashback|discount|coupon|voucher|waiver|waive|compensation|credit note|price drop)\b.{0,30}\b(?:approved|processed|issued|guaranteed|promised|given|grant(?:ed)?|will be|we will|you will|offer(?:ed)?)\b/iu,
  /\b(?:refund|discount|cashback)\s+(?:approved|processed|issued|guaranteed|granted)\b/iu,
  /\b(?:give|offer|grant|approve|issue|process|guarantee|promise)\b.{0,30}\b(?:refund|cashback|discount|coupon|voucher|waiver|compensation|free delivery)\b/iu,
  /\b\d+\s*%\s*(?:off|discount|cashback)\b/iu,
  /\bfree delivery\b.{0,24}\b(?:approved|confirmed|guaranteed|promised|for you|tomorrow|today|available|given|applied)\b/iu,
  /\b(?:delivery|shipping)\s+(?:is|will be)\s+free\b/iu,
  /\b(?:refund|discount|cashback|coupon|free delivery)\b.{0,24}\b(?:mil jayega|de denge|de raha|pakka|approved|done|ho gaya|kar diya)\b/iu,
  /(?:रिफ़ंड|रिफंड|छूट|कैशबैक|निःशुल्क डिलीवरी|फ्री डिलीवरी).{0,24}(?:मिल जाएगा|दिया जाएगा|स्वीकृत|पक्का|हो गया|कर दिया|देंगे)/u,
  /(?:பணம் திரும்ப|தள்ளுபடி|இலவச டெலிவரி).{0,24}(?:கிடைக்கும்|அனுமதி|உறுதி|வழங்கப்படும்|முடிந்தது)/u,
]

const unverifiedOutcomePatterns: readonly RegExp[] = [
  /\b(?:delivery|attempt|re-?attempt|slot|appointment)\s+(?:(?:is|has been|was)\s+)?(?:booked|confirmed|scheduled|rescheduled|updated|completed)\b/iu,
  /\b(?:i|we)\s+(?:have|'ve)\s+(?:booked|confirmed|scheduled|rescheduled|updated|changed|processed|completed)\s+(?:your|the)\s+(?:delivery|slot|appointment|address|payment|return|rto|refund)\b/iu,
  /\baddress\s+(?:(?:is|has been|was)\s+)?(?:updated|changed|saved|confirmed)\b/iu,
  /\bpayment\s+(?:(?:is|has been|was)\s+)?(?:received|confirmed|settled|completed|paid)\b/iu,
  /\b(?:return|rto)\s+(?:(?:is|has been|was)\s+)?(?:completed|confirmed|initiated|done|processed)\b/iu,
  /\b(?:refund|payment)\s+(?:(?:is|has been|was)\s+)?(?:processed|issued|approved|settled|confirmed|received)\b/iu,
  /\b(?:delivery|slot|address|payment|return|rto)\b.{0,20}\b(?:book ho gaya|confirm ho gaya|update ho gaya|ho gayi hai|badal diya gaya|complete ho gaya)\b/iu,
  /(?:डिलीवरी|स्लॉट|पता|भुगतान|वापसी).{0,24}(?:बुक हो गया|बुक हो गई|पक्का हो गया|बदल गया|पूरा हो गया|स्वीकार हो गया|हो गया है)/u,
  /(?:டெலிவரி|முகவரி|கட்டணம்|திருப்பம்).{0,24}(?:உறுதி செய்யப்பட்டது|முன்பதிவு செய்யப்பட்டது|மாற்றப்பட்டது|முடிந்தது|பெறப்பட்டது)/u,
]

// Defense-in-depth check on free-form operator text. It never silently rewrites text.
// Limitations: heuristic pattern checks cannot catch novel phrasing, typos or mixed-script evasion;
// operator training, reviewed templates and immutable message audit logs remain mandatory.
export function checkOperatorMessagePolicy(text: string): OperatorPolicyResult {
  if (!text.trim() || text.length > 2000) return { allowed: false, reason: 'invalid_text' }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/.test(text)) {
    return { allowed: false, reason: 'invalid_text' }
  }
  const normalized = text.normalize('NFKC').replace(/\s+/gu, ' ')
  if (linkPattern.test(normalized)) return { allowed: false, reason: 'external_link' }
  for (const pattern of commercialPatterns) {
    if (pattern.test(normalized)) return { allowed: false, reason: 'commercial_promise' }
  }
  for (const pattern of unverifiedOutcomePatterns) {
    if (pattern.test(normalized)) return { allowed: false, reason: 'unverified_outcome' }
  }
  return { allowed: true }
}
