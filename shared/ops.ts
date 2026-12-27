import { z } from 'zod'

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const versionPattern = /^[1-9]\d{0,18}$/
export const seqPattern = /^[1-9]\d{0,18}$/
export const cursorTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
const maxPgBigint = 9223372036854775807n
const positiveBigintString = z.string().refine(value => seqPattern.test(value) && BigInt(value) <= maxPgBigint)

export const opsQueues = [
  'all',
  'needs_review',
  'unassigned_handoffs',
  'mine',
  'waiting_customer',
  'resolved',
  'suppressed',
] as const
export type OpsQueue = typeof opsQueues[number]

export const opsReasons = [
  'CUSTOMER_NOT_REACHABLE',
  'FUTURE_DELIVERY_REQUESTED',
  'ADDRESS_ISSUE',
  'CUSTOMER_REFUSED',
  'COD_NOT_READY',
] as const
export type OpsReason = typeof opsReasons[number]

export const opsStates = [
  'open',
  'collecting',
  'awaiting_confirmation',
  'action_pending',
  'needs_review',
  'resolved',
  'closed',
] as const
export type OpsState = typeof opsStates[number]

export const opsCloseReasons = ['stop', 'resolved', 'rto', 'payment_pending', 'closed'] as const
export type OpsCloseReason = typeof opsCloseReasons[number]

export const opsLanguages = ['en', 'hinglish', 'hi', 'ta'] as const
export type OpsLanguage = typeof opsLanguages[number]
export const opsLanguageFilters = [...opsLanguages, 'missing'] as const
export type OpsLanguageFilter = typeof opsLanguageFilters[number]

export const opsOwnerFilters = ['bot', 'human', 'human_unassigned', 'human_assigned', 'mine'] as const
export type OpsOwnerFilter = typeof opsOwnerFilters[number]

export const opsActors = ['customer', 'assistant', 'human', 'system'] as const
export type OpsActor = typeof opsActors[number]

export const actorLabels: Record<OpsActor, string> = {
  customer: 'Customer',
  assistant: 'Automated assistant',
  human: 'Human operator',
  system: 'System event',
}

export const defaultOpsPageSize = 25
export const maxOpsPageSize = 50
export const defaultMessagesLimit = 50
export const maxMessagesLimit = 100
export const defaultTimelineLimit = 50
export const maxTimelineLimit = 100

const awbFilter = z.string().min(1).max(128).refine(
  value => value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value),
)
const brandFilter = z.string().min(1).max(128).refine(
  value => value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value),
)

export const opsListQuerySchema = z.strictObject({
  queue: z.enum(opsQueues).optional(),
  awb: awbFilter.optional(),
  brand: brandFilter.optional(),
  reason: z.enum(opsReasons).optional(),
  state: z.enum(opsStates).optional(),
  language: z.enum(opsLanguageFilters).optional(),
  owner: z.enum(opsOwnerFilters).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).refine(n => n >= 1 && n <= maxOpsPageSize).optional(),
  cursor: z.string().min(10).max(200).optional(),
})

export const opsMessagesQuerySchema = z.strictObject({
  after_seq: positiveBigintString.optional(),
  before_seq: positiveBigintString.optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).refine(n => n >= 1 && n <= maxMessagesLimit).optional(),
}).refine(value => !(value.after_seq && value.before_seq))

export const opsTimelineQuerySchema = z.strictObject({
  after_event_id: positiveBigintString.optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).refine(n => n >= 1 && n <= maxTimelineLimit).optional(),
})

export const opsVersionSchema = positiveBigintString
export const opsTakeoverBodySchema = z.strictObject({
  expected_version: opsVersionSchema,
})

export const opsUnassignBodySchema = opsTakeoverBodySchema.extend({
  target: z.enum(['unassigned_human', 'bot']),
})
export type ReleaseTarget = z.infer<typeof opsUnassignBodySchema>['target']
export const opsSyncBodySchema = z.strictObject({})

export const opsTemplateIds = [
  'checking_status',
  'reattempt_followup',
  'address_under_review',
  'prepaid_seller_guidance',
  'rto_clarification',
  'commercial_seller_redirect',
  'phone_seller_redirect',
] as const
export type OpsTemplateId = typeof opsTemplateIds[number]

export const opsReplyBodySchema = z.discriminatedUnion('mode', [
  z.strictObject({
    expected_version: opsVersionSchema,
    mode: z.literal('template'),
    template_id: z.enum(opsTemplateIds),
    language: z.enum(opsLanguages),
  }),
  z.strictObject({
    expected_version: opsVersionSchema,
    mode: z.literal('text'),
    text: z.string().min(1).max(2000).refine(
      value => value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/.test(value),
    ),
  }),
])

export type EvidenceClassification =
  | 'keyed_receipt'
  | 'keyed_readback'
  | 'sync_corroborated'
  | 'uncertain_dispatched'
  | 'blocked_review'
  | 'blocked_auth'
  | 'undispatched'
  | 'rejected'
  | 'cancelled'
  | 'none'

export type OpsActionSummary = {
  action_id: string
  kind: 'reattempt' | 'address_update' | 'prepaid' | 'rto' | 'opt_out'
  state: 'pending' | 'processing' | 'succeeded' | 'failed' | 'uncertain' | 'blocked'
  outcome_code: string | null
  block_reason: 'authorization_required' | 'lease_limit' | 'review' | null
  evidence_source: 'keyed_receipt' | 'keyed_readback' | 'sync_corroborated' | null
  evidence_classification: EvidenceClassification
  attempt_count: number
  dispatch_started: boolean
  is_opt_out: boolean
  created_at: string
  updated_at: string
  completed_at: string | null
}

export type OpsProposalSummary =
  | {
    version: number
    kind: 'reattempt'
    status: string
    date: string | null
    slot: 'morning' | 'afternoon' | 'evening' | null
    expires_at: string | null
    summary_unavailable?: false
  }
  | {
    version: number
    kind: 'address_update'
    status: string
    has_line: boolean
    has_landmark: boolean
    has_city: boolean
    pin: string | null
    rejected_pin: string | null
    expires_at: string | null
    summary_unavailable?: false
  }
  | {
    version: number
    kind: 'prepaid' | 'rto'
    status: string
    expires_at: string | null
    summary_unavailable?: false
  }
  | {
    version: number
    kind: string
    status: string
    expires_at: string | null
    summary_unavailable: true
  }

export type OpsJobSummary = {
  kind: 'reminder' | 'silence_handoff'
  state: 'pending' | 'leased' | 'completed' | 'cancelled' | 'review'
  due_at: string
  attempt_count: number
  cancel_reason: string | null
}

export type OpsListActionStatus = {
  kind: OpsActionSummary['kind']
  state: OpsActionSummary['state']
  block_reason: OpsActionSummary['block_reason']
  outcome_code: string | null
  evidence_source: OpsActionSummary['evidence_source']
  dispatch_started: boolean
}

export type OpsConversationSummary = {
  conversation_id: string
  awb: string
  brand: string | null
  reason_code: string
  language: OpsLanguage | null
  state: OpsState
  close_reason: OpsCloseReason | null
  owner: 'bot' | 'human'
  owner_kind: 'bot' | 'unassigned_human' | 'assigned_human'
  owned_by_me: boolean
  attempted_at: string
  last_activity_at: string
  last_inbound_at: string | null
  action_status: OpsListActionStatus | null
  has_uncertain_or_blocked_action: boolean
  pending_opt_out_state: OpsActionSummary['state'] | null
  suppressed: boolean
  needs_review: boolean
  version: string
}

const count = z.int().nonnegative()
const rate = z.strictObject({
  numerator: count,
  denominator: count,
  percentage: z.number().min(0).max(100).nullable(),
})

function validRate(value: z.infer<typeof rate>) {
  return value.numerator <= value.denominator && (value.denominator === 0) === (value.percentage === null)
}

export const opsMetricsResponseSchema = z.strictObject({
  cohort: z.literal('demo_all_time'),
  as_of: z.iso.datetime(),
  total_cases: count,
  contacted_cases: count,
  resolved_cases: count,
  provisionally_rescued_cases: count,
  confirmed_rto_cases: count,
  pending_cases: count,
  prepaid_links_sent: count.optional(),
  needs_review_cases: count.optional(),
  unassigned_handoff_cases: count.optional(),
  suppressed_cases: count.optional(),
  estimated_cost_per_rescue_inr: z.number().nonnegative().nullable().optional(),
  by_language: z.strictObject({ en: count, hinglish: count, hi: count, ta: count, missing: count }).optional(),
  by_reason: z.record(z.string().regex(/^[A-Z_]{1,64}$/), z.strictObject({
    total: count, contacted: count, resolved: count, rescued: count,
  }).refine(r => r.contacted <= r.total && r.resolved <= r.total && r.rescued <= r.resolved)).optional(),
  provisional_rescue_rate: rate.refine(validRate),
  median_resolution: z.strictObject({
    seconds: z.number().nonnegative().nullable(),
    sample_size: count,
  }).refine(value => (value.sample_size === 0) === (value.seconds === null)),
  outreach_30m: rate.extend({
    eligible_cases: count,
    within_window_unopened_cases: count,
  }).refine(value => validRate(value) && value.denominator + value.within_window_unopened_cases === value.eligible_cases),
}).refine(value => value.provisional_rescue_rate.denominator === value.contacted_cases &&
  value.provisional_rescue_rate.numerator <= value.provisionally_rescued_cases &&
  value.median_resolution.sample_size <= value.resolved_cases)

export type OpsMetricsResponse = z.infer<typeof opsMetricsResponseSchema>

export type OpsQueueCounts = Record<OpsQueue, number>

export type OpsListResponse = {
  conversations: OpsConversationSummary[]
  next_cursor: string | null
  has_more: boolean
  queue_counts: OpsQueueCounts
  brands: string[]
}

export type OpsReadOnlyReason =
  | 'revoked'
  | 'closed'
  | 'suppressed'
  | 'bot_owned_take_over_required'
  | 'unassigned_handoff_take_over_required'
  | 'assigned_to_other_operator'
  | null

export type OpsConversationDetail = OpsConversationSummary & {
  preferred_language: OpsLanguage | null
  current_language: OpsLanguage | null
  ndr_status: string | null
  revoked: boolean
  closed_at: string | null
  proposal: OpsProposalSummary | null
  actions: OpsActionSummary[]
  jobs: OpsJobSummary[]
  permissions: {
    can_take_over: boolean
    can_unassign: boolean
    can_return_to_bot: boolean
    can_reply: boolean
    can_open_sandbox_chat?: boolean
    read_only_reason: OpsReadOnlyReason
  }
}

export type OpsMessageItem = {
  sequence: string
  actor: OpsActor
  actor_label: string
  created_at: string
  proposal_version: number | null
  language: OpsLanguage | null
  text: string | null
  purged: boolean
  unavailable?: boolean
}

export type OpsMessagesResponse = {
  messages: OpsMessageItem[]
  has_older: boolean
  has_more: boolean
  oldest_seq: string | null
  newest_seq: string | null
}

export type OpsTimelineItem = {
  event_id: string
  event_type: string
  summary: string
  actor: OpsActor
  actor_label: string
  conversation_id: string | null
  proposal_version: number | null
  action_id: string | null
  created_at: string
}

export type OpsTimelineResponse = {
  events: OpsTimelineItem[]
  has_more: boolean
  newest_event_id: string | null
}

export type OpsSessionInfo = {
  operator_id: string
  tenant_id: string
}

export const reviewCaseHeader = 'X-Review-Case'

export function reviewCaseId(pathname: string) {
  const id = /^\/demo\/chat\/([^/]+)$/.exec(pathname)?.[1]
  return id && uuidPattern.test(id) ? id.toLowerCase() : undefined
}

export function operatorChatId(pathname: string) {
  const id = /^\/ops\/sandbox-chat\/([^/]+)$/.exec(pathname)?.[1]
  return id && uuidPattern.test(id) ? id.toLowerCase() : undefined
}

export function isSpaRoute(pathname: string) {
  if (operatorChatId(pathname)) return true
  if (reviewCaseId(pathname) || pathname === '/demo/chat' || pathname === '/demo/ops') return true
  if (pathname === '/' || pathname === '/chat' || pathname === '/ops' || pathname === '/ops/login' || pathname === '/preview') return true
  const match = /^\/ops\/conversations\/([^/]+)$/.exec(pathname)
  return !!match && uuidPattern.test(match[1]!)
}
