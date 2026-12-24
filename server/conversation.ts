import type { PoolClient } from 'pg'
import type { z } from 'zod'
import { slots } from '../shared/contracts.ts'
import type { proposal, startInput } from '../shared/contracts.ts'
import type { DatabaseBudget } from './db.ts'
import { loadReattempt, reattemptResult } from './persistence/actions.ts'
import { conversations, isStop } from './persistence/conversations.ts'
import { confirmProposal, loadProposal, saveProposal } from './persistence/proposals.ts'
import { locked, readConversation } from './persistence/records.ts'
import type { Ref, Store } from './persistence/records.ts'
import type { TmsClient } from './tms/client.ts'
import type { ReattemptClient, StoredReattempt } from './tms/reattempt.ts'
import { advanceReattempt } from './reattempt.ts'
import { deliveryWindow } from './window.ts'

const reason = 'CUSTOMER_NOT_REACHABLE'
const opening = "We couldn't complete your delivery. Which date and slot would you like for another attempt?"
const askDate = 'Please choose today or one of the next three days in IST, excluding Sundays.'
const askSlot = 'Which slot would you like, morning, afternoon or evening?'
type Choice = Partial<z.infer<typeof proposal>>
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
          if (result.ndr.reasonCode !== reason || result.ndr.status.toLowerCase() !== 'open')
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

// Match the entire utterance. A slot inside a refusal or an unrelated sentence is insufficient.
export function interpret(text: string, now: Date) {
  const words = text.trim().toLowerCase().replace(/[.!]$/, '').replace(/\s+/g, ' ')
  if (words.endsWith('?')) return { kind: 'unknown' } as const
  const request = words.replace(/^please /, '').replace(/,? please$/, '')
  if (/^(no|cancel|change|change it)$/.test(request)) return { kind: 'decline' } as const
  const confirmation = /^(yes|confirm)(,? |$)/.exec(request)
  const confirm = confirmation !== null
  let rest = confirm
    ? request.slice(confirmation[0].length)
    : request.replace(/^(change (?:it )?to |make it )/, '').replace(/ instead$/, '')
  if (confirm && !rest) return { kind: 'confirm', choice: {} as Choice } as const
  const choice: Choice = {}
  for (const slot of slots) {
    if (rest === slot || rest.endsWith(' ' + slot)) {
      choice.slot = slot
      rest = rest.slice(0, -slot.length).trim().replace(/ (in the|in)$/, '')
      break
    }
  }
  if (rest) {
    const days = deliveryWindow(now)
    const relative = ['today', 'tomorrow', 'day after tomorrow'].indexOf(rest)
    const offset = /^in (-?\d+) days?$/.exec(rest)
    let date: string | undefined = rest
    if (relative >= 0) date = days[relative]?.date
    if (offset) date = days[Number(offset[1])]?.date
    if (!days.some(day => day.eligible && day.date === date)) {
      if (confirm) return { kind: 'unknown' } as const
      if (offset || relative >= 0 || /^(?:\d{4}-\d{1,2}-\d{1,2}|sunday|kal)$/.test(rest))
        return { kind: 'invalid', slot: choice.slot } as const
      return { kind: 'unknown' } as const
    }
    choice.date = date
  }
  if (!choice.slot && !choice.date) return { kind: 'unknown' } as const
  return { kind: confirm ? 'confirm' : 'choice', choice } as const
}

async function answer(store: Store & { transactionClient: PoolClient }, ref: Ref, version: string, text: string, now: Date,
  dispatchEnabled = false) {
  const current = await loadProposal(store, ref)
  if (current && current.value.kind !== 'reattempt') return output()
  const previous: Choice = current?.value.kind === 'reattempt' ? current.value : {}
  const input = interpret(text, now)
  const chat = conversations(store.pool, store.config, store)
  async function reply(message: string) {
    const row = await readConversation(store.transactionClient, ref)
    if (!row || !await chat.reply(ref, row.version, message)) throw new ConversationError('conflict')
    return output(message)
  }
  const expired = previous.date && !deliveryWindow(now).some(d => d.date === previous.date && d.eligible)
  if (input.kind === 'invalid' || input.kind === 'decline' || (expired && input.kind !== 'choice')) {
    let slot = previous.slot
    if (input.kind === 'decline') slot = undefined
    if (input.kind === 'invalid' && input.slot) slot = input.slot
    const saved = await saveProposal(store, ref, { version, change: { kind: 'reattempt', slot }, replace: true })
    if (!saved) throw new ConversationError('conflict')
    return reply(askDate)
  }
  if (input.kind === 'confirm' && current?.status === 'presented') {
    const { date, slot } = input.choice
    if ((date && date !== previous.date) || (slot && slot !== previous.slot) ||
        (current.corrected && (!date || !slot))) {
      return reply(`Please confirm the current choice by saying "confirm ${previous.date} ${previous.slot}".`)
    }
    if (dispatchEnabled && ref.scope === 'evaluator') {
      const action = await confirmProposal(store, ref, { version, proposal: current.version, decision: 'confirm', shipmentReattempt: true })
      if (action) return { action }
    }
    return reply('Booking is currently unavailable. No delivery appointment has been booked.')
  }
  if (input.kind !== 'choice') {
    if (current?.status === 'presented')
      return reply(`Please confirm ${previous.date} ${previous.slot} or choose a different date or slot.`)
    return reply(previous.date ? askSlot : askDate)
  }
  const date = input.choice.date ?? (expired ? undefined : previous.date)
  const slot = input.choice.slot ?? previous.slot
  const prompt = date && slot ? `Please confirm ${date} in the ${slot} (IST).` : undefined
  const saved = await saveProposal(store, ref, {
    version, change: { kind: 'reattempt', date, slot }, replace: true, prompt,
  })
  if (!saved) throw new ConversationError('conflict')
  // saveProposal already appends the exact prompt when presenting a complete proposal.
  if (saved.presented) return output(prompt)
  return reply(date && !slot ? askSlot : askDate)
}

function matchesConfirmation(text: string, target: StoredReattempt, now: Date) {
  const decision = interpret(text, text.includes(target.date) ? new Date(target.date + 'T12:00:00+05:30') : now)
  return decision.kind === 'confirm' && (!decision.choice.date || decision.choice.date === target.date)
    && (!decision.choice.slot || decision.choice.slot === target.slot)
}

function statusRequest(text: string) {
  return /^booking status[.!?]?$/i.test(text.trim())
}

export function conversationService(store: Store, tms: TmsClient, client?: ReattemptClient) {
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

  async function turn(ref: Ref, text: string, budget: TurnBudget) {
    const sessions = conversations(store.pool, store.config, { budget })
    const before = await sessions.load(ref)
    if (!before) throw new ConversationError('missing')
    const result = await locked({ ...store, signal: budget.signal, budget }, ref, async (db, row) => {
      if (!row.authorized || row.suppressed) throw new ConversationError('missing')
      const scoped = { ...store, transactionClient: db, signal: budget.signal, budget }
      const chat = conversations(store.pool, store.config, scoped)
      const now = store.businessClock?.() ?? row.databaseTime
      if (isStop(text)) {
        if (row.closed && row.closeReason !== 'resolved') throw new ConversationError('missing')
        await chat.inbound(ref, text)
        return output()
      }
      const existing = await loadReattempt(scoped, ref)
      const duplicate = existing && (statusRequest(text) || matchesConfirmation(text, existing.target, now))
      if (row.closed) {
        if (row.closeReason === 'resolved' && duplicate) return { action: existing.id }
        throw new ConversationError('missing')
      }
      if (row.owner !== 'human' && duplicate) {
        await chat.inbound(ref, text, undefined, { pendingIntent: 'unrelated' })
        return { action: existing.id }
      }
      if (existing && (row.state === 'action_pending' || row.state === 'needs_review')) {
        await chat.inbound(ref, text)
        return output()
      }
      if (row.version !== before.version && !isStop(text))
        throw new ConversationError('conflict')
      const result = await chat.inbound(ref, text)
      if (!result.accepted) throw new ConversationError('missing')
      if (result.suppressed || row.owner === 'human' || row.reasonCode !== reason ||
          row.state === 'action_pending' || row.state === 'needs_review') return output()
      const updated = await readConversation(db, ref)
      if (!updated?.authorized) throw new ConversationError('missing')
      return answer(scoped, ref, updated.version, text, store.businessClock?.() ?? updated.databaseTime, client?.dispatchEnabled)
    })
    return 'action' in result && result.action ? resolveAction(ref, result.action, budget, true) : result
  }
  return {
    turn,
    async start(input: z.infer<typeof startInput>, budget: TurnBudget) {
      const chat = conversations(store.pool, store.config, { signal: budget.signal, budget })
      const ref = await chat.start(interactiveReader(tms, budget), {
        scope: 'evaluator', awb: input.awb, apiKey: input.tms_api_key,
      }, opening)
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
      if (isStop(text)) {
        await sessions.inbound(resolved, text)
        return output()
      }
      const action = await loadReattempt(scoped, resolved)
      if (!action || !(statusRequest(text) || matchesConfirmation(text, action.target, store.businessClock?.() ?? new Date())))
        throw new ConversationError('missing')
      return resolveAction(resolved, action.id, budget, false)
    },
  }
}
