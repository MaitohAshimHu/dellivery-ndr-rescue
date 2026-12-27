import type { OpsLanguage } from '../shared/ops.ts'
import type { CustomerHistory, CustomerMessage } from '../shared/customer.ts'
import type { DraftValidationError, ReconciliationResult } from './customer-state.ts'

export type CustomerUiLanguage = OpsLanguage

export type CustomerCopy = {
  htmlLang: string
  brandName: string
  supportSubtitle: string
  backHome: string
  languageLabel: string
  checkingSession: string
  bootstrapRetry: string
  bootstrapError: string
  accessEyebrow: string
  accessTitle: string
  accessIntro: string
  codeLabel: string
  codePlaceholder: string
  codeHint: string
  showCode: string
  hideCode: string
  submitCode: string
  submittingCode: string
  privacyNote: string
  errInvalidGrant: string
  errInvalidCodeFormat: string
  errOrigin: string
  errUnavailable: string
  errNetwork: string
  errRateLimit: (seconds?: number) => string
  noticeExpired: string
  noticeChanged: string
  noticeChangedLogout: string
  noticeSignedOut: string
  noticeSignOutUnconfirmed: string
  noticeStopOrExpired: string
  shipmentRefLabel: string
  supportAutomated: string
  supportWaiting: string
  supportHuman: string
  supportUnavailable: string
  stateOpen: string
  stateAwaiting: string
  stateProcessing: string
  stateClosed: string
  closedReadOnlyNote: string
  unavailableNote: string
  humanOwnedNote: string
  humanWaitingNote: string
  reconnecting: string
  paused: string
  stopButton: string
  stoppingButton: string
  retryStopButton: string
  stopUnconfirmed: string
  stopUnauthorized: string
  stopScreenTitle: string
  stopScreenBody: string
  stopScreenNote: string
  demoOpeningChat: string
  demoUnavailableNotice: string
  demoUnavailableHelp: string
  staffUnavailableNotice: string
  staffUnavailableHelp: string
  enterNewCode: string
  signOut: string
  signingOut: string
  loadOlder: string
  loadingOlder: string
  loadOlderError: string
  emptyMessages: string
  newMessageBelow: string
  senderYou: string
  senderAssistant: string
  senderHuman: string
  retentionExpired: string
  retentionUnavailable: string
  composerLabel: string
  composerPlaceholder: string
  composerHelp: string
  sendButton: string
  sendingButton: string
  checkConversationButton: string
  clearDraftButton: string
  charLimitError: string
  byteLimitError: (bytes: number) => string
  invalidCharsError: string
  bytesLabel: (bytes: number, max: number) => string
  uncertainSending: string
  uncertainPendingCheck: string
  reconcileMatched: string
  reconcileNewActivity: string
  reconcileNotObserved: string
  humanConflictNotice: string
  generalConflictNotice: string
  sendInvalidError: string
  sendRateLimited: (seconds?: number) => string
  refreshHistoryButton: string
  historyError: string
  announcementPrefix: (sender: string) => string
}

const en: CustomerCopy = {
  htmlLang: 'en',
  brandName: 'Dellivery',
  supportSubtitle: 'Support',
  backHome: 'Home',
  languageLabel: 'Language',
  checkingSession: 'Checking for an active conversation…',
  bootstrapRetry: 'Try again',
  bootstrapError: 'Unable to reach delivery support right now. Check your connection and try again, or enter an access code below.',
  accessEyebrow: 'Delivery assistance',
  accessTitle: 'Continue your delivery conversation',
  accessIntro: 'Enter the one-time access code shared with you to review updates and respond about your shipment.',
  codeLabel: 'Access code',
  codePlaceholder: 'Enter access code',
  codeHint: 'Codes work once and expire shortly after they are issued.',
  showCode: 'Show',
  hideCode: 'Hide',
  submitCode: 'Open conversation',
  submittingCode: 'Opening…',
  privacyNote: 'Your access code is cleared as soon as you submit and is never stored on this device.',
  errInvalidGrant: 'This access code is invalid, expired, or has already been used. Request a new code and try again.',
  errInvalidCodeFormat: 'Check the access code and try again. Remove any extra spaces or line breaks.',
  errOrigin: 'This page cannot verify the request from the current web address. Open the official link and try again.',
  errUnavailable: 'Delivery support is temporarily unavailable. Wait a moment and try again.',
  errNetwork: 'Could not connect to delivery support. Check your connection and try again.',
  errRateLimit: seconds => seconds
    ? `Too many requests. Wait about ${seconds} seconds before trying again.`
    : 'Too many requests. Wait a moment before trying again.',
  noticeExpired: 'Your session expired or is no longer active. Enter a new access code to continue.',
  noticeChanged: 'Another delivery conversation became active in this browser. This view was cleared and will not switch automatically.',
  noticeChangedLogout: 'Another delivery conversation is active in this browser, so this tab was cleared without signing that conversation out.',
  noticeSignedOut: 'You have signed out and cleared this conversation from this browser.',
  noticeSignOutUnconfirmed: 'This view was cleared on your device, but sign-out could not be confirmed with the server. Close this tab or try again when connected.',
  noticeStopOrExpired: 'This conversation is no longer accessible. Your session may have expired or messages may already have been stopped.',
  shipmentRefLabel: 'Shipment',
  supportAutomated: 'Automated assistance',
  supportWaiting: 'Waiting for support',
  supportHuman: 'Support executive',
  supportUnavailable: 'Replies unavailable',
  stateOpen: 'Active',
  stateAwaiting: 'Confirmation needed',
  stateProcessing: 'Processing update',
  stateClosed: 'Closed · Read-only',
  closedReadOnlyNote: 'This conversation is closed and read-only. Messages below reflect the latest recorded updates.',
  unavailableNote: 'Automated replies are currently turned off for this conversation. You can still review messages or stop further contact.',
  humanOwnedNote: 'A support executive is handling this conversation. Replies may not be immediate.',
  humanWaitingNote: 'Your request is waiting for a support executive.',
  reconnecting: 'Reconnecting…',
  paused: 'Updates paused',
  stopButton: 'Stop messages',
  stoppingButton: 'Stopping…',
  retryStopButton: 'Retry stop',
  stopUnconfirmed: 'Could not confirm whether messages were stopped. Your preference is not yet confirmed—tap Retry stop when ready.',
  stopUnauthorized: 'This conversation is no longer accessible. We could not confirm a new stop request here.',
  stopScreenTitle: 'Messages stopped',
  stopScreenBody: 'You will not receive further messages for this delivery conversation.',
  stopScreenNote: 'Your conversation history and drafts have been cleared from this view.',
  demoOpeningChat: 'Opening chat…',
  demoUnavailableNotice: 'This chat has stopped or your review has expired.',
  demoUnavailableHelp: 'Open another case from the operations desk or end this review.',
  staffUnavailableNotice: 'This conversation is no longer available or your session has expired.',
  staffUnavailableHelp: 'Return to the operations console to open another eligible conversation or sign in again.',
  enterNewCode: 'Open another conversation',
  signOut: 'Sign out',
  signingOut: 'Signing out…',
  loadOlder: 'Load older messages',
  loadingOlder: 'Loading older messages…',
  loadOlderError: 'Could not load older messages. Try again.',
  emptyMessages: 'No messages are available yet.',
  newMessageBelow: 'New message below',
  senderYou: 'You',
  senderAssistant: 'Delivery assistant',
  senderHuman: 'Support executive',
  retentionExpired: 'Message no longer available under retention policy.',
  retentionUnavailable: 'Message content is unavailable.',
  composerLabel: 'Your message',
  composerPlaceholder: 'Type a message about your delivery…',
  composerHelp: 'Enter to send · Shift+Enter for newline',
  sendButton: 'Send',
  sendingButton: 'Sending…',
  checkConversationButton: 'Check conversation',
  clearDraftButton: 'Clear draft',
  charLimitError: 'Keep your message within 2,000 characters.',
  byteLimitError: bytes => `This message exceeds the 4 KB size limit (${bytes} / 4096 bytes). Shorten it before sending.`,
  invalidCharsError: 'Remove unsupported control characters from your message.',
  bytesLabel: (bytes, max) => `${bytes}/${max} bytes`,
  uncertainSending: 'Delivery status could not be confirmed. Refreshing your conversation before allowing another send…',
  uncertainPendingCheck: 'We could not refresh the conversation yet, so delivery status is still unknown. Check the conversation before sending again.',
  reconcileMatched: 'Delivery status was uncertain. After refreshing, a message with matching text appears below. Clear your draft if it is already there, or click Send again only if you intend to send it twice.',
  reconcileNewActivity: 'Delivery status was uncertain. After refreshing, new activity appeared in the conversation. Review it before sending again.',
  reconcileNotObserved: 'Delivery status was uncertain. After refreshing, no matching message appeared yet. Review the conversation and click Send again if you still want to send it.',
  humanConflictNotice: 'Automated replies are currently unavailable for this conversation. Your draft was kept—check the latest messages before trying again.',
  generalConflictNotice: 'The conversation updated while your message was being sent. Your draft was kept—review the latest messages first.',
  sendInvalidError: 'Your message could not be sent. Check length and characters and try again.',
  sendRateLimited: seconds => seconds
    ? `Please wait about ${seconds} seconds before sending another message.`
    : 'Please wait a moment before sending another message.',
  refreshHistoryButton: 'Refresh',
  historyError: 'Could not refresh messages right now.',
  announcementPrefix: sender => `${sender}: `,
}

const hinglish: CustomerCopy = {
  ...en,
  htmlLang: 'en-IN',
  supportSubtitle: 'Madad',
  backHome: 'Home',
  checkingSession: 'Active conversation check ho raha hai…',
  bootstrapRetry: 'Dobara try karein',
  bootstrapError: 'Abhi delivery support se connect nahi ho pa raha. Connection check karke dobara try karein ya access code dalein.',
  accessEyebrow: 'Delivery madad',
  accessTitle: 'Apni delivery conversation kholein',
  accessIntro: 'Apne shipment ke updates dekhne aur reply karne ke liye ek baar ka access code dalein.',
  codeLabel: 'Access code',
  codePlaceholder: 'Apna one-time access code paste karein',
  codeHint: 'Yeh code sirf ek baar kaam karta hai aur jaldi expire ho jata hai.',
  submitCode: 'Conversation kholein',
  submittingCode: 'Khol rahe hain…',
  privacyNote: 'Submit karte hi access code clear ho jata hai aur is device par save nahi hota.',
  errInvalidGrant: 'Yeh access code galat hai, expire ho chuka hai, ya pehle use ho chuka hai. Naya code lekar try karein.',
  noticeExpired: 'Aapka session expire ya band ho gaya hai. Aage badhne ke liye naya access code dalein.',
  noticeChanged: 'Is browser mein dusri delivery conversation active ho gayi hai. Yeh view clear kar diya gaya hai.',
  noticeChangedLogout: 'Is browser mein dusri conversation active hai, isliye is tab ko bina usse sign out kiye clear kar diya gaya.',
  noticeSignedOut: 'Aap sign out ho gaye hain aur yeh conversation is browser se clear ho gayi hai.',
  shipmentRefLabel: 'Shipment',
  supportAutomated: 'Automated sahayata',
  supportWaiting: 'Support ka intezaar',
  supportHuman: 'Support executive',
  supportUnavailable: 'Replies abhi band hain',
  stateOpen: 'Active',
  stateAwaiting: 'Confirmation zaroori',
  stateProcessing: 'Update process ho raha hai',
  stateClosed: 'Closed · Read-only',
  closedReadOnlyNote: 'Yeh conversation band hai aur sirf padhne ke liye hai. Niche latest recorded updates dikh rahe hain.',
  unavailableNote: 'Automated replies abhi is conversation ke liye band hain. Aap messages dekh sakte hain ya contact band kar sakte hain.',
  humanOwnedNote: 'Ek support executive is conversation ko dekh rahe hain. Reply mein thoda samay lag sakta hai.',
  humanWaitingNote: 'Aapki request abhi kisi support executive ko assign honi baaki hai.',
  stopButton: 'Messages band karein',
  stoppingButton: 'Band ho raha hai…',
  retryStopButton: 'Dobara stop try karein',
  stopUnconfirmed: 'Confirm nahi ho saka ki messages band hue ya nahi. Ready hone par Dobara stop try karein.',
  stopScreenTitle: 'Messages band ho gaye',
  stopScreenBody: 'Is delivery conversation ke liye aapko aage messages nahi bheje jayenge.',
  stopScreenNote: 'Aapki conversation history aur draft is screen se clear kar diye gaye hain.',
  demoOpeningChat: 'Chat khul raha hai…',
  demoUnavailableNotice: 'Yeh chat band ho gayi hai ya aapka review expire ho gaya hai.',
  demoUnavailableHelp: 'Operations desk se dusra case kholein ya yeh review band karein.',
  staffUnavailableNotice: 'Yeh conversation ab available nahi hai ya aapka session expire ho gaya hai.',
  staffUnavailableHelp: 'Operations console par laut kar dusra eligible conversation kholein ya dobara sign in karein.',
  enterNewCode: 'Dusri conversation kholein',
  signOut: 'Sign out',
  signingOut: 'Sign out ho raha hai…',
  loadOlder: 'Purane messages dekhein',
  loadingOlder: 'Load ho raha hai…',
  emptyMessages: 'Abhi koi messages available nahi hain.',
  newMessageBelow: 'Niche naya message hai',
  senderYou: 'Aap',
  senderAssistant: 'Delivery assistant',
  senderHuman: 'Support executive',
  retentionExpired: 'Yeh message ab retention policy ke tahat available nahi hai.',
  retentionUnavailable: 'Is message ka content abhi available nahi hai.',
  composerLabel: 'Aapka message',
  composerPlaceholder: 'Apni delivery ke bare mein message likhein…',
  sendButton: 'Bhejein',
  sendingButton: 'Bhej rahe hain…',
  checkConversationButton: 'Conversation check karein',
  clearDraftButton: 'Draft hatayein',
  uncertainSending: 'Message ka status confirm nahi hua. Dobara bhejne se pehle conversation refresh ho raha hai…',
  uncertainPendingCheck: 'Conversation abhi refresh nahi ho saka, isliye status abhi uncertain hai. Dobara bhejne se pehle check karein.',
  reconcileMatched: 'Status uncertain tha. Refresh ke baad matching text wala message niche dikh raha hai. Agar woh pehle hi ja chuka hai to draft clear kar dein.',
  reconcileNewActivity: 'Status uncertain tha. Refresh ke baad nayi activity dikhi hai. Dobara bhejne se pehle check karein.',
  reconcileNotObserved: 'Status uncertain tha. Refresh ke baad abhi matching message nahi dikha. Check karke zaroorat ho to dobara Bhejein.',
  humanConflictNotice: 'Is conversation ke liye automated replies abhi available nahi hain. Aapka draft save hai—dobara try karne se pehle latest messages dekh lein.',
  refreshHistoryButton: 'Refresh',
}

const hi: CustomerCopy = {
  ...en,
  htmlLang: 'hi',
  brandName: 'Dellivery',
  supportSubtitle: 'सहायता',
  backHome: 'होम',
  languageLabel: 'भाषा',
  checkingSession: 'सक्रिय बातचीत की जाँच हो रही है…',
  bootstrapRetry: 'पुनः प्रयास करें',
  bootstrapError: 'अभी डिलीवरी सहायता से संपर्क नहीं हो पा रहा है। कनेक्शन जाँचें और पुनः प्रयास करें, या नीचे एक्सेस कोड दर्ज करें।',
  accessEyebrow: 'डिलीवरी सहायता',
  accessTitle: 'अपनी डिलीवरी बातचीत खोलें',
  accessIntro: 'अपनी डिलीवरी के अपडेट देखने और उत्तर देने के लिए आपको मिला एक बार का एक्सेस कोड दर्ज करें।',
  codeLabel: 'एक्सेस कोड',
  codePlaceholder: 'अपना एक बार का एक्सेस कोड पेस्ट करें',
  codeHint: 'यह कोड केवल एक बार काम करता है और कुछ समय में समाप्त हो जाता है।',
  showCode: 'दिखाएँ',
  hideCode: 'छुपाएँ',
  submitCode: 'बातचीत खोलें',
  submittingCode: 'खुल रहा है…',
  privacyNote: 'सबमिट करते ही एक्सेस कोड हट जाता है और इस डिवाइस पर सहेजा नहीं जाता।',
  errInvalidGrant: 'यह एक्सेस कोड गलत, समाप्त या पहले ही उपयोग किया जा चुका है। नया कोड लेकर पुनः प्रयास करें।',
  errInvalidCodeFormat: 'एक्सेस कोड जाँचें और अतिरिक्त स्पेस हटाकर पुनः प्रयास करें।',
  errOrigin: 'इस पते से अनुरोध की पुष्टि नहीं हो सकी। आधिकारिक लिंक खोलकर पुनः प्रयास करें।',
  errUnavailable: 'डिलीवरी सहायता अभी अस्थायी रूप से उपलब्ध नहीं है। थोड़ी देर बाद पुनः प्रयास करें।',
  errNetwork: 'डिलीवरी सहायता से जुड़ नहीं सके। इंटरनेट कनेक्शन जाँचकर पुनः प्रयास करें।',
  errRateLimit: seconds => seconds
    ? `बहुत अधिक अनुरोध हुए। कृपया लगभग ${seconds} सेकंड बाद पुनः प्रयास करें।`
    : 'बहुत अधिक अनुरोध हुए। कृपया थोड़ी देर बाद पुनः प्रयास करें।',
  noticeExpired: 'आपका सत्र समाप्त हो गया है या सक्रिय नहीं है। जारी रखने के लिए नया एक्सेस कोड दर्ज करें।',
  noticeChanged: 'इस ब्राउज़र में दूसरी डिलीवरी बातचीत सक्रिय हो गई है। यह स्क्रीन साफ़ कर दी गई है।',
  noticeChangedLogout: 'इस ब्राउज़र में दूसरी बातचीत सक्रिय है, इसलिए उस बातचीत को साइन आउट किए बिना यह टैब साफ़ कर दिया गया।',
  noticeSignedOut: 'आप साइन आउट हो चुके हैं और यह बातचीत इस ब्राउज़र से साफ़ कर दी गई है।',
  noticeSignOutUnconfirmed: 'यह स्क्रीन साफ़ कर दी गई है, लेकिन सर्वर पर साइन आउट की पुष्टि नहीं हो सकी। कृपया यह टैब बंद करें।',
  noticeStopOrExpired: 'यह बातचीत अब उपलब्ध नहीं है। संभवतः आपका सत्र समाप्त हो गया है या संदेश रोक दिए गए हैं।',
  shipmentRefLabel: 'शिपमेंट',
  supportAutomated: 'स्वचालित सहायता',
  supportWaiting: 'सहायता की प्रतीक्षा',
  supportHuman: 'सहायता प्रतिनिधि',
  supportUnavailable: 'उत्तर अभी बंद हैं',
  stateOpen: 'सक्रिय',
  stateAwaiting: 'पुष्टि आवश्यक',
  stateProcessing: 'अपडेट प्रक्रिया में',
  stateClosed: 'बंद · केवल पढ़ने के लिए',
  closedReadOnlyNote: 'यह बातचीत बंद है और केवल पढ़ने के लिए है। नीचे नवीनतम दर्ज अपडेट दिखाए गए हैं।',
  unavailableNote: 'इस बातचीत के लिए स्वचालित उत्तर अभी बंद हैं। आप संदेश देख सकते हैं या संदेश बंद कर सकते हैं।',
  humanOwnedNote: 'एक सहायता प्रतिनिधि आपकी बातचीत देख रहे हैं। उत्तर में थोड़ा समय लग सकता है।',
  humanWaitingNote: 'आपका अनुरोध अभी किसी सहायता प्रतिनिधि को सौंपा जाना बाकी है।',
  reconnecting: 'पुनः जुड़ रहा है…',
  paused: 'अपडेट रुके हैं',
  stopButton: 'संदेश रोकें',
  stoppingButton: 'रोका जा रहा है…',
  retryStopButton: 'फिर से रोकें',
  stopUnconfirmed: 'संदेश रुकने की पुष्टि नहीं हो सकी। तैयार होने पर फिर से रोकें चुनें।',
  stopUnauthorized: 'यह बातचीत अब उपलब्ध नहीं है। हम यहाँ से नए रोक अनुरोध की पुष्टि नहीं कर सके।',
  stopScreenTitle: 'संदेश रोक दिए गए',
  stopScreenBody: 'इस डिलीवरी बातचीत के लिए आपको आगे संदेश नहीं भेजे जाएँगे।',
  stopScreenNote: 'आपकी बातचीत का इतिहास और ड्राफ़्ट इस स्क्रीन से साफ़ कर दिए गए हैं।',
  demoOpeningChat: 'चैट खुल रही है…',
  demoUnavailableNotice: 'यह चैट बंद हो गई है या आपकी समीक्षा समाप्त हो गई है।',
  demoUnavailableHelp: 'ऑपरेशन्स डेस्क से दूसरा केस खोलें या यह समीक्षा समाप्त करें।',
  staffUnavailableNotice: 'यह बातचीत अब उपलब्ध नहीं है या आपका सत्र समाप्त हो गया है।',
  staffUnavailableHelp: 'दूसरी उपयुक्त बातचीत खोलने या फिर से साइन इन करने के लिए ऑपरेशन्स कंसोल पर लौटें।',
  enterNewCode: 'अन्य बातचीत खोलें',
  signOut: 'साइन आउट',
  signingOut: 'साइन आउट हो रहा है…',
  loadOlder: 'पुराने संदेश देखें',
  loadingOlder: 'पुराने संदेश लोड हो रहे हैं…',
  loadOlderError: 'पुराने संदेश लोड नहीं हो सके। पुनः प्रयास करें।',
  emptyMessages: 'अभी कोई संदेश उपलब्ध नहीं हैं।',
  newMessageBelow: 'नीचे नया संदेश है',
  senderYou: 'आप',
  senderAssistant: 'डिलीवरी सहायक',
  senderHuman: 'सहायता प्रतिनिधि',
  retentionExpired: 'नीति के अनुसार यह संदेश अब उपलब्ध नहीं है।',
  retentionUnavailable: 'संदेश की सामग्री उपलब्ध नहीं है।',
  composerLabel: 'आपका संदेश',
  composerPlaceholder: 'अपनी डिलीवरी के बारे में संदेश लिखें…',
  composerHelp: 'भेजने के लिए Enter · नई लाइन के लिए Shift+Enter',
  sendButton: 'भेजें',
  sendingButton: 'भेजा जा रहा है…',
  checkConversationButton: 'बातचीत जाँचें',
  clearDraftButton: 'ड्राफ़्ट हटाएँ',
  charLimitError: 'संदेश 2,000 अक्षरों के भीतर रखें।',
  byteLimitError: bytes => `यह संदेश 4 KB सीमा से बड़ा है (${bytes} / 4096 बाइट)। कृपया थोड़ा छोटा करें।`,
  invalidCharsError: 'संदेश से अमान्य नियंत्रक चिह्न हटाएँ।',
  bytesLabel: (bytes, max) => `${bytes}/${max} बाइट`,
  uncertainSending: 'संदेश की स्थिति की पुष्टि नहीं हो सकी। दोबारा भेजने की अनुमति से पहले बातचीत रीफ़्रेश की जा रही है…',
  uncertainPendingCheck: 'अभी बातचीत रीफ़्रेश नहीं हो सकी, इसलिए स्थिति अनिश्चित है। दोबारा भेजने से पहले बातचीत जाँचें।',
  reconcileMatched: 'स्थिति अनिश्चित थी। रीफ़्रेश करने पर समान संदेश नीचे दिख रहा है। पहले से भेजा जा चुका हो तो ड्राफ़्ट हटा दें।',
  reconcileNewActivity: 'स्थिति अनिश्चित थी। रीफ़्रेश करने पर नई गतिविधि दिखी। दोबारा भेजने से पहले देख लें।',
  reconcileNotObserved: 'स्थिति अनिश्चित थी। रीफ़्रेश करने पर अभी समान संदेश नहीं दिखा। नीचे जाँचकर आवश्यकता हो तो फिर भेजें।',
  humanConflictNotice: 'इस बातचीत के लिए स्वचालित उत्तर अभी उपलब्ध नहीं हैं। आपका ड्राफ़्ट सुरक्षित है—पुनः प्रयास करने से पहले नवीनतम संदेश देख लें।',
  generalConflictNotice: 'संदेश भेजते समय बातचीत अपडेट हो गई। आपका ड्राफ़्ट सुरक्षित है—पहले नवीनतम संदेश देखें।',
  sendInvalidError: 'संदेश भेजा नहीं जा सका। लंबाई और अक्षर जाँचकर पुनः प्रयास करें।',
  sendRateLimited: seconds => seconds
    ? `अगला संदेश भेजने से पहले लगभग ${seconds} सेकंड प्रतीक्षा करें।`
    : 'अगला संदेश भेजने से पहले थोड़ी प्रतीक्षा करें।',
  refreshHistoryButton: 'रीफ़्रेश',
  historyError: 'अभी संदेश रीफ़्रेश नहीं हो सके।',
  announcementPrefix: sender => `${sender}: `,
}

const ta: CustomerCopy = {
  ...en,
  htmlLang: 'ta',
  brandName: 'Dellivery',
  supportSubtitle: 'உதவி',
  backHome: 'முகப்பு',
  languageLabel: 'மொழி',
  checkingSession: 'செயலில் உள்ள உரையாடல் சரிபார்க்கப்படுகிறது…',
  bootstrapRetry: 'மீண்டும் முயற்சிக்கவும்',
  bootstrapError: 'தற்போது டெலிவரி உதவியை தொடர்பு கொள்ள முடியவில்லை. இணைப்பைச் சரிபார்த்து மீண்டும் முயற்சிக்கவும் அல்லது அணுகல் குறியீட்டை உள்ளிடவும்.',
  accessEyebrow: 'டெலிவரி உதவி',
  accessTitle: 'உங்கள் டெலிவரி உரையாடலைத் திறக்கவும்',
  accessIntro: 'உங்கள் டெலிவரி தகவல்களைப் பார்க்கவும் பதிலளிக்கவும் ஒருமுறை பயன்படுத்தக்கூடிய அணுகல் குறியீட்டை உள்ளிடவும்.',
  codeLabel: 'அணுகல் குறியீடு',
  codePlaceholder: 'ஒருமுறை அணுகல் குறியீட்டை ஒட்டவும்',
  codeHint: 'இந்த குறியீடு ஒருமுறை மட்டுமே செயல்படும் மற்றும் விரைவில் காலாவதியாகும்.',
  showCode: 'காட்டு',
  hideCode: 'மறை',
  submitCode: 'உரையாடலைத் திற',
  submittingCode: 'திறக்கிறது…',
  privacyNote: 'சமர்ப்பித்தவுடன் அணுகல் குறியீடு அழிக்கப்படும்; இச்சாதனத்தில் சேமிக்கப்படாது.',
  errInvalidGrant: 'இந்த அணுகல் குறியீடு தவறானது, காலாவதியானது அல்லது ஏற்கனவே பயன்படுத்தப்பட்டது. புதிய குறியீட்டைக் கொண்டு மீண்டும் முயற்சிக்கவும்.',
  errInvalidCodeFormat: 'அணுகல் குறியீட்டைச் சரிபார்த்து கூடுதல் இடைவெளிகளை நீக்கவும்.',
  errOrigin: 'இந்த இணைய முகவரியிலிருந்து கோரிக்கையைச் சரிபார்க்க முடியவில்லை. அதிகாரப்பூர்வ இணைப்பைத் திறக்கவும்.',
  errUnavailable: 'டெலிவரி உதவி தற்காலிகமாக கிடைக்கவில்லை. சற்று நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.',
  errNetwork: 'இணைப்பு தோல்வியடைந்தது. இணையத்தைச் சரிபார்த்து மீண்டும் முயற்சிக்கவும்.',
  errRateLimit: seconds => seconds
    ? `அதிக கோரிக்கைகள். சுமார் ${seconds} விநாடிகள் கழித்து மீண்டும் முயற்சிக்கவும்.`
    : 'அதிக கோரிக்கைகள். சற்று நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.',
  noticeExpired: 'உங்கள் அமர்வு காலாவதியானது அல்லது செயலில் இல்லை. தொடர புதிய அணுகல் குறியீட்டை உள்ளிடவும்.',
  noticeChanged: 'இந்த உலாவியில் வேறொரு டெலிவரி உரையாடல் செயலுக்கு வந்துவிட்டது. இந்தப் பக்கம் அழிக்கப்பட்டது.',
  noticeChangedLogout: 'இந்த உலாவியில் வேறொரு உரையாடல் செயலில் உள்ளதால், அதை வெளியேற்றாமல் இந்தத் தாவல் மட்டும் அழிக்கப்பட்டது.',
  noticeSignedOut: 'நீங்கள் வெளியேறிவிட்டீர்கள்; இந்த உரையாடல் உலாவியிலிருந்து அழிக்கப்பட்டது.',
  noticeSignOutUnconfirmed: 'இந்தப் பக்கம் அழிக்கப்பட்டது, ஆனால் சேவையகத்தில் வெளியேற்றத்தை உறுதிப்படுத்த முடியவில்லை. இத்தாவலை மூடவும்.',
  noticeStopOrExpired: 'இந்த உரையாடல் இனி அணுக முடியாது. அமர்வு காலாவதியாகியிருக்கலாம் அல்லது செய்திகள் நிறுத்தப்பட்டிருக்கலாம்.',
  shipmentRefLabel: 'பார்சல்',
  supportAutomated: 'தானியங்கி உதவி',
  supportWaiting: 'உதவிக்காகக் காத்திருக்கிறது',
  supportHuman: 'ஆதரவு அலுவலர்',
  supportUnavailable: 'பதில்கள் நிறுத்தப்பட்டுள்ளன',
  stateOpen: 'செயலில்',
  stateAwaiting: 'உறுதிப்படுத்தல் தேவை',
  stateProcessing: 'புதுப்பிப்பு நடைபெறுகிறது',
  stateClosed: 'மூடப்பட்டது · படிக்க மட்டும்',
  closedReadOnlyNote: 'இந்த உரையாடல் மூடப்பட்டு படிக்க மட்டுமே உள்ளது. கீழே சமீபத்திய பதிவுகள் காட்டப்பட்டுள்ளன.',
  unavailableNote: 'தானியங்கி பதில்கள் தற்போது நிறுத்தப்பட்டுள்ளன. செய்திகளைப் பார்க்கவோ செய்திகளை நிறுத்தவோ முடியும்.',
  humanOwnedNote: 'ஒரு ஆதரவு அலுவலர் இந்த உரையாடலைக் கவனிக்கிறார். பதில் வர சிறிது நேரம் ஆகலாம்.',
  humanWaitingNote: 'உங்கள் கோரிக்கை இன்னும் ஆதரவு அலுவலருக்கு ஒதுக்கப்படவில்லை.',
  reconnecting: 'மீண்டும் இணைக்கிறது…',
  paused: 'புதுப்பிப்புகள் இடைநிறுத்தப்பட்டன',
  stopButton: 'செய்திகளை நிறுத்து',
  stoppingButton: 'நிறுத்தப்படுகிறது…',
  retryStopButton: 'மீண்டும் நிறுத்து',
  stopUnconfirmed: 'செய்திகள் நிறுத்தப்பட்டதை உறுதிப்படுத்த முடியவில்லை. தயாரானதும் மீண்டும் நிறுத்து என்பதை அழுத்தவும்.',
  stopUnauthorized: 'இந்த உரையாடலை அணுக முடியவில்லை. புதிய நிறுத்தல் கோரிக்கையை உறுதிப்படுத்த முடியவில்லை.',
  stopScreenTitle: 'செய்திகள் நிறுத்தப்பட்டன',
  stopScreenBody: 'இந்த டெலிவரி உரையாடலுக்கு இனி செய்திகள் அனுப்பப்படமாட்டாது.',
  stopScreenNote: 'உங்கள் உரையாடல் வரலாறு மற்றும் வரைவுகள் இத்திரையிலிருந்து அழிக்கப்பட்டுள்ளன.',
  demoOpeningChat: 'உரையாடல் திறக்கிறது…',
  demoUnavailableNotice: 'இந்த உரையாடல் நிறுத்தப்பட்டது அல்லது உங்கள் மதிப்பாய்வு காலாவதியானது.',
  demoUnavailableHelp: 'செயல்பாட்டு மேசையிலிருந்து மற்றொரு வழக்கைத் திறக்கவும் அல்லது இந்த மதிப்பாய்வை முடிக்கவும்.',
  staffUnavailableNotice: 'இந்த உரையாடல் இனி கிடைக்கவில்லை அல்லது உங்கள் அமர்வு காலாவதியானது.',
  staffUnavailableHelp: 'மற்றொரு தகுதியான உரையாடலைத் திறக்க அல்லது மீண்டும் உள்நுழைய செயல்பாட்டு கன்சோலுக்குத் திரும்பவும்.',
  enterNewCode: 'வேறொரு உரையாடலைத் திற',
  signOut: 'வெளியேறு',
  signingOut: 'வெளியேறுகிறது…',
  loadOlder: 'பழைய செய்திகளை ஏற்று',
  loadingOlder: 'பழைய செய்திகள் ஏற்றப்படுகின்றன…',
  loadOlderError: 'பழைய செய்திகளை ஏற்ற முடியவில்லை. மீண்டும் முயற்சிக்கவும்.',
  emptyMessages: 'இன்னும் செய்திகள் இல்லை.',
  newMessageBelow: 'கீழே புதிய செய்தி உள்ளது',
  senderYou: 'நீங்கள்',
  senderAssistant: 'டெலிவரி உதவியாளர்',
  senderHuman: 'ஆதரவு அலுவலர்',
  retentionExpired: 'பாதுகாப்புக் கொள்கையின்படி இந்தச் செய்தி இனி கிடைக்காது.',
  retentionUnavailable: 'செய்தியின் உள்ளடக்கம் கிடைக்கவில்லை.',
  composerLabel: 'உங்கள் செய்தி',
  composerPlaceholder: 'செய்தி எழுதுங்கள்…',
  composerHelp: 'அனுப்ப Enter · புதிய வரிக்கு Shift+Enter',
  sendButton: 'அனுப்பு',
  sendingButton: 'அனுப்பப்படுகிறது…',
  checkConversationButton: 'உரையாடலைச் சரிபார்',
  clearDraftButton: 'வரைவை நீக்கு',
  charLimitError: 'செய்தியை 2,000 எழுத்துகளுக்குள் வைத்திருங்கள்.',
  byteLimitError: bytes => `இந்தச் செய்தி 4 KB வரம்பை மீறுகிறது (${bytes} / 4096 பைட்). சிறியதாக்கவும்.`,
  invalidCharsError: 'செல்லாத கட்டுப்பாட்டு எழுத்துகளை நீக்கவும்.',
  bytesLabel: (bytes, max) => `${bytes}/${max} பைட்`,
  uncertainSending: 'செய்தி அனுப்பப்பட்டதை உறுதிப்படுத்த முடியவில்லை. மீண்டும் அனுப்பும் முன் உரையாடல் புதுப்பிக்கப்படுகிறது…',
  uncertainPendingCheck: 'உரையாடலை இன்னும் புதுப்பிக்க முடியவில்லை. மீண்டும் அனுப்பும் முன் சரிபார்க்கவும்.',
  reconcileMatched: 'நிலை தெளிவாக இல்லை. புதுப்பித்த பிறகு அதே உரையுடன் செய்தி கீழே தெரிகிறது. ஏற்கனவே சென்றிருந்தால் வரைவை நீக்கவும்.',
  reconcileNewActivity: 'நிலை தெளிவாக இல்லை. புதுப்பித்த பிறகு புதிய செயல்பாடு தெரிகிறது. மீண்டும் அனுப்பும் முன் பார்க்கவும்.',
  reconcileNotObserved: 'நிலை தெளிவாக இல்லை. புதுப்பித்த பிறகு பொருந்தும் செய்தி தெரியவில்லை. சரிபார்த்து தேவையானால் மீண்டும் அனுப்பவும்.',
  humanConflictNotice: 'இந்த உரையாடலுக்கு தானியங்கி பதில்கள் தற்போது கிடைக்கவில்லை. உங்கள் வரைவு பாதுகாப்பாக உள்ளது—மீண்டும் முயற்சிக்கும் முன் சமீபத்திய செய்திகளைப் பார்க்கவும்.',
  generalConflictNotice: 'செய்தி அனுப்பும்போது உரையாடல் புதுப்பிக்கப்பட்டது. முதலில் சமீபத்திய செய்திகளைப் பார்க்கவும்.',
  sendInvalidError: 'செய்தியை அனுப்ப முடியவில்லை. நீளம் மற்றும் எழுத்துகளைச் சரிபார்க்கவும்.',
  sendRateLimited: seconds => seconds
    ? `அடுத்த செய்தியை அனுப்பும் முன் சுமார் ${seconds} விநாடிகள் காத்திருக்கவும்.`
    : 'அடுத்த செய்தியை அனுப்பும் முன் சற்று காத்திருக்கவும்.',
  refreshHistoryButton: 'புதுப்பி',
  historyError: 'செய்திகளை இப்போது புதுப்பிக்க முடியவில்லை.',
  announcementPrefix: sender => `${sender}: `,
}

const copies: Record<CustomerUiLanguage, CustomerCopy> = { en, hinglish, hi, ta }

export function getCustomerCopy(language: CustomerUiLanguage | null | undefined): CustomerCopy {
  return (language && copies[language]) || en
}

export function customerSenderLabel(copy: CustomerCopy, sender: CustomerMessage['sender']): string {
  if (sender === 'customer') return copy.senderYou
  if (sender === 'human') return copy.senderHuman
  return copy.senderAssistant
}

export function customerSupportLabel(copy: CustomerCopy, support: CustomerHistory['support']): string | null {
  if (support === 'automated') return copy.supportAutomated
  if (support === 'waiting') return copy.supportWaiting
  if (support === 'human') return copy.supportHuman
  if (support === 'unavailable') return copy.supportUnavailable
  return null
}

export function customerStateLabel(copy: CustomerCopy, state: CustomerHistory['state']): string {
  if (state === 'awaiting_confirmation') return copy.stateAwaiting
  if (state === 'processing') return copy.stateProcessing
  if (state === 'closed') return copy.stateClosed
  return copy.stateOpen
}

export function draftValidationMessage(copy: CustomerCopy, error: DraftValidationError, bytes: number): string {
  if (error === 'too_long_chars') return copy.charLimitError
  if (error === 'too_long_bytes') return copy.byteLimitError(bytes)
  if (error === 'invalid_chars') return copy.invalidCharsError
  return ''
}

export function reconciliationMessage(copy: CustomerCopy, outcome: ReconciliationResult): string {
  if (outcome === 'matched_text') return copy.reconcileMatched
  if (outcome === 'new_activity') return copy.reconcileNewActivity
  return copy.reconcileNotObserved
}
