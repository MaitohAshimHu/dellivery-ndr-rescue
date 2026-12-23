import type { PoolClient } from 'pg'
import type { z } from 'zod'
import { slots } from '../shared/contracts.ts'
import type { proposal, startInput } from '../shared/contracts.ts'
import { conversations, isStop } from './persistence/conversations.ts'
import { loadProposal, saveProposal } from './persistence/proposals.ts'
import { locked, readConversation } from './persistence/records.ts'
import type { Ref, Store } from './persistence/records.ts'
import type { TmsClient } from './tms/client.ts'
import { deliveryWindow } from './window.ts'

const reason = 'CUSTOMER_NOT_REACHABLE'
const opening = "We couldn't complete your delivery. Which date and slot would you like for another attempt?"
const askDate = 'Please choose today or one of the next three days in IST, excluding Sundays.'
const askSlot = 'Which slot would you like, morning, afternoon or evening?'
type Choice = Partial<z.infer<typeof proposal>>
export interface TurnBudget {
  signal: AbortSignal
  deadlineMs: number
}

type Failure = 'missing' | 'conflict' | 'authentication' | 'rate_limit' | 'timeout' | 'provider' | 'unavailable'

export class ConversationError extends Error {
  readonly code: Failure
  readonly retryAfter?: number

  constructor(publicCode: Failure, retryAfter?: number) {
    super(publicCode)
    this.code = publicCode
    this.retryAfter = retryAfter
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
        case 'rate_limit': throw new ConversationError('rate_limit', result.retryAfterSeconds)
        case 'cancelled':
        case 'timeout': throw new ConversationError('timeout')
        case 'malformed_response':
        case 'awb_mismatch':
        case 'request_rejected': throw new ConversationError('provider')
        default: throw new ConversationError('unavailable')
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

async function answer(store: Store & { transactionClient: PoolClient }, ref: Ref, version: string, text: string, now: Date) {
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
    // Until dispatch and reconciliation exist, leave the proposal unconsumed.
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

export function conversationService(store: Store, tms: TmsClient) {
  const sessions = conversations(store.pool, store.config)
  async function turn(ref: Ref, text: string, budget: TurnBudget) {
    const before = await sessions.load(ref)
    if (!before) throw new ConversationError('missing')
    return locked({ ...store, signal: budget.signal }, ref, async (client, row) => {
      if (!row.authorized || row.closed || row.suppressed) throw new ConversationError('missing')
      const scoped = { ...store, transactionClient: client, signal: budget.signal }
      const chat = conversations(store.pool, store.config, scoped)
      if (row.version !== before.version && !isStop(text))
        throw new ConversationError('conflict')
      const result = await chat.inbound(ref, text)
      if (!result.accepted) throw new ConversationError('missing')
      if (result.suppressed || row.owner === 'human' || row.reasonCode !== reason ||
          row.state === 'action_pending' || row.state === 'needs_review') return output()
      const updated = await readConversation(client, ref)
      if (!updated?.authorized) throw new ConversationError('missing')
      return answer(scoped, ref, updated.version, text, store.businessClock?.() ?? updated.databaseTime)
    })
  }
  return {
    turn,
    async start(input: z.infer<typeof startInput>, budget: TurnBudget) {
      const chat = conversations(store.pool, store.config, { signal: budget.signal })
      const ref = await chat.start(interactiveReader(tms, budget), {
        scope: 'evaluator', awb: input.awb, apiKey: input.tms_api_key,
      }, opening)
      if (!ref?.token) throw new ConversationError('missing')
      return { conversation_id: ref.token, ...output(ref.greeting) }
    },
    async message(id: string, text: string, budget: TurnBudget) {
      const ref = await sessions.resume(id)
      if (!ref) throw new ConversationError('missing')
      return turn(ref, text, budget)
    },
  }
}
