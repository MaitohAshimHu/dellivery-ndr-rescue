import { z } from 'zod'
import { opsLanguages, seqPattern, uuidPattern, type OpsLanguage } from './ops.ts'

export const customerConversationHeader = 'X-Customer-Conversation'
export const customerGrantPattern = /^[A-Za-z0-9_-]{43}$/
export const customerMessageMaxLength = 2000
export const customerJsonMaxBytes = 4096
export const defaultCustomerMessagesLimit = 50
export const maxCustomerMessagesLimit = 100
export const customerForbiddenCharPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/

const maxPgBigint = 9223372036854775807n
const customerSeqSchema = z.string().refine(value => seqPattern.test(value) && BigInt(value) <= maxPgBigint)

export const customerMessageSchema = z.strictObject({
  sequence: customerSeqSchema,
  sender: z.enum(['customer', 'assistant', 'human']),
  created_at: z.string().refine(value => !Number.isNaN(Date.parse(value))),
  text: z.string().nullable(),
  retention: z.enum(['available', 'expired', 'unavailable']),
}).refine(msg => msg.retention === 'available' ? msg.text !== null : msg.text === null)

export const customerHistorySchema = z.strictObject({
  conversation_id: z.string().regex(uuidPattern).transform(value => value.toLowerCase()),
  shipment: z.strictObject({ awb: z.string().min(1).max(128) }),
  language: z.enum(opsLanguages).nullable(),
  state: z.enum(['open', 'awaiting_confirmation', 'processing', 'closed']),
  support: z.enum(['automated', 'waiting', 'human', 'unavailable']).nullable(),
  can_send: z.boolean(),
  messages: z.array(customerMessageSchema),
  has_older: z.boolean(),
  has_more: z.boolean(),
  oldest_seq: customerSeqSchema.nullable(),
  newest_seq: customerSeqSchema.nullable(),
}).refine(page => {
  if (page.messages.length === 0) return page.oldest_seq === null && page.newest_seq === null
  return page.oldest_seq === page.messages[0]!.sequence && page.newest_seq === page.messages.at(-1)!.sequence
})

export const customerExchangeResponseSchema = z.strictObject({
  conversation_id: z.string().regex(uuidPattern).transform(value => value.toLowerCase()),
})

export const customerTurnResponseSchema = z.strictObject({
  messages: z.array(z.strictObject({ text: z.string() })),
})

export type CustomerMessage = {
  sequence: string
  sender: 'customer' | 'assistant' | 'human'
  created_at: string
  text: string | null
  retention: 'available' | 'expired' | 'unavailable'
}

export type CustomerHistory = {
  conversation_id: string
  shipment: { awb: string }
  language: OpsLanguage | null
  state: 'open' | 'awaiting_confirmation' | 'processing' | 'closed'
  support: 'automated' | 'waiting' | 'human' | 'unavailable' | null
  can_send: boolean
  messages: CustomerMessage[]
  has_older: boolean
  has_more: boolean
  oldest_seq: string | null
  newest_seq: string | null
}
