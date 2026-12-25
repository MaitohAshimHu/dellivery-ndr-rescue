import type {
  EvidenceClassification,
  OpsCloseReason,
  OpsConversationSummary,
  OpsLanguage,
  OpsQueue,
  OpsReadOnlyReason,
  OpsState,
} from '../shared/ops.ts'

const istDateTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
})

const istShortTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
})

export function formatIst(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 'Unknown'
  return `${istDateTimeFormatter.format(date)} IST`
}

export function formatIstShort(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return `${istShortTimeFormatter.format(date)} IST`
}

export function formatWaitingAge(iso: string, nowMs = Date.now()) {
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return '—'
  const diffMin = Math.max(0, Math.floor((nowMs - ts) / 60_000))
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m`
  const hours = Math.floor(diffMin / 60)
  if (hours < 24) return `${hours}h ${diffMin % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

export const queueLabels: Record<OpsQueue, string> = {
  all: 'All conversations',
  needs_review: 'Needs review',
  unassigned_handoffs: 'Unassigned handoffs',
  mine: 'My conversations',
  waiting_customer: 'Waiting for customer',
  resolved: 'Resolved',
  suppressed: 'Suppressed',
}

export const reasonLabels: Record<string, string> = {
  CUSTOMER_NOT_REACHABLE: 'Not reachable',
  FUTURE_DELIVERY_REQUESTED: 'Future delivery',
  ADDRESS_ISSUE: 'Address issue',
  CUSTOMER_REFUSED: 'Customer refused',
  COD_NOT_READY: 'COD not ready',
}

export const languageLabels: Record<OpsLanguage, string> = {
  en: 'English',
  hinglish: 'Hinglish',
  hi: 'Hindi',
  ta: 'Tamil',
}

export const stateLabels: Record<OpsState, string> = {
  open: 'Open',
  collecting: 'Collecting',
  awaiting_confirmation: 'Awaiting confirmation',
  action_pending: 'Action pending',
  needs_review: 'Needs review',
  resolved: 'Resolved',
  closed: 'Closed',
}

export const closeReasonLabels: Record<OpsCloseReason, string> = {
  stop: 'Suppressed (STOP)',
  resolved: 'Resolved',
  rto: 'RTO confirmed',
  payment_pending: 'Payment pending (link sent)',
  closed: 'Closed',
}

export type StatusBadgeTone = 'neutral' | 'positive' | 'warning' | 'danger' | 'info'

export function conversationStatusBadge(
  item: Pick<OpsConversationSummary, 'state' | 'close_reason' | 'suppressed' | 'needs_review'>,
): { label: string; tone: StatusBadgeTone } {
  if (item.suppressed || item.close_reason === 'stop') {
    return { label: 'Suppressed', tone: 'danger' }
  }
  if (item.close_reason === 'payment_pending') {
    return { label: 'Payment pending', tone: 'warning' }
  }
  if (item.close_reason === 'rto') {
    return { label: 'RTO confirmed', tone: 'warning' }
  }
  if (item.state === 'resolved') {
    return { label: 'Resolved', tone: 'positive' }
  }
  if (item.state === 'closed' || item.close_reason === 'closed') {
    return { label: 'Closed', tone: 'neutral' }
  }
  if (item.needs_review) {
    return { label: 'Needs review', tone: 'warning' }
  }
  if (item.state === 'action_pending') {
    return { label: 'Action pending', tone: 'warning' }
  }
  return { label: stateLabels[item.state], tone: 'info' }
}

export const actionKindLabels: Record<string, string> = {
  reattempt: 'Re-attempt',
  address_update: 'Address update',
  prepaid: 'Prepaid link',
  rto: 'Return (RTO)',
  opt_out: 'Opt-out',
}

export const evidenceLabels: Record<EvidenceClassification, string> = {
  keyed_receipt: 'Verified (keyed receipt)',
  keyed_readback: 'Verified (keyed read-back)',
  sync_corroborated: 'Verified (sync corroborated)',
  uncertain_dispatched: 'Uncertain — reconcile before retry',
  blocked_review: 'Blocked — review required',
  blocked_auth: 'Blocked — authorization required',
  undispatched: 'Pending (not yet dispatched)',
  rejected: 'Rejected by provider',
  cancelled: 'Cancelled before dispatch',
  none: 'No evidence recorded',
}

export function ownerLabel(item: Pick<OpsConversationSummary, 'owner_kind' | 'owned_by_me'>) {
  if (item.owner_kind === 'bot') return 'Bot'
  if (item.owner_kind === 'unassigned_human') return 'Unassigned'
  return item.owned_by_me ? 'You' : 'Another operator'
}

export function readOnlyMessage(reason: OpsReadOnlyReason) {
  switch (reason) {
    case 'suppressed': return 'Suppressed after customer STOP. No outbound messages are permitted.'
    case 'revoked': return 'Conversation access has been revoked. This view is read-only.'
    case 'closed': return 'Conversation is closed. This view is read-only.'
    case 'bot_owned_take_over_required': return 'Automated assistant owns this conversation. Take over to reply.'
    case 'unassigned_handoff_take_over_required': return 'Waiting for an operator. Take over this handoff to reply.'
    case 'assigned_to_other_operator': return 'Assigned to another operator. You can inspect this case in read-only mode.'
    default: return null
  }
}

export function policyRejectionMessage(reason?: string) {
  switch (reason) {
    case 'commercial_promise': return 'Blocked: operator replies must not promise refunds, discounts, cashback or free delivery. Use the seller-redirect quick reply.'
    case 'unverified_outcome': return 'Blocked: operator replies must not claim unverified booking, address, payment or return completion.'
    case 'external_link': return 'Blocked: external URLs and payment links cannot be sent by operator text.'
    default: return 'Message rejected by input validation. Check length and formatting.'
  }
}
