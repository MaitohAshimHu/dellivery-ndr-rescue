import { collectAddress, checkAddress, dispatchAddress } from './address-turn.ts'
import { matchesConfirmation } from './address.ts'
import type { AddressClient } from './tms/address.ts'
import type { PoolClient } from 'pg'
import type { z } from 'zod'
import type { startInput } from '../shared/contracts.ts'
import { chooseLanguage, openingCopy, responseCopy } from './conversation-copy.ts'
import { interpret, isStop, responseLanguage } from './conversation-intent.ts'
import type { Choice, Intent, Language } from './conversation-intent.ts'
import type { DatabaseBudget } from './db.ts'
import { allowsReattempt, supportsOpening } from './ndr-policy.ts'
import { addressResult, currentAddress, loadReattempt, reattemptResult } from './persistence/actions.ts'
import { conversations } from './persistence/conversations.ts'
import { confirmProposal, loadProposal, saveProposal } from './persistence/proposals.ts'
import { close, invalidateProposal, locked, readConversation } from './persistence/records.ts'
import type { Ref, Store } from './persistence/records.ts'
import type { TmsClient } from './tms/client.ts'
import type { ReattemptClient, StoredReattempt } from './tms/reattempt.ts'
import { advanceReattempt } from './reattempt.ts'
import { deliveryWindow } from './window.ts'

export { interpret } from './conversation-intent.ts'

export type TurnBudget = DatabaseBudget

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

async function answer(store: Store & { transactionClient: PoolClient }, ref: Ref, version: string,
  reason: string, input: Intent, language: Language | undefined, now: Date, dispatchEnabled = false) {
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
  const guidance = supportsOpening(reason) ? openingCopy(reason, language ?? 'en') : copy.restricted
  switch (input.kind) {
    case 'abuse': {
      const response = await reply(copy.abuse)
      const row = await readConversation(store.transactionClient, ref)
      if (!row) throw new ConversationError('conflict')
      await close(store.transactionClient, store.config, row, 'closed')
      return response
    }
    case 'address': case 'prepaid': case 'refusal': case 'dispute': case 'phone': case 'accept':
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
  if (!allowsReattempt(reason)) return reply(language ? guidance : chooseLanguage)
  // Commit 10 leaves other proposal types for their own flows.
  if (current && current.value.kind !== 'reattempt') return output()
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
    if (dispatchEnabled && ref.scope === 'evaluator') {
      const action = await confirmProposal(store, ref, { version, proposal: current.version, decision: 'confirm', shipmentReattempt: true })
      if (action) return { action }
    }
    return reply(copy.unavailable)
  }
  // An affirmative with a first appointment can present it, but cannot consume it.
  if (input.kind !== 'choice' && (input.kind !== 'confirm' || !input.choice.date && !input.choice.slot)) {
    if (current?.status === 'presented' && previous.date && previous.slot)
      return reply(copy.reminder(previous.date, previous.slot))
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

export function conversationService(store: Store, tms: TmsClient, client?: ReattemptClient, address?: AddressClient) {
  async function resolveAction(ref: Ref, action: string, budget: TurnBudget, advance: boolean) {
    const scoped = { ...store, budget, signal: budget.signal }
    if (client && advance) {
      try {
        await advanceReattempt(scoped, ref, action, client, budget)
      } catch {
        // A marked action survives transport, finalization and ambiguous commit failures.
      }
    }
    budget.signal.throwIfAborted()
    return output(await reattemptResult(scoped, ref, action) ?? undefined)
  }

  async function resolveAddress(ref: Ref, action: string, budget: TurnBudget) {
    const scoped = { ...store, budget, signal: budget.signal }
    try {
      await dispatchAddress(scoped, ref, action, address, budget)
    } catch {
      // A committed marker still fences any later attempt after a failed evidence read.
    }
    budget.signal.throwIfAborted()
    return output(await addressResult(scoped, ref, action) ?? undefined)
  }

  async function turn(ref: Ref, text: string, budget: TurnBudget) {
    const sessions = conversations(store.pool, store.config, { budget })
    const before = await sessions.load(ref)
    if (!before) throw new ConversationError('missing')
    const result = await locked({ ...store, signal: budget.signal, budget }, ref, async (db, row) => {
      if (!row.authorized || row.suppressed) throw new ConversationError('missing')
      const scoped = { ...store, transactionClient: db, signal: budget.signal, budget }
      const chat = conversations(store.pool, store.config, scoped)
      if (isStop(text)) {
        if (row.closed && row.closeReason !== 'resolved') throw new ConversationError('missing')
        await chat.inbound(ref, text)
        return output()
      }
      if (row.reasonCode === 'ADDRESS_ISSUE' && !row.closed) {
        if (row.version !== before.version) throw new ConversationError('conflict')
        if (!text.trim()) return output()
      }
      const now = store.businessClock?.() ?? row.databaseTime
      const existing = await loadReattempt(scoped, ref)
      const input = interpret(text, now, existing?.target.date)
      const language = responseLanguage(text, input, row.language)
      if (row.reasonCode === 'ADDRESS_ISSUE' && row.proposal && row.owner === 'bot' &&
        (matchesConfirmation(text, row.proposal) || (row.closeReason === 'resolved' && (input.kind === 'confirm' || input.kind === 'status')))) {
        const item = await currentAddress(db, row)
        if (item) {
          if (!row.closed) await chat.inbound(ref, text, language, { pendingIntent: 'unrelated' })
          return { addressAction: item.id }
        }
      }
      const duplicate = existing && isRepeat(input, existing.target)
      if (row.closed) {
        if (row.closeReason === 'resolved' && duplicate) return { action: existing.id, resolved: true }
        throw new ConversationError('missing')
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
      const preserveAddress = row.reasonCode === 'ADDRESS_ISSUE' && input.kind === 'choose_language'
      const result = await chat.inbound(ref, text, language, preserveAddress ? { pendingIntent: 'unrelated' } : {})
      if (!result.accepted) throw new ConversationError('missing')
      if (result.suppressed || row.owner === 'human' || row.state === 'action_pending' ||
        row.state === 'needs_review' || row.ndrStatus?.toLowerCase() !== 'open') return output()
      const updated = await readConversation(db, ref)
      if (!updated?.authorized) throw new ConversationError('missing')
      if (updated.reasonCode === 'ADDRESS_ISSUE' &&
        ['address', 'unknown', 'confirm', 'ack', 'status', 'choose_language', 'invalid'].includes(input.kind))
        return collectAddress(scoped, updated, text, input, !!address?.write)
      return answer(scoped, ref, updated.version, updated.reasonCode, input, language,
        store.businessClock?.() ?? updated.databaseTime, client?.dispatchEnabled)
    })
    const scoped = { ...store, budget, signal: budget.signal }
    if ('lookup' in result && result.lookup) {
      const checked = await checkAddress(scoped, ref, result.lookup, address, budget)
      if ('addressAction' in checked && checked.addressAction)
        return resolveAddress(ref, checked.addressAction, budget)
      return checked
    }
    if ('addressAction' in result && result.addressAction)
      return resolveAddress(ref, result.addressAction, budget)
    return 'action' in result && result.action ? resolveAction(ref, result.action, budget, !('resolved' in result)) : result
  }
  return {
    turn,
    async start(input: z.infer<typeof startInput>, budget: TurnBudget) {
      const chat = conversations(store.pool, store.config, { signal: budget.signal, budget })
      const ref = await chat.start(interactiveReader(tms, budget), {
        scope: 'evaluator', awb: input.awb, apiKey: input.tms_api_key,
      }, (reason, language) => supportsOpening(reason) ? openingCopy(reason, language) : chooseLanguage)
      if (!ref?.token) throw new ConversationError('missing')
      return { conversation_id: ref.token, ...output(ref.greeting) }
    },
    async message(id: string, text: string, budget: TurnBudget) {
      const scoped = { ...store, budget, signal: budget.signal }
      const sessions = conversations(store.pool, store.config, scoped)
      const ref = await sessions.resume(id)
      if (ref) return turn(ref, text, budget)
      const resolved = await sessions.resumeResolved(id)
      if (!resolved) throw new ConversationError('missing')
      return turn(resolved, text, budget)
    },
  }
}
