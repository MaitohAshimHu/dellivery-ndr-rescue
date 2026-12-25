import {
  addressBooleanFields,
  collectRows,
  correlationFields,
  eventDiscriminatorFields,
  fieldType,
  findTimelineSource,
  hashEntry,
  optOutBooleanFields,
  own,
  paymentBooleanFields,
  record,
  returnBooleanFields,
  timelineLimit,
} from './phase3-evidence.ts'

const maxRtoInputLength = 96
const maxRtoTokenCount = 8
const maxNewRtoEvents = 10
const rtoStatusFields = ['status', 'shipment_status', 'delivery_status', 'state', 'outcome', 'rto_status', 'return_status'] as const
const outcomeNegativeFields = ['ok', 'success', 'accepted'] as const
const errorFields = ['error', 'errors'] as const

const connectorWords = [
  'to', 'for', 'of', 'in', 'at', 'on', 'by', 'from', 'into', 'under', 'with', 'via',
  'and', 'or', 'then', 'as', 'is', 'been', 'was', 'being', 'due', 'the',
] as const
const negationWords = ['not', 'no', 'non', 'without', 'never', 'cannot', 'unless', 'until', 'yet', 'before', 'after'] as const
const returnDomainWords = ['rto', 'return', 'returned', 'returns', 'returnable', 'rts', 'reverse'] as const
const originActorWords = ['origin', 'sender', 'seller', 'merchant', 'shipper'] as const
const customerActorWords = ['customer', 'buyer', 'consignee', 'recipient', 'forward'] as const
const hubWords = ['hub', 'warehouse', 'facility', 'station', 'center', 'centre'] as const
const custodyWords = ['courier', 'carrier', 'partner', 'agent', 'ops', 'operations'] as const
const crossDomainWords = [
  'payment', 'prepaid', 'cod', 'refund', 'refunded', 'refunding', 'opt_out', 'opted_out',
  'suppression', 'suppressed', 'reattempt', 'reschedule', 'rescheduled', 'appointment',
] as const
const notificationWords = ['notification', 'notifications', 'webhook', 'message', 'sms', 'whatsapp'] as const
const requestWords = ['request', 'requested', 'requesting', 'raise', 'raised', 'submit', 'submitted', 'intent', 'asked'] as const
const approvalWords = ['approve', 'approved', 'approval', 'authorize', 'authorized', 'authorization', 'sanction', 'sanctioned', 'granted'] as const
const initiationWords = [
  'initiate', 'initiated', 'initiating', 'initiation', 'start', 'started', 'starting',
  'trigger', 'triggered', 'create', 'created', 'creation', 'mark', 'marked', 'flag', 'flagged',
  'schedule', 'scheduled', 'book', 'booked', 'move', 'moved', 'push', 'pushed',
  'route', 'routed', 'apply', 'applied', 'activate', 'activated', 'active', 'open', 'opened',
  'assign', 'assigned', 'convert', 'converted', 'switch', 'switched', 'escalate', 'escalated',
  'register', 'registered', 'lock', 'locked', 'generate', 'generated', 'execute', 'executed',
  'enable', 'enabled', 'declare', 'declared', 'proceed', 'proceeding',
] as const
const pendingWords = [
  'pending', 'queue', 'queued', 'process', 'processing', 'progress', 'review', 'hold',
  'pause', 'paused', 'await', 'awaiting', 'wait', 'waiting', 'delay', 'delayed',
  'defer', 'deferred', 'draft', 'ready', 'eligible', 'eligibility', 'stage', 'staged',
] as const
const transitWords = [
  'transit', 'dispatch', 'dispatched', 'manifest', 'manifested', 'pickup', 'picked', 'up',
  'ofd', 'out', 'shipped', 'shipping', 'moving', 'enroute', 'departed', 'handover', 'handed',
  'over', 'attempt', 'attempted', 'back', 'sent', 'send', 'reach', 'reached', 'arrived',
] as const
const completionWords = [
  'complete', 'completed', 'completion', 'delivered', 'receive', 'received', 'receipt',
  'finish', 'finished', 'final', 'finalized', 'settled', 'settlement',
] as const
const rejectionWords = [
  'reject', 'rejected', 'rejection', 'deny', 'denied', 'denial', 'decline', 'declined',
  'disapprove', 'disapproved', 'disallowed', 'allowed', 'ineligible', 'invalid', 'unsupported',
  'block', 'blocked', 'disable', 'disabled', 'forbidden', 'unapproved', 'uninitiated',
] as const
const failureWords = [
  'fail', 'failed', 'failure', 'error', 'errored', 'exception', 'undelivered', 'unsuccessful',
  'unable', 'timeout', 'expire', 'expired', 'unreachable', 'lost', 'damaged', 'missing',
  'unclaimed', 'misrouted', 'stuck', 'incomplete',
] as const
const cancellationWords = [
  'cancel', 'cancelled', 'cancellation', 'abort', 'aborted', 'void', 'voided',
  'withdraw', 'withdrawn', 'stop', 'stopped', 'revert', 'reverted', 'recall', 'recalled',
  'revoke', 'revoked', 'dismiss', 'dismissed', 'rescued', 'saved', 'prevented', 'avoided',
] as const
const refusalWords = ['refuse', 'refused', 'refusal'] as const
const ambiguousLifecycleWords = [
  'shipment', 'order', 'parcel', 'package', 'consignment', 'delivery', 'ndr',
  'status', 'state', 'event', 'action', 'reason', 'mode', 'update', 'updated',
  'log', 'logged', 'note', 'remark', 'system', 'auto', 'manual', 'api',
  'confirm', 'confirmed', 'confirmation', 'unconfirmed', 'accept', 'accepted', 'acceptance',
  'processed', 'close', 'closed', 'done', 'resolved', 'ok', 'success', 'succeeded',
  'ack', 'acknowledged', 'recorded', 'ended', 'end', 'skip', 'skipped',
  'duplicate', 'unchanged', 'still', 'already', 'reversed', 'required',
] as const

const rtoDictionary = [
  ...connectorWords,
  ...negationWords,
  ...returnDomainWords,
  ...originActorWords,
  ...customerActorWords,
  ...hubWords,
  ...custodyWords,
  ...crossDomainWords,
  ...notificationWords,
  ...requestWords,
  ...approvalWords,
  ...initiationWords,
  ...pendingWords,
  ...transitWords,
  ...completionWords,
  ...rejectionWords,
  ...failureWords,
  ...cancellationWords,
  ...refusalWords,
  ...ambiguousLifecycleWords,
] as const

export type RtoDictionaryWord = (typeof rtoDictionary)[number]
export type RtoRedactedToken = RtoDictionaryWord | '[redacted]'

const dictionarySet = new Set<string>(rtoDictionary)
const connectorSet = new Set<string>(connectorWords)
const negationSet = new Set<string>(negationWords)
const strictNegationSet = new Set<string>(['not', 'no', 'non', 'without', 'never', 'cannot', 'unless', 'until'])
const beforeLifecycleSet = new Set<string>([
  'rto', 'return', 'returned', 'completion', 'approval', 'authorization', 'initiation', 'delivery',
  'request', 'requested', 'initiated', 'completed', 'approved', 'authorized', 'cancelled',
  'rejected', 'delivered', 'received', 'reached', 'arrived', 'failed', 'denied', 'declined',
  'pending', 'scheduled', 'booked', 'started', 'triggered', 'created', 'dispatched',
  'manifested', 'refused', 'rejection', 'cancellation',
])
const policyRejectionTerms = new Set<string>(['approved', 'allowed', 'eligible', 'authorized'])
const returnDomainSet = new Set<string>(returnDomainWords)
const originActorSet = new Set<string>(originActorWords)
const customerActorSet = new Set<string>(customerActorWords)
const hubSet = new Set<string>(hubWords)
const custodySet = new Set<string>(custodyWords)
const crossDomainSet = new Set<string>(crossDomainWords)
const notificationSet = new Set<string>(notificationWords)
const refusalSet = new Set<string>(refusalWords)
const knownEventKeys = new Set<string>([
  ...eventDiscriminatorFields,
  ...correlationFields,
  ...optOutBooleanFields,
  ...returnBooleanFields,
  ...paymentBooleanFields,
  ...addressBooleanFields,
])

const singleWordAliases = new Map<string, readonly RtoDictionaryWord[]>([
  ['canceled', ['cancelled']],
  ['authorisation', ['authorization']],
  ['finalised', ['finalized']],
  ['centre', ['center']],
  ['intransit', ['in', 'transit']],
  ['onhold', ['on', 'hold']],
  ['optout', ['opt_out']],
  ['optedout', ['opted_out']],
])

const bigramAliases = new Map<string, RtoDictionaryWord>([
  ['en|route', 'enroute'],
  ['re|attempt', 'reattempt'],
  ['opt|out', 'opt_out'],
  ['opted|out', 'opted_out'],
  ['pre|paid', 'prepaid'],
])

export type RtoSemanticClass =
  | 'return_request'
  | 'return_approval'
  | 'return_initiation'
  | 'return_pending'
  | 'return_in_transit'
  | 'return_completion'
  | 'return_rejection'
  | 'return_failure'
  | 'return_cancellation'
  | 'customer_refusal_only'
  | 'conflicting'
  | 'unknown'

type RtoValueState =
  | 'classified'
  | 'empty'
  | 'invalid_type'
  | 'too_long'
  | 'too_many_tokens'
  | 'rejected_pattern'

export interface RtoTokenClassification {
  input_type: ReturnType<typeof fieldType>
  value_state: RtoValueState
  tokens: RtoRedactedToken[]
  recognized_token_count: number
  unknown_token_count: number | null
  has_unknown_tokens: boolean
  truncated: boolean
  has_return_domain: boolean
  negated: boolean
  semantic_class: RtoSemanticClass
}

function hasAny(tokens: readonly RtoDictionaryWord[], words: readonly string[]): boolean {
  return tokens.some(token => words.includes(token))
}

function hasPair(tokens: readonly RtoDictionaryWord[], left: string, right: string): boolean {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === left && tokens[i + 1] === right) return true
  }
  return false
}

function hasTargetPhrase(
  tokens: readonly RtoDictionaryWord[],
  targets: Set<string>,
  prepositions: readonly string[] = ['to', 'for', 'by', 'at', 'with'],
): boolean {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (prepositions.includes(tokens[i]!)) {
      if (targets.has(tokens[i + 1]!)) return true
      if (i < tokens.length - 2 && tokens[i + 1] === 'the' && targets.has(tokens[i + 2]!)) return true
    }
  }
  return false
}

function hasCustomerRefusalSignal(tokens: readonly RtoDictionaryWord[]): boolean {
  const hasRefusal = tokens.some(token => refusalSet.has(token))
  const hasCustomer = tokens.some(token => customerActorSet.has(token))
  const hasReturnOrOrigin = tokens.some(token => returnDomainSet.has(token) || originActorSet.has(token))
  if (hasCustomer && (hasRefusal || hasAny(tokens, ['reject', 'rejected', 'rejection']))) return true
  if (hasRefusal && !hasReturnOrOrigin) return true
  if (hasRefusal && hasCustomer) return true
  return false
}

function firstIndexOf(tokens: readonly RtoDictionaryWord[], words: readonly string[]): number {
  return tokens.findIndex(token => words.includes(token))
}

function isBeforeNegationAt(tokens: readonly RtoDictionaryWord[], index: number): boolean {
  if (tokens[index] !== 'before') return false
  const next = tokens[index + 1]
  if (!next) return false
  if (beforeLifecycleSet.has(next)) return true
  const afterNext = tokens[index + 2]
  return next === 'not' && afterNext !== undefined && beforeLifecycleSet.has(afterNext)
}

function hasNegationToken(tokens: readonly RtoDictionaryWord[]): boolean {
  return tokens.some((token, i) =>
    strictNegationSet.has(token) ||
    (token === 'yet' && i > 0 && tokens[i - 1] === 'not') ||
    isBeforeNegationAt(tokens, i))
}

function findPolicyRejectionIndices(tokens: readonly RtoDictionaryWord[]): Set<number> {
  const indices = new Set<number>()
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === 'not' && policyRejectionTerms.has(tokens[i + 1]!)) {
      indices.add(i)
      indices.add(i + 1)
    }
  }
  return indices
}

// Strict ordered semantics over finite approved dictionary words only.
// Callers must pass only fully recognized token sequences (zero unknown tokens).
function classifyOrderedRtoTokens(tokens: readonly RtoDictionaryWord[]): {
  semantic_class: RtoSemanticClass
  has_return_domain: boolean
  negated: boolean
} {
  const hasReturnDomain = tokens.some(token => returnDomainSet.has(token))
  const hasOriginActor = tokens.some(token => originActorSet.has(token))
  const hasCustomerActor = tokens.some(token => customerActorSet.has(token))
  const hasHub = tokens.some(token => hubSet.has(token))
  const hasCustody = tokens.some(token => custodySet.has(token))
  const hasHubOrCustody = hasHub || hasCustody
  const hasCrossDomain = tokens.some(token => crossDomainSet.has(token))
  const hasNotification = tokens.some(token => notificationSet.has(token))
  const negated = hasNegationToken(tokens)

  // Block forward/customer destination false positives (e.g. returned_to_customer).
  // Do not include 'by' here so rto_requested_by_customer keeps its return lifecycle meaning.
  const hasCustomerTarget = hasTargetPhrase(tokens, customerActorSet, ['to', 'for', 'at']) ||
    (hasCustomerActor && !hasOriginActor && hasAny(tokens, ['delivered', 'received', 'returned', 'shipped']))
  if (hasCustomerTarget && !hasAny(tokens, ['refuse', 'refused', 'refusal', 'reject', 'rejected', 'rejection'])) {
    return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
  }

  // Notifications/webhooks/cross-domain statuses never prove shipment RTO state.
  if (hasNotification || hasCrossDomain) {
    return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
  }

  // Customer refusal alone never proves provider RTO initiation or rejection.
  const customerRefusal = hasCustomerRefusalSignal(tokens)
  const inReturnContext = hasReturnDomain || hasOriginActor
  const policyPairIndices = findPolicyRejectionIndices(tokens)
  const nonPolicyTokens = policyPairIndices.size > 0
    ? tokens.filter((_, i) => !policyPairIndices.has(i))
    : tokens

  const hasCancel = hasAny(nonPolicyTokens, [
    'cancel', 'cancelled', 'cancellation', 'abort', 'aborted', 'void', 'voided',
    'withdraw', 'withdrawn', 'stop', 'stopped', 'revert', 'reverted', 'recall', 'recalled',
    'revoke', 'revoked', 'dismiss', 'dismissed', 'rescued', 'saved', 'prevented', 'avoided',
  ])
  const hasReject = hasAny(nonPolicyTokens, [
    'reject', 'rejected', 'rejection', 'deny', 'denied', 'denial', 'decline', 'declined',
    'disapprove', 'disapproved', 'disallowed', 'ineligible', 'invalid', 'unsupported',
    'block', 'blocked', 'disable', 'disabled', 'forbidden', 'unapproved', 'uninitiated',
  ]) || (hasAny(nonPolicyTokens, refusalWords) && hasOriginActor && !hasCustomerActor)
  const hasFail = hasAny(nonPolicyTokens, [
    'fail', 'failed', 'failure', 'error', 'errored', 'exception', 'undelivered', 'unsuccessful',
    'unable', 'timeout', 'expire', 'expired', 'unreachable', 'lost', 'damaged', 'missing',
    'unclaimed', 'misrouted', 'stuck', 'incomplete',
  ])
  const hasRequest = hasAny(nonPolicyTokens, requestWords)
  const hasApprovalNoun = nonPolicyTokens.includes('approval') || nonPolicyTokens.includes('authorization')
  const hasApprovalPast = hasAny(nonPolicyTokens, ['approve', 'approved', 'authorize', 'authorized', 'sanction', 'sanctioned', 'granted'])
  const hasInitNoun = nonPolicyTokens.includes('initiation') || nonPolicyTokens.includes('creation')
  const hasInitVerb = hasAny(nonPolicyTokens, [
    'initiate', 'initiated', 'initiating', 'start', 'started', 'starting',
    'trigger', 'triggered', 'create', 'created', 'mark', 'marked', 'flag', 'flagged',
    'schedule', 'scheduled', 'book', 'booked', 'move', 'moved', 'push', 'pushed',
    'route', 'routed', 'apply', 'applied', 'activate', 'activated', 'active', 'open', 'opened',
    'assign', 'assigned', 'convert', 'converted', 'switch', 'switched', 'escalate', 'escalated',
    'register', 'registered', 'lock', 'locked', 'generate', 'generated', 'execute', 'executed',
    'enable', 'enabled', 'declare', 'declared', 'proceed', 'proceeding',
  ])
  const hasPending = hasAny(nonPolicyTokens, [
    'pending', 'queue', 'queued', 'process', 'processing', 'progress', 'review', 'hold',
    'pause', 'paused', 'await', 'awaiting', 'wait', 'waiting', 'delay', 'delayed',
    'defer', 'deferred', 'draft', 'stage', 'staged',
  ])
  const hasPickup = hasAny(nonPolicyTokens, ['pickup', 'picked'])
  const hasTransit = hasAny(nonPolicyTokens, [
    'transit', 'dispatch', 'dispatched', 'manifest', 'manifested', 'ofd',
    'shipped', 'shipping', 'moving', 'enroute', 'departed', 'handover', 'handed',
    'attempt', 'attempted',
  ]) || hasPair(nonPolicyTokens, 'out', 'for') || hasPair(nonPolicyTokens, 'back', 'to') ||
    (hasPair(nonPolicyTokens, 'sent', 'to') && hasOriginActor)
  const hasCompletionVerb = hasAny(nonPolicyTokens, [
    'complete', 'completed', 'completion', 'delivered', 'receive', 'received',
    'finish', 'finished', 'final', 'finalized', 'settled', 'settlement',
  ])
  const hasReturnedToOrigin = nonPolicyTokens.includes('returned') && hasTargetPhrase(nonPolicyTokens, originActorSet)
  const hasReachedOrigin = hasAny(nonPolicyTokens, ['reach', 'reached', 'arrived', 'delivered', 'received']) &&
    (hasOriginActor || hasTargetPhrase(nonPolicyTokens, originActorSet)) && !hasHubOrCustody
  const hasAmbiguousRequestOutcome = hasRequest && hasAny(nonPolicyTokens, ['complete', 'completed', 'completion', 'close', 'closed', 'resolved', 'done', 'confirmed'])

  // Process negation before customer refusal and lifecycle classification.
  if (negated) {
    if (inReturnContext && !customerRefusal && policyPairIndices.size > 0) {
      const hasOtherNegation = tokens.some((token, i) =>
        !policyPairIndices.has(i) &&
        (strictNegationSet.has(token) || (token === 'yet' && i > 0 && tokens[i - 1] === 'not') || isBeforeNegationAt(tokens, i)))
      if (hasOtherNegation) {
        return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
      }
      const hasContradictoryEvidence = hasCancel || hasFail || hasApprovalPast || hasApprovalNoun ||
        hasInitVerb || hasInitNoun || hasPending || hasPickup || hasTransit ||
        hasCompletionVerb || hasReturnedToOrigin || hasReachedOrigin
      if (hasContradictoryEvidence) {
        return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
      }
      return { semantic_class: 'return_rejection', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
  }

  // Pure customer refusal / customer rejection without explicit return lifecycle action.
  const hasExplicitActionBeyondRefusal = hasCancel || hasFail || hasRequest || hasApprovalNoun || hasApprovalPast ||
    hasInitNoun || hasPending || hasPickup || hasTransit || hasCompletionVerb ||
    hasAny(nonPolicyTokens, [
      'initiate', 'initiated', 'initiating', 'start', 'started', 'starting',
      'trigger', 'triggered', 'create', 'created', 'mark', 'marked', 'flag', 'flagged',
      'schedule', 'scheduled', 'book', 'booked', 'move', 'moved', 'push', 'pushed',
      'route', 'routed', 'activate', 'activated', 'register', 'registered', 'execute', 'executed',
    ])
  if (customerRefusal && !hasExplicitActionBeyondRefusal) {
    return { semantic_class: 'customer_refusal_only', has_return_domain: hasReturnDomain, negated }
  }
  if (hasAny(tokens, refusalWords) && hasReturnDomain && !hasOriginActor && !hasCustomerActor && !hasExplicitActionBeyondRefusal) {
    return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
  }

  // Require return/RTO/RTS domain or explicit origin/sender/seller/merchant/shipper context.
  if (!inReturnContext) {
    return { semantic_class: 'unknown', has_return_domain: false, negated }
  }

  const stageRequest = hasRequest
  const stageApproval = hasApprovalPast || hasPair(nonPolicyTokens, 'request', 'accepted')
  const stageApprovalNoun = hasApprovalNoun
  const stagePending = hasPending
  const stageInit = hasInitVerb || hasInitNoun
  const stageTransit = hasTransit ||
    (hasHubOrCustody && (hasCompletionVerb || hasAny(nonPolicyTokens, ['returned', 'reach', 'reached', 'arrived'])))
  const hasRequestHandledOnly = hasRequest && !stageApproval && !stageApprovalNoun && !stagePending &&
    !hasTransit && !hasHubOrCustody && !hasReturnedToOrigin && !hasReachedOrigin && !stageInit
  const stageCompletion = hasReturnedToOrigin || hasReachedOrigin ||
    (hasReturnDomain && !hasHubOrCustody && !hasPickup && hasCompletionVerb &&
      !(hasRequestHandledOnly && (hasAny(nonPolicyTokens, ['received', 'receipt']) || hasAmbiguousRequestOutcome)))

  // Terminal/negative stages check every other lifecycle signal so no stage is silently dropped.
  if (hasCancel) {
    const cancelIdx = firstIndexOf(nonPolicyTokens, [
      'cancel', 'cancelled', 'cancellation', 'abort', 'aborted', 'void', 'voided',
      'withdraw', 'withdrawn', 'stop', 'stopped', 'revert', 'reverted', 'recall', 'recalled',
      'revoke', 'revoked', 'dismiss', 'dismissed', 'rescued', 'saved', 'prevented', 'avoided',
    ])
    const initIdx = firstIndexOf(nonPolicyTokens, ['initiated', 'started', 'triggered', 'booked', 'scheduled'])
    if (hasReject || hasFail || stageCompletion || stageTransit || stagePending || stageApproval ||
      (initIdx >= 0 && initIdx > cancelIdx && !hasInitNoun)) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_cancellation', has_return_domain: hasReturnDomain, negated }
  }

  if (hasReject) {
    if (hasFail || stageApproval || stagePending || stageTransit || hasPickup ||
      hasCompletionVerb || hasReturnedToOrigin || hasReachedOrigin || hasInitVerb) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_rejection', has_return_domain: hasReturnDomain, negated }
  }

  if (hasFail) {
    if (stageApproval || stagePending || stageTransit || hasCompletionVerb ||
      hasReturnedToOrigin || hasReachedOrigin || hasInitVerb) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_failure', has_return_domain: hasReturnDomain, negated }
  }

  // Pickup-only return progression never proves physical arrival at origin.
  if (hasPickup && hasReturnDomain && !hasOriginActor) {
    if (stageCompletion || stageApproval || stageApprovalNoun || stageRequest) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    if (stagePending && !hasInitVerb && !hasTransit && !nonPolicyTokens.includes('picked') && !hasCompletionVerb) {
      return { semantic_class: 'return_pending', has_return_domain: hasReturnDomain, negated }
    }
    if (hasAny(nonPolicyTokens, ['scheduled', 'booked', 'created', 'initiated']) && !hasTransit && !stagePending && !hasCompletionVerb) {
      return { semantic_class: 'return_initiation', has_return_domain: hasReturnDomain, negated }
    }
    if ((hasCompletionVerb || hasTransit || nonPolicyTokens.includes('picked')) && !stagePending) {
      return { semantic_class: 'return_in_transit', has_return_domain: hasReturnDomain, negated }
    }
    if (stagePending || hasInitVerb) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
  }

  // Physical return completion cannot coexist with any earlier active stage.
  if (stageCompletion) {
    if (stageRequest || stageApproval || stageApprovalNoun || stagePending || stageTransit || stageInit) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_completion', has_return_domain: hasReturnDomain, negated }
  }

  // Intermediate hub / courier transit states cannot coexist with request, approval, or pending stages.
  if (stageTransit) {
    if (stageRequest || stageApproval || stageApprovalNoun || stagePending) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    if (hasInitVerb && !hasAny(nonPolicyTokens, ['scheduled', 'booked', 'created', 'initiated', 'started'])) {
      return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
    }
    if (hasAny(nonPolicyTokens, ['initiated', 'started']) && !hasAny(nonPolicyTokens, ['transit', 'dispatched', 'manifested', 'ofd'])) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    if (nonPolicyTokens.includes('sent') && !hasTransit && !hasOriginActor && !hasHubOrCustody) {
      return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_in_transit', has_return_domain: hasReturnDomain, negated }
  }

  // Pending / in-progress / hold states allow only noun modifiers (request, approval, initiation).
  if (stagePending) {
    if (stageApproval || hasInitVerb) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_pending', has_return_domain: hasReturnDomain, negated }
  }

  // Approval allows only request or approval-noun modifiers; any initiation stage conflicts.
  if (stageApproval) {
    if (stageInit) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_approval', has_return_domain: hasReturnDomain, negated }
  }

  if (stageApprovalNoun) {
    if (stageInit) {
      return { semantic_class: 'conflicting', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_pending', has_return_domain: hasReturnDomain, negated }
  }

  // Request handling (e.g. rto_request_received, rto_requested, rto_request_initiated).
  if (stageRequest) {
    if (hasAmbiguousRequestOutcome) {
      return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
    }
    return { semantic_class: 'return_request', has_return_domain: hasReturnDomain, negated }
  }

  // Initiation (excluding bare ambiguous confirm/accept/close/done/resolved/ok/success/processed/updated).
  if (stageInit) {
    if (hasPair(nonPolicyTokens, 'to', 'rto') || hasPair(nonPolicyTokens, 'for', 'rto') ||
      hasPair(nonPolicyTokens, 'for', 'return') || hasAny(nonPolicyTokens, [
        'initiate', 'initiated', 'initiating', 'initiation', 'start', 'started', 'starting',
        'trigger', 'triggered', 'create', 'created', 'creation', 'mark', 'marked', 'flag', 'flagged',
        'schedule', 'scheduled', 'book', 'booked', 'move', 'moved', 'push', 'pushed',
        'route', 'routed', 'apply', 'applied', 'activate', 'activated', 'active', 'open', 'opened',
        'register', 'registered', 'execute', 'executed', 'enable', 'enabled', 'declare', 'declared',
      ])) {
      return { semantic_class: 'return_initiation', has_return_domain: hasReturnDomain, negated }
    }
    if (hasOriginActor && hasAny(nonPolicyTokens, ['routed', 'route', 'moved', 'move', 'pushed', 'push'])) {
      return { semantic_class: 'return_initiation', has_return_domain: hasReturnDomain, negated }
    }
  }

  if (hasPair(nonPolicyTokens, 'ndr', 'to') && nonPolicyTokens.includes('rto')) {
    return { semantic_class: 'return_initiation', has_return_domain: hasReturnDomain, negated }
  }
  if (hasPair(nonPolicyTokens, 'in', 'rto') || hasPair(nonPolicyTokens, 'under', 'rto')) {
    return { semantic_class: 'return_initiation', has_return_domain: hasReturnDomain, negated }
  }

  return { semantic_class: 'unknown', has_return_domain: hasReturnDomain, negated }
}

function splitCamelAndSeparators(input: string): string[] {
  const spaced = input
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  return spaced.split(/[\s_\-.:/|]+/).filter(Boolean).map(part => part.toLowerCase())
}

// Bounded, finite-dictionary token classifier for RTO status and event discriminators.
// Never emits arbitrary strings, unknown words, digits, URLs, emails, or non-ASCII text.
export function classifyRtoDiagnosticToken(value: unknown): RtoTokenClassification {
  const input_type = fieldType(value !== undefined, value)
  if (typeof value !== 'string') {
    return {
      input_type,
      value_state: 'invalid_type',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: 0,
      has_unknown_tokens: false,
      truncated: false,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }
  if (value.length > maxRtoInputLength) {
    return {
      input_type,
      value_state: 'too_long',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: null,
      has_unknown_tokens: true,
      truncated: true,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }
  const trimmed = value.trim()
  if (!trimmed) {
    return {
      input_type,
      value_state: 'empty',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: 0,
      has_unknown_tokens: false,
      truncated: false,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }
  // Reject non-ASCII, control chars, URLs, query strings, emails, and leading paths.
  if (!/^[\x20-\x7e]+$/u.test(trimmed) ||
    trimmed.includes('://') ||
    trimmed.startsWith('/') ||
    /[@?#&=\\]/.test(trimmed)) {
    return {
      input_type,
      value_state: 'rejected_pattern',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: null,
      has_unknown_tokens: true,
      truncated: false,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }

  const rawParts = splitCamelAndSeparators(trimmed)
  if (!rawParts.length) {
    return {
      input_type,
      value_state: 'empty',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: 0,
      has_unknown_tokens: false,
      truncated: false,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }
  if (rawParts.length > maxRtoTokenCount) {
    return {
      input_type,
      value_state: 'too_many_tokens',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: null,
      has_unknown_tokens: true,
      truncated: true,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }

  // Collapse known bigrams before dictionary lookup while preserving word ordering.
  const expanded: string[] = []
  for (let i = 0; i < rawParts.length; i++) {
    const current = rawParts[i]!
    const next = rawParts[i + 1]
    const bigram = next ? bigramAliases.get(`${current}|${next}`) : undefined
    if (bigram) {
      expanded.push(bigram)
      i++
      continue
    }
    const alias = singleWordAliases.get(current)
    if (alias) expanded.push(...alias)
    else expanded.push(current)
  }

  if (expanded.length > maxRtoTokenCount) {
    return {
      input_type,
      value_state: 'too_many_tokens',
      tokens: [],
      recognized_token_count: 0,
      unknown_token_count: null,
      has_unknown_tokens: true,
      truncated: true,
      has_return_domain: false,
      negated: false,
      semantic_class: 'unknown',
    }
  }

  const redactedTokens: RtoRedactedToken[] = []
  const recognizedWords: RtoDictionaryWord[] = []
  let unknownCount = 0
  let meaningfulCount = 0
  for (const part of expanded) {
    if (dictionarySet.has(part)) {
      const word = part as RtoDictionaryWord
      redactedTokens.push(word)
      recognizedWords.push(word)
      if (!connectorSet.has(word) && !negationSet.has(word)) meaningfulCount++
    } else {
      redactedTokens.push('[redacted]')
      unknownCount++
    }
  }

  const hasReturnDomain = recognizedWords.some(word => returnDomainSet.has(word))
  const hasNegation = hasNegationToken(recognizedWords)
  const outputTokens = meaningfulCount > 0 ? redactedTokens : []

  if (unknownCount > 0) {
    return {
      input_type,
      value_state: 'classified',
      tokens: outputTokens,
      recognized_token_count: recognizedWords.length,
      unknown_token_count: unknownCount,
      has_unknown_tokens: true,
      truncated: false,
      has_return_domain: hasReturnDomain,
      negated: hasNegation,
      semantic_class: 'unknown',
    }
  }

  const semantics = classifyOrderedRtoTokens(recognizedWords)
  return {
    input_type,
    value_state: 'classified',
    tokens: outputTokens,
    recognized_token_count: recognizedWords.length,
    unknown_token_count: 0,
    has_unknown_tokens: false,
    truncated: false,
    has_return_domain: semantics.has_return_domain,
    negated: semantics.negated,
    semantic_class: semantics.semantic_class,
  }
}

const activeRtoBaselineClasses = new Set<RtoSemanticClass>([
  'return_request',
  'return_approval',
  'return_initiation',
  'return_pending',
  'return_in_transit',
  'return_completion',
])

export function hasActiveRtoBaseline(body: unknown): boolean {
  const rows = collectRows(body)
  for (const row of rows) {
    for (const field of rtoStatusFields) {
      if (!Object.hasOwn(row.body, field)) continue
      const classified = classifyRtoDiagnosticToken(own(row.body, field))
      if (activeRtoBaselineClasses.has(classified.semantic_class)) return true
    }
    for (const field of returnBooleanFields) {
      if (own(row.body, field) === true) return true
    }
  }
  const timelineSource = findTimelineSource(rows)
  if (timelineSource.entries && timelineSource.entries.length <= timelineLimit) {
    for (const entry of timelineSource.entries) {
      const entryRow = record(entry)
      if (!entryRow) continue
      for (const field of eventDiscriminatorFields) {
        if (!Object.hasOwn(entryRow, field)) continue
        const classified = classifyRtoDiagnosticToken(own(entryRow, field))
        if (activeRtoBaselineClasses.has(classified.semantic_class)) return true
      }
    }
  }
  return false
}

function collectStatusTokens(rows: { path: string; body: Record<string, unknown> }[]) {
  const classified: Record<string, RtoTokenClassification> = {}
  const rawValues = new Map<string, unknown>()
  for (const row of rows) {
    for (const field of rtoStatusFields) {
      if (!Object.hasOwn(row.body, field)) continue
      const path = row.path === 'root' ? field : `${row.path}.${field}`
      const raw = own(row.body, field)
      rawValues.set(path, raw)
      classified[path] = classifyRtoDiagnosticToken(raw)
    }
  }
  return { classified, rawValues }
}

const actionSemanticClasses = new Set<RtoSemanticClass>([
  'return_request',
  'return_approval',
  'return_initiation',
  'return_pending',
  'return_in_transit',
  'return_completion',
  'return_rejection',
  'return_failure',
  'return_cancellation',
  'customer_refusal_only',
])

function areClassesIncompatible(classes: Set<RtoSemanticClass>): boolean {
  if (classes.has('conflicting')) return true
  const concrete = [...classes].filter(cls => actionSemanticClasses.has(cls))
  if (concrete.length <= 1) return false
  const hasNegOrCancel = concrete.some(cls => cls === 'return_cancellation' || cls === 'return_rejection' || cls === 'return_failure')
  const hasPos = concrete.some(cls =>
    cls === 'return_request' || cls === 'return_approval' || cls === 'return_initiation' ||
    cls === 'return_pending' || cls === 'return_in_transit' || cls === 'return_completion')
  if (hasNegOrCancel && hasPos) return true
  const uniqueConcrete = new Set(concrete)
  if (uniqueConcrete.size > 1) return true
  return false
}

function combineClasses(classes: RtoSemanticClass[]): { semantic_class: RtoSemanticClass; conflicting: boolean } {
  const present = new Set(classes.filter(cls => cls !== 'unknown'))
  if (present.size === 0) return { semantic_class: 'unknown', conflicting: false }
  if (areClassesIncompatible(present)) return { semantic_class: 'conflicting', conflicting: true }
  return { semantic_class: [...present][0]!, conflicting: false }
}

function isReceiptAfterIncompatible(receiptCls: RtoSemanticClass, afterCls: RtoSemanticClass): boolean {
  if (receiptCls === 'unknown' || afterCls === 'unknown') return false
  if (receiptCls === 'conflicting' || afterCls === 'conflicting') return true
  if (receiptCls === afterCls) return false
  // Allow natural forward lifecycle progression from receipt -> after.
  if (receiptCls === 'return_request' &&
    ['return_approval', 'return_initiation', 'return_pending', 'return_in_transit', 'return_completion'].includes(afterCls)) return false
  if (receiptCls === 'return_pending' &&
    ['return_approval', 'return_initiation', 'return_in_transit', 'return_completion'].includes(afterCls)) return false
  if (receiptCls === 'return_approval' &&
    ['return_initiation', 'return_in_transit', 'return_completion'].includes(afterCls)) return false
  if (receiptCls === 'return_initiation' &&
    ['return_in_transit', 'return_completion'].includes(afterCls)) return false
  if (receiptCls === 'return_in_transit' && afterCls === 'return_completion') return false
  return true
}

function inspectRtoTimelineEntry(entry: unknown, requestKey: string) {
  const row = record(entry)
  if (!row) {
    return {
      is_new: true,
      entry_type: fieldType(true, entry),
      discriminators: {} as Record<string, RtoTokenClassification>,
      has_matching_request_key: null as boolean | null,
      entry_semantic_class: 'unknown' as RtoSemanticClass,
      conflicting_fields: false,
      unknown_field_count: 0,
      has_unknown_tokens: false,
      signature: null as string | null,
    }
  }
  const discriminators: Record<string, RtoTokenClassification> = {}
  const classes: RtoSemanticClass[] = []
  let hasUnknownTokens = false
  let anyFullyRecognized = false
  const sigParts: [string, RtoSemanticClass, RtoRedactedToken[]][] = []

  for (const field of eventDiscriminatorFields) {
    if (!Object.hasOwn(row, field)) continue
    const classified = classifyRtoDiagnosticToken(own(row, field))
    discriminators[field] = classified
    classes.push(classified.semantic_class)
    if (classified.has_unknown_tokens || classified.truncated) hasUnknownTokens = true
    if (!classified.has_unknown_tokens && !classified.truncated && classified.recognized_token_count > 0) {
      anyFullyRecognized = true
    }
    sigParts.push([field, classified.semantic_class, classified.tokens])
  }

  let has_matching_request_key: boolean | null = null
  for (const field of correlationFields) {
    if (!Object.hasOwn(row, field)) continue
    const raw = own(row, field)
    if (typeof raw === 'string' && raw.length > 0 && requestKey.length > 0) {
      has_matching_request_key = has_matching_request_key === true || raw === requestKey
    }
  }

  const combined = combineClasses(classes)
  const unknown_field_count = Object.keys(row).filter(name => !knownEventKeys.has(name)).length
  // Only build a signature for metadata-edit deduplication when every discriminator is fully recognized.
  const signature = anyFullyRecognized && !hasUnknownTokens ? JSON.stringify(sigParts) : null
  return {
    is_new: true,
    entry_type: 'object' as const,
    discriminators,
    has_matching_request_key,
    entry_semantic_class: combined.semantic_class,
    conflicting_fields: combined.conflicting,
    unknown_field_count,
    has_unknown_tokens: hasUnknownTokens,
    signature,
  }
}

function hasNegativeReceiptFlag(rows: { path: string; body: Record<string, unknown> }[]): boolean {
  for (const row of rows) {
    if (outcomeNegativeFields.some(field => own(row.body, field) === false)) return true
    for (const field of errorFields) {
      const value = own(row.body, field)
      if (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false && value !== '') {
        return true
      }
    }
  }
  return false
}

function hasPendingFlag(rows: { path: string; body: Record<string, unknown> }[]): boolean {
  return rows.some(row => own(row.body, 'pending') === true)
}

function collectReturnBoolFlags(rows: { path: string; body: Record<string, unknown> }[]) {
  let initiatedTrue = false
  let initiatedFalse = false
  let completedTrue = false
  let completedFalse = false
  for (const row of rows) {
    for (const field of ['rto', 'is_rto', 'rto_initiated', 'return_initiated'] as const) {
      const value = own(row.body, field)
      if (value === true) initiatedTrue = true
      else if (value === false) initiatedFalse = true
    }
    for (const field of ['rto_completed', 'return_completed', 'returned'] as const) {
      const value = own(row.body, field)
      if (value === true) completedTrue = true
      else if (value === false) completedFalse = true
    }
  }
  return { initiatedTrue, initiatedFalse, completedTrue, completedFalse }
}

type ReturnBoolFlags = ReturnType<typeof collectReturnBoolFlags>

function hasSelfBoolConflict(bools: ReturnBoolFlags): boolean {
  return (bools.initiatedTrue && bools.initiatedFalse) ||
    (bools.completedTrue && bools.completedFalse) ||
    (bools.completedTrue && bools.initiatedFalse)
}

function hasBoolClassConflict(bools: ReturnBoolFlags, semanticClass: RtoSemanticClass): boolean {
  return (bools.initiatedFalse && ['return_initiation', 'return_in_transit', 'return_completion'].includes(semanticClass)) ||
    (bools.completedFalse && semanticClass === 'return_completion') ||
    (bools.completedTrue && ['return_rejection', 'return_cancellation', 'return_failure', 'return_pending', 'customer_refusal_only'].includes(semanticClass)) ||
    (bools.initiatedTrue && ['return_rejection', 'return_cancellation', 'return_failure', 'return_pending', 'customer_refusal_only'].includes(semanticClass))
}

// RTO-only synthetic discovery comparison. Never authorizes settlement or writes.
export function compareRtoDiscovery(
  beforeBody: unknown,
  receiptBody: unknown,
  afterBody: unknown,
  requestKey: string,
) {
  const beforeRows = collectRows(beforeBody)
  const receiptRows = collectRows(receiptBody)
  const afterRows = collectRows(afterBody)

  const beforeStatus = collectStatusTokens(beforeRows)
  const receiptStatus = collectStatusTokens(receiptRows)
  const afterStatus = collectStatusTokens(afterRows)

  const changedAfterClasses: RtoSemanticClass[] = []
  const statusChanges: Record<string, { value_changed_from_before: boolean | null }> = {}
  for (const [path, classified] of Object.entries(afterStatus.classified)) {
    const hasBefore = beforeStatus.rawValues.has(path)
    const changed = hasBefore ? beforeStatus.rawValues.get(path) !== afterStatus.rawValues.get(path) : null
    statusChanges[path] = { value_changed_from_before: changed }
    if (!hasBefore || changed === true) {
      changedAfterClasses.push(classified.semantic_class)
    }
  }

  const beforeTimeline = findTimelineSource(beforeRows)
  const afterTimeline = findTimelineSource(afterRows)
  let timeline_status: 'compared' | 'before_unavailable' | 'after_unavailable' | 'truncated' = 'compared'
  let new_entry_count: number | null = null
  let new_event_signature_count: number | null = null
  let metadata_modified_event_count: number | null = null
  let omitted_new_event_count = 0
  let anyNewEventUnknownTokens = false
  const new_timeline_events: (Omit<ReturnType<typeof inspectRtoTimelineEntry>, 'signature'> & { signature_is_new: boolean })[] = []
  const newEventClasses: RtoSemanticClass[] = []

  if (beforeTimeline.entries === null) {
    timeline_status = 'before_unavailable'
  } else if (afterTimeline.entries === null) {
    timeline_status = 'after_unavailable'
  } else if (beforeTimeline.entries.length > timelineLimit || afterTimeline.entries.length > timelineLimit) {
    timeline_status = 'truncated'
  } else {
    const beforeHashes = new Map<string, number>()
    const beforeSigs = new Map<string, number>()
    for (const entry of beforeTimeline.entries) {
      const fp = hashEntry(entry)
      beforeHashes.set(fp, (beforeHashes.get(fp) ?? 0) + 1)
      const sig = inspectRtoTimelineEntry(entry, requestKey).signature
      if (sig !== null) beforeSigs.set(sig, (beforeSigs.get(sig) ?? 0) + 1)
    }

    const exactMatched = new Array<boolean>(afterTimeline.entries.length).fill(false)
    for (let i = 0; i < afterTimeline.entries.length; i++) {
      const fp = hashEntry(afterTimeline.entries[i])
      const count = beforeHashes.get(fp) ?? 0
      if (count > 0) {
        exactMatched[i] = true
        beforeHashes.set(fp, count - 1)
        const sig = inspectRtoTimelineEntry(afterTimeline.entries[i], requestKey).signature
        if (sig !== null) {
          const sigCount = beforeSigs.get(sig) ?? 0
          if (sigCount > 0) beforeSigs.set(sig, sigCount - 1)
        }
      }
    }

    new_entry_count = 0
    new_event_signature_count = 0
    metadata_modified_event_count = 0
    for (let i = 0; i < afterTimeline.entries.length; i++) {
      if (exactMatched[i]) continue
      new_entry_count++
      const { signature, ...publicEntry } = inspectRtoTimelineEntry(afterTimeline.entries[i], requestKey)
      let signatureIsNew = true
      if (signature !== null) {
        const sigCount = beforeSigs.get(signature) ?? 0
        if (sigCount > 0) {
          beforeSigs.set(signature, sigCount - 1)
          metadata_modified_event_count++
          signatureIsNew = false
        }
      }
      if (signatureIsNew) {
        new_event_signature_count++
        newEventClasses.push(publicEntry.entry_semantic_class)
      }
      if (publicEntry.has_unknown_tokens) anyNewEventUnknownTokens = true
      if (new_timeline_events.length < maxNewRtoEvents) {
        new_timeline_events.push({ ...publicEntry, signature_is_new: signatureIsNew })
      } else {
        omitted_new_event_count++
      }
    }
  }

  const receiptCombined = combineClasses(Object.values(receiptStatus.classified).map(item => item.semantic_class))
  const afterStatusCombined = combineClasses(changedAfterClasses)
  const newEventsCombined = combineClasses(newEventClasses)
  const afterCombined = combineClasses([afterStatusCombined.semantic_class, newEventsCombined.semantic_class])

  const receiptNegativeFlag = hasNegativeReceiptFlag(receiptRows)
  const receiptPendingFlag = hasPendingFlag(receiptRows)
  const afterBools = collectReturnBoolFlags(afterRows)
  const receiptBools = collectReturnBoolFlags(receiptRows)

  const crossStageConflict = isReceiptAfterIncompatible(receiptCombined.semantic_class, afterCombined.semantic_class)
  const receiptFlagConflict =
    (receiptNegativeFlag && (
      ['return_request', 'return_approval', 'return_initiation', 'return_pending', 'return_in_transit', 'return_completion']
        .some(cls => receiptCombined.semantic_class === cls || afterCombined.semantic_class === cls) ||
      receiptBools.initiatedTrue ||
      receiptBools.completedTrue
    )) ||
    (receiptPendingFlag && (
      ['return_approval', 'return_initiation', 'return_completion', 'return_rejection', 'return_cancellation', 'return_failure']
        .includes(receiptCombined.semantic_class) ||
      afterCombined.semantic_class === 'return_completion' ||
      receiptBools.completedTrue
    ))
  const boolConflict =
    hasSelfBoolConflict(receiptBools) ||
    hasSelfBoolConflict(afterBools) ||
    hasBoolClassConflict(receiptBools, receiptCombined.semantic_class) ||
    hasBoolClassConflict(afterBools, afterCombined.semantic_class) ||
    ((afterBools.completedTrue || receiptBools.completedTrue) &&
      ['return_rejection', 'return_cancellation', 'return_failure', 'return_pending', 'customer_refusal_only'].includes(afterCombined.semantic_class)) ||
    ((afterBools.initiatedTrue || receiptBools.initiatedTrue) &&
      ['return_rejection', 'return_cancellation', 'return_failure', 'return_pending', 'customer_refusal_only'].includes(afterCombined.semantic_class)) ||
    (receiptBools.initiatedTrue && afterBools.initiatedFalse) ||
    (receiptBools.completedTrue && afterBools.completedFalse)

  const conflicting_evidence = receiptCombined.conflicting || afterStatusCombined.conflicting ||
    newEventsCombined.conflicting || afterCombined.conflicting || crossStageConflict || receiptFlagConflict || boolConflict

  const observedSet = new Set<RtoSemanticClass>([
    ...Object.values(receiptStatus.classified).map(item => item.semantic_class),
    ...changedAfterClasses,
    ...newEventClasses,
  ])

  const timelineComplete = timeline_status === 'compared'
  const corroborated_in_after = timelineComplete && !conflicting_evidence &&
    afterCombined.semantic_class !== 'unknown' &&
    afterCombined.semantic_class !== 'customer_refusal_only' &&
    afterCombined.semantic_class !== 'conflicting'

  const overall_classification: RtoSemanticClass = conflicting_evidence
    ? 'conflicting'
    : timelineComplete && afterCombined.semantic_class !== 'unknown'
      ? afterCombined.semantic_class
      : 'unknown'

  const unknown_tokens_observed =
    Object.values(receiptStatus.classified).some(item => item.has_unknown_tokens || item.truncated) ||
    Object.values(afterStatus.classified).some(item => item.has_unknown_tokens || item.truncated) ||
    anyNewEventUnknownTokens

  return {
    diagnostic_only: true as const,
    status_tokens: {
      before: beforeStatus.classified,
      receipt: receiptStatus.classified,
      after: afterStatus.classified,
      after_changes: statusChanges,
    },
    timeline: {
      status: timeline_status,
      before_entry_count: beforeTimeline.entries?.length ?? null,
      after_entry_count: afterTimeline.entries?.length ?? null,
      new_entry_count,
      new_event_signature_count,
      metadata_modified_event_count,
      omitted_new_event_count,
      new_timeline_events,
    },
    summary: {
      receipt_semantic_class: receiptCombined.semantic_class,
      after_status_semantic_class: afterStatusCombined.semantic_class,
      new_events_semantic_class: newEventsCombined.semantic_class,
      corroborated_in_after,
      overall_classification,
      return_request_observed: observedSet.has('return_request'),
      return_approval_observed: observedSet.has('return_approval'),
      return_initiation_observed: observedSet.has('return_initiation'),
      return_pending_observed: observedSet.has('return_pending'),
      return_in_transit_observed: observedSet.has('return_in_transit'),
      physical_return_completion_observed: observedSet.has('return_completion'),
      return_rejection_observed: observedSet.has('return_rejection'),
      return_failure_observed: observedSet.has('return_failure'),
      return_cancellation_observed: observedSet.has('return_cancellation'),
      customer_refusal_only_observed: observedSet.has('customer_refusal_only'),
      unknown_tokens_observed,
      conflicting_evidence,
      baseline_had_rto_signal: hasActiveRtoBaseline(beforeBody),
    },
  }
}
