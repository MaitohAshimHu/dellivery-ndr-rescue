import { brandAllows } from './brand-config.ts'
import { collectAddress, checkAddress, dispatchAddress } from './address-turn.ts'
import { addressCopy, matchesConfirmation } from './address.ts'
import type { AddressClient } from './tms/address.ts'
import type { PoolClient } from 'pg'
import type { z } from 'zod'
import type { startInput } from '../shared/contracts.ts'
import { assistanceCopy, deliveryExplanation, chooseLanguage, openingCopy, responseCopy } from './conversation-copy.ts'
import { explicitRequest, interpret, isNaturalConfirmation, isStop, responseLanguage, storedLanguage } from './conversation-intent.ts'
import type { Choice, Intent, Language } from './conversation-intent.ts'
import type { DatabaseBudget } from './db.ts'
import type { InterpretationClient } from './gemini.ts'
import { permitsIntent, prepareMaskedHint, permitsClarification, prepareSchedulingHint } from './interpretation-input.ts'
import { allowsReattempt, supportsOpening } from './ndr-policy.ts'
import { addressResult, currentAddress, currentDeliveryAction, deliveryActionResult, loadReattempt, reattemptResult } from './persistence/actions.ts'
import { conversations, takeOver } from './persistence/conversations.ts'
import { validDemoBinding } from './persistence/credentials.ts'
import { providerExcluded } from './persistence/demo-binding.ts'
import { confirmProposal, loadProposal, saveProposal } from './persistence/proposals.ts'
import { close, eligible, invalidateProposal, locked, readConversation } from './persistence/records.ts'
import type { Conversation, Ref, Store } from './persistence/records.ts'
import type { TmsClient } from './tms/client.ts'
import type { ReattemptClient, StoredReattempt } from './tms/reattempt.ts'
import { advanceReattempt } from './reattempt.ts'
import { deliveryWindow } from './window.ts'
import { deliveryConfirmation, deliveryCopy, deliveryPrompt, requestsPrepaid, requestsReturn, withdrawsDeliveryChange } from './delivery-copy.ts'
import { dispatchDeliveryAction, optOutDispatch } from './delivery-dispatch.ts'
import { deliveryActionAllowed, type ConfirmedDeliveryAction, type DeliveryClient } from './tms/delivery-actions.ts'

export { interpret } from './conversation-intent.ts'

export type TurnBudget = DatabaseBudget
export interface TurnHooks {
  // Run after acquiring the tenant lock and before reading/locking conversation rows.
  beforeRowLock?: (db: PoolClient) => Promise<void>
  // Optional pre-dispatch session recheck for demo browser turns (never applied to opt_out or post-dispatch receipts).
  authorizePreDispatch?: (db: PoolClient) => Promise<boolean>
  // Return silently when STOP hits an already-suppressed conversation (demo browser contract).
  idempotentStop?: boolean
  // Restrict non-STOP turns to human-owned conversations when automated demo turns are disabled.
  requireHumanOwner?: boolean
  // Bound browser clients retrieve terminal receipts through the read endpoint.
  requireOpenConversation?: boolean
}

function demoScopeAllowed(store: Store, scope: Ref['scope'], tenant: string) {
  return scope === 'evaluator' || (scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === tenant)
}

type Failure = 'missing' | 'conflict' | 'authentication' | 'rate_limit' | 'timeout' | 'provider' | 'unavailable'

export class ConversationError extends Error {
  readonly code: Failure
  readonly retryAfter?: number
  readonly diagnostic?: string

  constructor(publicCode: Failure, retryAfter?: number, diagnostic?: string) {
    super(publicCode)
    this.code = publicCode
    this.retryAfter = retryAfter
    this.diagnostic = diagnostic
  }
}

function output(text?: string) {
  return { messages: text ? [{ text }] : [] }
}

function interactiveReader(tms: TmsClient, budget: TurnBudget): TmsClient {
  return {
    async lookupNdr(input) {
      // Leave part of the same request budget for the opening transaction.
      const reserve = Math.min(3000, Math.floor((budget.deadlineMs - Date.now()) / 4))
      const result = await tms.lookupNdr({
        ...input, priority: 'interactive', signal: budget.signal, deadlineMs: budget.deadlineMs - Math.max(0, reserve),
      })
      switch (result.kind) {
        case 'found':
          if (!supportsOpening(result.ndr.reasonCode) || result.ndr.status.toLowerCase() !== 'open')
            throw new ConversationError('conflict')
          return result
        case 'authentication': throw new ConversationError('authentication')
        case 'not_found': throw new ConversationError('missing')
        case 'ambiguous': throw new ConversationError('conflict')
        case 'rate_limit': throw new ConversationError('rate_limit', result.retryAfterSeconds, 'tms_rate_limit')
        case 'cancelled':
        case 'timeout': throw new ConversationError('timeout')
        case 'malformed_response':
        case 'awb_mismatch':
        case 'request_rejected': throw new ConversationError('provider')
        default: throw new ConversationError('unavailable', undefined, result.kind === 'unavailable' ? 'tms_unavailable' : result.kind)
      }
    },
  }
}

type TurnStore = Store & { transactionClient: PoolClient }

async function clarifyDispute(store: TurnStore, ref: Ref, language: Language | undefined) {
  const asked = await store.transactionClient.query(
    `UPDATE conversations SET dispute_clarified=true WHERE tenant_id=$1 AND conversation_id=$2
      AND NOT dispute_clarified`, [ref.tenant, ref.id])
  const row = await readConversation(store.transactionClient, ref)
  const message = asked.rowCount ? deliveryCopy(language).clarify : responseCopy(language).dispute
  if (!row || !await conversations(store.pool, store.config, store).reply(ref, row.version, message))
    throw new ConversationError('conflict')
  return output(message)
}

async function answer(store: TurnStore, row: Conversation, text: string,
  input: Intent, language: Language | undefined, now: Date, dispatchEnabled: boolean, deliveryEnabled: boolean) {
  const { version, reasonCode: reason } = row
  const ref: Ref = row
  const current = await loadProposal(store, ref)
  const previous: Choice = current?.value.kind === 'reattempt' ? current.value : {}
  const copy = responseCopy(language)
  const chat = conversations(store.pool, store.config, store)
  async function reply(message: string) {
    const row = await readConversation(store.transactionClient, ref)
    if (!row || !await chat.reply(ref, row.version, message)) throw new ConversationError('conflict')
    return output(message)
  }
  async function abandon() {
    const row = await readConversation(store.transactionClient, ref)
    if (!row) throw new ConversationError('conflict')
    await invalidateProposal(store.transactionClient, row)
    await store.transactionClient.query(
      `UPDATE conversations SET state='collecting',version=version+1,updated_at=clock_timestamp()
       WHERE tenant_id=$1 AND conversation_id=$2`, [ref.tenant, ref.id],
    )
  }
  const help = assistanceCopy[language ?? 'en']
  const actionCopy = deliveryCopy(language)
  const canPresent = deliveryEnabled && demoScopeAllowed(store, row.scope, row.tenant) && eligible(row)
  const activeKind = current?.value.kind === 'prepaid' || current?.value.kind === 'rto' ? current.value.kind : undefined
  const confirmation = deliveryConfirmation(text)
  const naturalDeliveryConfirm = !!activeKind && !confirmation && current?.status === 'presented' &&
    !current.corrected && current.version === row.proposal && isNaturalConfirmation(text)
  async function present(kind: ConfirmedDeliveryAction) {
    if (!canPresent || !brandAllows(row.brand, kind) || !deliveryActionAllowed(kind, reason)) {
      await abandon()
      return reply(copy[kind === 'rto' ? 'refusal' : 'prepaid'])
    }
    if (current?.status === 'presented' && activeKind === kind)
      return reply(deliveryPrompt(row.language, kind, current.version))
    const prompt = deliveryPrompt(row.language, kind, (row.proposal ?? 0) + 1)
    const saved = await saveProposal(store, ref, { version, change: { kind }, prompt,
      expiresAt: new Date(row.databaseTime.getTime() + 15 * 60_000) })
    if (!saved?.presented) throw new ConversationError('conflict')
    return output(prompt)
  }
  if (activeKind && !brandAllows(row.brand, activeKind)) {
    await abandon()
    return reply(activeKind === 'prepaid' ? copy.prepaid : copy.refusal)
  }
  if (confirmation || naturalDeliveryConfirm) {
    if (!activeKind || !current || current.status !== 'presented') {
      // A stale delivery-action confirmation cannot confirm an appointment.
      return reply(previous.date && previous.slot ? copy.restatement(previous.date, previous.slot) : actionCopy.unavailable)
    }
    if (canPresent && (naturalDeliveryConfirm || (confirmation!.kind === activeKind && confirmation!.revision === current.version))) {
      const action = await confirmProposal(store, ref, { version, proposal: current.version, decision: 'confirm',
        deliveryAction: activeKind })
      if (action) return { deliveryAction: action, deliveryKind: activeKind }
      return reply(actionCopy.unavailable)
    }
    return reply(deliveryPrompt(row.language, activeKind, current.version))
  }
  const words = explicitRequest(text)
  const guidance = supportsOpening(reason) ? openingCopy(reason, language ?? 'en', row.brand) : copy.restricted
  if (activeKind && withdrawsDeliveryChange(words, activeKind)) {
    await abandon()
    return reply(guidance)
  }
  if (!brandAllows(row.brand, 'prepaid') && input.kind === 'prepaid') return reply(copy.prepaid)
  if (input.kind === 'prepaid' && requestsPrepaid(words)) return present('prepaid')
  if ((input.kind === 'refusal' || (reason === 'CUSTOMER_REFUSED' && !current && input.kind === 'decline' &&
    !/^(?:no|nahi|नहीं|இல்லை)$/u.test(words) && !/^(?:yes|okay|ok|haan|han|हाँ|ஆம்),?\b/u.test(words))) &&
    requestsReturn(words)) return present('rto')
  if (canPresent && brandAllows(row.brand, 'prepaid') && reason === 'COD_NOT_READY' && input.kind === 'unknown' &&
    /(?:prepaid|payment link|pay online|प्रीपेड|முன்பணம்)/iu.test(words))
    return reply(actionCopy.paymentInfo)
  if (input.kind === 'dispute' || (input.kind === 'decline' && /^(?:no|nahi|नहीं|இல்லை)$/u.test(words) && !current)) {
    if (reason === 'CUSTOMER_REFUSED' && (await store.transactionClient.query(
      'SELECT 1 FROM conversations WHERE tenant_id=$1 AND conversation_id=$2 AND dispute_clarified',
      [ref.tenant, ref.id])).rowCount) {
      if (canPresent) return present('rto')
      return reply(copy.dispute + ' ' + copy.refusal)
    }
  }
  if (input.kind === 'dispute') {
    await abandon()
    return clarifyDispute(store, ref, language)
  }
  if (input.kind === 'accept' && reason === 'CUSTOMER_REFUSED') {
    await abandon()
    return reply(actionCopy.reconsider)
  }
  if (activeKind && current?.status === 'presented' && (input.kind === 'choose_language' || input.kind === 'ack' ||
    input.kind === 'unknown' || input.kind === 'status' ||
    (input.kind === 'confirm' && !input.choice.date && !input.choice.slot)))
    return reply(deliveryPrompt(row.language, activeKind, current.version))
  if (activeKind && (input.kind === 'choice' || input.kind === 'invalid' || input.kind === 'confirm')) {
    if (!allowsReattempt(reason) || !brandAllows(row.brand, 'reattempt')) {
      await abandon()
      return reply(copy.restricted)
    }
    // saveProposal below supersedes the incompatible presentation. A corrected
    // appointment still requires the exact date and slot in its confirmation.
  }
  switch (input.kind) {
    case 'abuse': {
      const response = await reply(copy.abuse)
      const row = await readConversation(store.transactionClient, ref)
      if (!row) throw new ConversationError('conflict')
      await close(store.transactionClient, store.config, row, 'closed')
      return response
    }
    case 'prepaid':
      if (reason === 'COD_NOT_READY' && deliveryEnabled) return reply(actionCopy.paymentInfo)
      await abandon()
      return reply(copy.prepaid)
    case 'address': case 'refusal': case 'phone': case 'accept':
      await abandon()
      return reply(input.kind === 'accept' ? copy.restricted : copy[input.kind])
    case 'commercial': case 'off_topic':
      return reply(copy[input.kind])
    case 'decline':
      await abandon()
      return reply(allowsReattempt(reason) ? copy.date : guidance)
    case 'choose_language':
      if (current?.status === 'presented' && previous.date && previous.slot)
        return reply(copy.reminder(previous.date, previous.slot))
      if (previous.date) return reply(copy.slot)
      if (previous.slot) return reply(copy.date)
      return reply(guidance)
  }
  if (!allowsReattempt(reason) || !brandAllows(row.brand, 'reattempt')) {
    if (current?.value.kind === 'address_update' &&
      (input.kind === 'choice' || (input.kind === 'confirm' && (input.choice.date || input.choice.slot))))
      await abandon()
    if (input.kind === 'unknown' && language)
      return reply(guidance + ' ' + (row.scope === 'demo' ? help.agent : help.seller))
    return reply(language ? guidance : chooseLanguage)
  }
  // Address drafts are handled by the address flow.
  if (current && current.value.kind !== 'reattempt' && !activeKind) return output()
  const expired = previous.date && !deliveryWindow(now).some(day => day.date === previous.date && day.eligible)
  if (input.kind === 'invalid' || (expired && input.kind !== 'choice')) {
    const slot = input.kind === 'invalid' ? input.slot ?? previous.slot : previous.slot
    const saved = await saveProposal(store, ref, { version, change: { kind: 'reattempt', slot }, replace: true })
    if (!saved) throw new ConversationError('conflict')
    return reply(copy.date)
  }
  if (input.kind === 'confirm' && current?.status === 'presented' && previous.date && previous.slot) {
    const { date, slot } = input.choice
    if ((date && date !== previous.date) || (slot && slot !== previous.slot) || (current.corrected && (!date || !slot)))
      return reply(copy.restatement(previous.date, previous.slot))
    if (dispatchEnabled && demoScopeAllowed(store, ref.scope, ref.tenant)) {
      const action = await confirmProposal(store, ref, { version, proposal: current.version, decision: 'confirm', shipmentReattempt: true })
      if (action) return { action }
    }
    return reply(copy.unavailable)
  }
  // An affirmative with a first appointment can present it, but cannot consume it.
  if (input.kind !== 'choice' && (input.kind !== 'confirm' || !input.choice.date && !input.choice.slot)) {
    if (current?.status === 'presented' && previous.date && previous.slot)
      return reply(copy.reminder(previous.date, previous.slot))
    if (input.kind === 'unknown' && !previous.date && !previous.slot && language &&
        !/(?:\b(?:today|tomorrow|kal|morning|afternoon|evening|delivery|deliver)\b|डिलीवरी|कल|நாளை|டெலிவரி)/iu.test(text))
      return reply(help.help + ' ' + (row.scope === 'demo' ? help.agent : help.seller))
    return reply(previous.date ? copy.slot : language ? copy.date : chooseLanguage)
  }
  const date = input.choice.date ?? (expired ? undefined : previous.date)
  const slot = input.choice.slot ?? previous.slot
  const prompt = date && slot ? copy.prompt(date, slot) : undefined
  const saved = await saveProposal(store, ref, { version, change: { kind: 'reattempt', date, slot }, replace: true, prompt })
  if (!saved) throw new ConversationError('conflict')
  if (saved.presented) return output(prompt)
  return reply(date && !slot ? copy.slot : copy.date)
}

function isRepeat(input: Intent, target: StoredReattempt) {
  return input.kind === 'status' || (input.kind === 'confirm' &&
    (!input.choice.date || input.choice.date === target.date) && (!input.choice.slot || input.choice.slot === target.slot))
}

function canInfer(row: Conversation) {
  return eligible(row) && row.ndrStatus?.toLowerCase() === 'open' && row.proposal === null &&
    (row.state === 'open' || row.state === 'collecting')
}

function canAskForClarification(row: Conversation) {
  return canInfer(row) && (row.reasonCode === 'CUSTOMER_NOT_REACHABLE' || row.reasonCode === 'FUTURE_DELIVERY_REQUESTED')
}

export function conversationService(store: Store, tms: TmsClient, client?: ReattemptClient, address?: AddressClient,
  delivery?: DeliveryClient, interpreter?: InterpretationClient) {
  async function resolveAction(ref: Ref, action: string, budget: TurnBudget, advance: boolean,
    authorizePreDispatch?: (db: PoolClient) => Promise<boolean>) {
    const scoped = { ...store, budget, signal: budget.signal }
    const preDispatchStore = authorizePreDispatch ? { ...scoped, authorizePreDispatch } : scoped
    if (client && advance) {
      try {
        await advanceReattempt(preDispatchStore, ref, action, client, budget)
      } catch {
        // A marked action survives transport, finalization and ambiguous commit failures.
      }
    }
    budget.signal.throwIfAborted()
    return output(await reattemptResult(scoped, ref, action) ?? undefined)
  }

  async function resolveAddress(ref: Ref, action: string, budget: TurnBudget,
    authorizePreDispatch?: (db: PoolClient) => Promise<boolean>) {
    const scoped = { ...store, budget, signal: budget.signal }
    const preDispatchStore = authorizePreDispatch ? { ...scoped, authorizePreDispatch } : scoped
    try {
      await dispatchAddress(preDispatchStore, ref, action, address, budget)
    } catch {
      // A committed marker still fences any later attempt after a failed evidence read.
    }
    budget.signal.throwIfAborted()
    return output(await addressResult(scoped, ref, action) ?? undefined)
  }

  async function turn(ref: Ref, text: string, budget: TurnBudget, hooks?: TurnHooks) {
    const stopMessage = isStop(text)
    const sessions = conversations(store.pool, store.config, { budget })
    const before = await sessions.load(ref)
    if (!before) throw new ConversationError('missing')
    const synthetic = providerExcluded(ref.tenant)
    const beforeTime = !synthetic && interpreter && !stopMessage && !hooks?.requireHumanOwner && !store.transactionClient &&
      canInfer(before) ? store.businessClock?.() ?? before.databaseTime : undefined
    const local = beforeTime && interpret(text, beforeTime)
    const hint = beforeTime && canAskForClarification(before) ? prepareSchedulingHint(text, beforeTime, local) : undefined
    const masked = !hint && local?.kind === 'unknown' && interpreter?.classifyMaskedIntent &&
      before.reasonCode !== 'ADDRESS_ISSUE' && !deliveryConfirmation(text) ? prepareMaskedHint(text) : undefined
    // The snapshot read has committed. STOP, takeover and other turns can proceed during inference.
    const suggestion = hint ? await interpreter?.suggest(hint, budget).catch(() => undefined) : undefined
    const fallback = masked ? await interpreter?.classifyMaskedIntent?.(masked, budget).catch(() => undefined) : undefined
    budget.signal.throwIfAborted()
    const result = await locked({ ...store, signal: budget.signal, budget }, ref, async (db, row) => {
      if (!row.authorized) throw new ConversationError('missing')
      const scoped = { ...store, transactionClient: db, signal: budget.signal, budget }
      const chat = conversations(store.pool, store.config, scoped)
      if (stopMessage) {
        if (row.suppressed || row.closeReason === 'stop') {
          if (hooks?.idempotentStop) return { alreadySuppressed: true as const }
          throw new ConversationError('missing')
        }
        await chat.inbound(ref, text)
        return { stopNdr: row.ndr }
      }
      if (row.suppressed || (row.closed && hooks?.requireOpenConversation)) throw new ConversationError('missing')
      if (hooks?.requireHumanOwner) {
        if (row.closed || !row.identified) throw new ConversationError('missing')
        if (row.owner !== 'human') throw new ConversationError('conflict', undefined, 'human_ownership_required')
        const inbound = await chat.inbound(ref, text)
        if (inbound.suppressed) return { alreadySuppressed: true as const }
        if (!inbound.accepted) throw new ConversationError('missing')
        return output()
      }
      if (hooks?.idempotentStop && !row.identified) throw new ConversationError('missing')
      if (row.reasonCode === 'ADDRESS_ISSUE' && !row.closed) {
        if (row.version !== before.version) throw new ConversationError('conflict')
        if (!text.trim()) return output()
      }
      const now = store.businessClock?.() ?? row.databaseTime
      if ((hint || masked) && (row.version !== before.version || row.reasonCode !== before.reasonCode || row.ndr !== before.ndr ||
        row.state !== before.state || !canInfer(row))) throw new ConversationError('conflict')
      const existing = await loadReattempt(scoped, ref)
      const input = interpret(text, now, existing?.target.date)
      const said = deliveryConfirmation(text)
      const localHint = suggestion && beforeTime && deliveryWindow(now)[0]?.date === deliveryWindow(beforeTime)[0]?.date ?
        prepareSchedulingHint(text, now, input) : undefined
      const clarification = localHint && permitsClarification(localHint, suggestion) ? suggestion : undefined
      const language = said ? storedLanguage(row.language) : responseLanguage(text, input, row.language) ??
        (clarification && localHint?.language !== 'mixed' ? localHint?.language : undefined)
      if (input.kind === 'choose_language' && !row.closed && row.owner === 'bot' &&
          (row.state === 'action_pending' || row.state === 'needs_review')) {
        if (before.version !== row.version) throw new ConversationError('conflict')
        const inbound = await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
        const current = await readConversation(db, ref)
        const message = deliveryCopy(language).review
        if (!inbound.accepted || !current || !await chat.reply(ref, current.version, message))
          throw new ConversationError('conflict')
        return output(message)
      }
      // Ordinary questions never enter action recovery, address parsing or confirmation.
      if (!row.closed && (input.kind === 'failure' || input.kind === 'tracking' || input.kind === 'support')) {
        if (row.version !== before.version) throw new ConversationError('conflict')
        const inbound = await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
        if (!inbound.accepted) throw new ConversationError('missing')
        if (row.owner === 'human' || row.ndrStatus?.toLowerCase() !== 'open' || !supportsOpening(row.reasonCode))
          return output()
        const updated = await readConversation(db, ref)
        const lang = language ?? 'en'
        const pending = row.state === 'action_pending' || row.state === 'needs_review'
        // Only the browser desk has an authorized human queue. A handoff invalidates
        // outstanding proposals, so require a direct request and no in-flight action.
        const queue = input.kind === 'support' && row.scope === 'demo' && !pending
        let guidance = pending ? deliveryCopy(lang).review : undefined
        if (!pending && ((row.reasonCode === 'COD_NOT_READY' && !brandAllows(row.brand, 'prepaid')) ||
          (row.reasonCode === 'ADDRESS_ISSUE' && !brandAllows(row.brand, 'address_update'))))
          guidance = openingCopy(row.reasonCode, lang, row.brand)
        if (!guidance && input.kind !== 'support' && row.state === 'awaiting_confirmation') {
          const proposal = await loadProposal(scoped, row)
          if (proposal?.status === 'presented' && proposal.value.kind === 'reattempt') {
            const { date, slot } = proposal.value
            if (date && slot && deliveryWindow(now).some(day => day.date === date && day.eligible))
              guidance = responseCopy(lang).reminder(date, slot)
          } else if (proposal?.status === 'presented') {
            const value = proposal.value
            if (value.kind === 'address_update')
              guidance = addressCopy(lang).prompt(value, address?.write ? proposal.version : undefined)
            if (value.kind === 'prepaid' || value.kind === 'rto')
              guidance = deliveryPrompt(lang, value.kind, proposal.version)
          }
        }
        const message = input.kind === 'support' ? (pending ? deliveryCopy(lang).review + ' ' : '') +
          assistanceCopy[lang][queue ? 'queued' : 'seller']
          : deliveryExplanation(row.reasonCode, lang, input.kind === 'tracking', guidance)
        if (!updated || !await chat.reply(ref, updated.version, message)) throw new ConversationError('conflict')
        if (queue) await takeOver(db, updated, null)
        return output(message)
      }
      if (row.reasonCode === 'ADDRESS_ISSUE' && !row.closed && row.owner === 'bot' &&
          !brandAllows(row.brand, 'address_update') && !['commercial', 'abuse', 'off_topic'].includes(input.kind)) {
        const inbound = await chat.inbound(ref, text, language)
        const current = await readConversation(db, ref)
        const message = responseCopy(language).address
        if (!inbound.accepted || !current || !await chat.reply(ref, current.version, message)) throw new ConversationError('conflict')
        return output(message)
      }
      if (row.reasonCode === 'ADDRESS_ISSUE' && row.proposal && row.owner === 'bot' &&
        (matchesConfirmation(text, row.proposal) || (row.closeReason === 'resolved' && (input.kind === 'confirm' || input.kind === 'status')))) {
        const item = await currentAddress(db, row)
        if (item) {
          if (!row.closed) await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
          return { addressAction: item.id }
        }
      }
      const duplicate = existing && isRepeat(input, existing.target)
      const saved = row.proposal && (said || row.state === 'action_pending' || row.state === 'needs_review')
        ? await currentDeliveryAction(db, row) : undefined
      const exact = !!saved && said?.kind === saved.kind && said.revision === row.proposal
      if (row.closed) {
        if (row.owner === 'bot' && exact && saved.state === 'succeeded')
          return { deliveryAction: saved.id, deliveryKind: saved.kind, resolved: true }
        if (row.closeReason === 'resolved' && duplicate) return { action: existing.id, resolved: true }
        throw new ConversationError('missing')
      }
      if (row.owner === 'bot' && saved && exact) {
        await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
        return { deliveryAction: saved.id, deliveryKind: saved.kind, resolved: row.state !== 'action_pending' }
      }
      if (row.owner === 'bot' && duplicate) {
        await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
        return { action: existing.id }
      }
      if (existing && (row.state === 'action_pending' || row.state === 'needs_review')) {
        const benign = input.kind === 'ack' || input.kind === 'choose_language'
        await chat.inbound(ref, text, language, { pendingIntent: benign ? 'unrelated' : 'change' })
        if (input.kind === 'abuse' && row.owner === 'bot') {
          const updated = await readConversation(db, ref)
          if (updated?.authorized && await chat.reply(ref, updated.version, responseCopy(language).abuse)) {
            await close(db, store.config, updated, 'closed')
            return output(responseCopy(language).abuse)
          }
        }
        return output()
      }
      if (row.version !== before.version) throw new ConversationError('conflict')
      const preserveProposal = input.kind === 'choose_language'
      const result = await chat.inbound(ref, text, language, preserveProposal ? { pendingIntent: 'unrelated' } : {})
      if (!result.accepted) throw new ConversationError('missing')
      if (result.suppressed || row.owner === 'human' || row.ndrStatus?.toLowerCase() !== 'open') return output()
      if (row.state === 'action_pending' || row.state === 'needs_review') {
        if (row.reasonCode === 'CUSTOMER_REFUSED' && input.kind === 'dispute')
          return clarifyDispute(scoped, ref, language)
        if (saved?.kind === 'rto' && input.kind === 'accept') {
          const updated = await readConversation(db, ref)
          const acknowledgement = deliveryCopy(language).reconsiderPending
          if (updated && await chat.reply(ref, updated.version, acknowledgement)) return output(acknowledgement)
        }
        return output()
      }
      const updated = await readConversation(db, ref)
      if (!updated?.authorized) throw new ConversationError('missing')
      if (masked && fallback && permitsIntent(masked, fallback) && input.kind === 'unknown' &&
          supportsOpening(row.reasonCode) && beforeTime && deliveryWindow(now)[0]?.date === deliveryWindow(beforeTime)[0]?.date) {
        const lang = language ?? 'en'
        const copy = responseCopy(lang)
        const info = {
          tracking: deliveryExplanation(row.reasonCode, lang, true),
          failure: deliveryExplanation(row.reasonCode, lang, false),
          schedule: allowsReattempt(row.reasonCode) ? copy.date : copy.restricted,
          prepaid: row.reasonCode === 'COD_NOT_READY' && brandAllows(row.brand, 'prepaid') && delivery ? deliveryCopy(lang).paymentInfo : copy.prepaid,
          support: assistanceCopy[lang][row.scope === 'demo' ? 'agent' : 'seller'],
          commercial: copy.commercial,
        }[fallback]
        if (!await chat.reply(ref, updated.version, info)) throw new ConversationError('conflict')
        return output(info)
      }
      if (clarification) {
        const text = responseCopy(language)[clarification]
        if (!await chat.reply(ref, updated.version, text)) throw new ConversationError('conflict')
        return output(text)
      }
      const confirmsAppointment = input.kind === 'confirm' && (input.choice.date || input.choice.slot)
      if (updated.reasonCode === 'ADDRESS_ISSUE' && !confirmsAppointment &&
        ['address', 'unknown', 'confirm', 'ack', 'status', 'choose_language', 'invalid'].includes(input.kind))
        return collectAddress(scoped, updated, text, input, !synthetic && !!address?.write)
      return answer(scoped, updated, text, input, language, store.businessClock?.() ?? updated.databaseTime,
        !synthetic && !!client?.dispatchEnabled, !synthetic && !!delivery)
    }, hooks?.beforeRowLock)
    if ('alreadySuppressed' in result) return output()
    // Even unexpected persisted action state cannot dispatch, reconcile or look up a PIN.
    if (synthetic && !('messages' in result)) return output()
    const scoped = { ...store, budget, signal: budget.signal }
    const preDispatchStore = hooks?.authorizePreDispatch
      ? { ...scoped, authorizePreDispatch: hooks.authorizePreDispatch }
      : scoped
    if ('stopNdr' in result && result.stopNdr) {
      const demoAllowed = ref.scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === ref.tenant
      if (delivery && (ref.scope === 'evaluator' || demoAllowed)) {
        // Suppression already committed. Bound remote work separately from the local STOP transaction.
        const deadlineMs = Math.min(Date.now() + 5000, budget.deadlineMs - 150)
        const remote = { signal: AbortSignal.any([budget.signal, AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()))]),
          deadlineMs, remainingMs: () => deadlineMs - Date.now() }
        try {
          await optOutDispatch({ ...scoped, budget: remote, signal: remote.signal }, delivery, { ...ref, ndr: result.stopNdr })
        } catch {
          // The queue and dispatch marker survive interrupted attempts.
        }
      }
      return output()
    }
    if ('deliveryAction' in result && result.deliveryAction && result.deliveryKind) {
      if (delivery && !('resolved' in result && result.resolved)) {
        try {
          await dispatchDeliveryAction(preDispatchStore, { ...ref, kind: result.deliveryKind }, result.deliveryAction, delivery)
        } catch {
          // The immutable action is recoverable before the marker and fenced afterward.
        }
      }
      budget.signal.throwIfAborted()
      return output(await deliveryActionResult(scoped, ref, result.deliveryAction) ?? undefined)
    }
    if ('lookup' in result && result.lookup) {
      const checked = await checkAddress(preDispatchStore, ref, result.lookup, address, budget)
      if ('addressAction' in checked && checked.addressAction)
        return resolveAddress(ref, checked.addressAction, budget, hooks?.authorizePreDispatch)
      return checked
    }
    if ('addressAction' in result && result.addressAction)
      return resolveAddress(ref, result.addressAction, budget, hooks?.authorizePreDispatch)
    return 'action' in result && result.action
      ? resolveAction(ref, result.action, budget, !('resolved' in result), hooks?.authorizePreDispatch)
      : result
  }
  return {
    turn,
    async start(input: z.infer<typeof startInput>, budget: TurnBudget) {
      const chat = conversations(store.pool, store.config, { signal: budget.signal, budget })
      let suppressed = false
      const ref = await chat.start(interactiveReader(tms, budget), {
        scope: 'evaluator', awb: input.awb, apiKey: input.tms_api_key,
      }, (reason, language, brand) => supportsOpening(reason) ? openingCopy(reason, language, brand) : chooseLanguage,
      () => { suppressed = true })
      if (!ref?.token) throw new ConversationError('missing', undefined, suppressed ? 'customer_suppressed' : undefined)
      return { conversation_id: ref.token, ...output(ref.greeting) }
    },
    async message(id: string, text: string, budget: TurnBudget) {
      const scoped = { ...store, budget, signal: budget.signal }
      const sessions = conversations(store.pool, store.config, scoped)
      if (isStop(text)) {
        const stop = await sessions.resumeStop(id)
        if (!stop) throw new ConversationError('missing')
        return turn(stop, text, budget)
      }
      const ref = await sessions.resume(id)
      if (ref) return turn(ref, text, budget)
      const resolved = await sessions.resumeResolved(id)
      if (!resolved) throw new ConversationError('missing')
      return turn(resolved, text, budget)
    },
  }
}
