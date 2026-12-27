import type { InterpretationClient } from './gemini.ts'
import { isStop } from './conversation-intent.ts'
import { conversationService, ConversationError } from './conversation.ts'
import { customerAuth } from './persistence/browser-customers.ts'
import type { Store } from './persistence/records.ts'
import type { AddressClient } from './tms/address.ts'
import type { TmsClient } from './tms/client.ts'
import type { DeliveryClient } from './tms/delivery-actions.ts'
import type { ReattemptClient } from './tms/reattempt.ts'

export interface DemoTurnClients {
  reattempt?: ReattemptClient
  address?: AddressClient
  delivery?: DeliveryClient
}

export type CustomerTurnOutcome =
  | { kind: 'suppressed' }
  | { kind: 'accepted'; messages: { text: string }[] }
  | { kind: 'human_required' }
  | { kind: 'conversation_changed' }
  | { kind: 'conflict' }
  | { kind: 'unauthorized' }
  | { kind: 'rate_limit'; retryAfter?: number }
  | { kind: 'timeout' }
  | { kind: 'provider' }
  | { kind: 'unavailable' }

const disabledTms: TmsClient = {
  lookupNdr: async () => ({ kind: 'unavailable' }),
}

function makeBudget(timeoutMs = 15_000) {
  const signal = AbortSignal.timeout(timeoutMs)
  const deadlineMs = Date.now() + timeoutMs
  return { signal, deadlineMs, remainingMs: () => deadlineMs - Date.now() }
}

export function createCustomerTurnAdapter(
  store: Store,
  options: { sandboxOperatorIds?: readonly string[]; interpreter?: InterpretationClient; demoDelivery?: DeliveryClient; demoClients?: DemoTurnClients; automatedCustomerTurns?: boolean } = {},
) {
  const customers = customerAuth(store, options.sandboxOperatorIds)
  const automated = options.automatedCustomerTurns === true
  const delivery = options.demoClients?.delivery ?? options.demoDelivery
  // Only the separately authorized sandbox desk may supply a restricted interpreter.
  // Automated shipment mutations are gated both by automatedCustomerTurns and server-side demoClients/demoCredential.
  const service = conversationService(
    store,
    disabledTms,
    automated ? options.demoClients?.reattempt : undefined,
    automated ? options.demoClients?.address : undefined,
    delivery,
    automated ? options.interpreter : undefined,
  )

  async function run(token: string | undefined, text: string, binding?: string): Promise<CustomerTurnOutcome> {
    const stopping = isStop(text)
    const candidate = await customers.resolveInTransaction(store.pool, token, false, binding)
    if (!candidate) return { kind: 'unauthorized' }
    if (binding && binding !== candidate.id) return { kind: 'conversation_changed' }
    const budget = makeBudget()
    const verifySession = async (db: Parameters<typeof customers.resolveInTransaction>[0]) => {
      const verified = await customers.resolveInTransaction(db, token, true, binding)
      return !!verified && verified.tenant === candidate.tenant && verified.id === candidate.id
    }
    try {
      const response = await service.turn(candidate, text, budget, {
        idempotentStop: true,
        requireHumanOwner: !automated,
        requireOpenConversation: binding !== undefined,
        beforeRowLock: async db => {
          if (!await verifySession(db)) throw new ConversationError('authentication')
        },
        authorizePreDispatch: verifySession,
      })
      if (stopping) return { kind: 'suppressed' }
      return { kind: 'accepted', messages: 'messages' in response ? response.messages : [] }
    } catch (error) {
      if (error instanceof ConversationError) {
        if (error.code === 'conflict' && error.diagnostic === 'human_ownership_required') {
          return { kind: 'human_required' }
        }
        if (error.code === 'conflict') return { kind: 'conflict' }
        if (error.code === 'missing' || error.code === 'authentication') return { kind: 'unauthorized' }
        if (error.code === 'rate_limit') return { kind: 'rate_limit', retryAfter: error.retryAfter }
        if (error.code === 'timeout') return { kind: 'timeout' }
        if (error.code === 'provider') return { kind: 'provider' }
        if (error.code === 'unavailable') return { kind: 'unavailable' }
      }
      if (error instanceof Error && (error.message === 'Tenant unavailable' || error.message === 'Conversation unavailable')) {
        return { kind: 'unauthorized' }
      }
      throw error
    }
  }

  return {
    stop: (token: string | undefined, text: string, binding?: string): Promise<CustomerTurnOutcome> =>
      isStop(text) ? run(token, text, binding) : Promise.resolve({ kind: 'unauthorized' }),
    message: run,
  }
}
