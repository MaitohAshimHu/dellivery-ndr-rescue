import { z } from 'zod'

export const slots = ['morning', 'afternoon', 'evening'] as const
export const proposal = z.strictObject({
  date: z.iso.date(),
  slot: z.enum(slots),
})

// Locked to the brief. The route adapter validates transport-specific bounds.
export const startInput = z.strictObject({
  awb: z.string().min(1).max(128).refine(value => value === value.trim()),
  tms_api_key: z.string().min(1).max(4096),
})
export const messageInput = z.strictObject({ text: z.string().max(8192).trim().min(1) })
export const turnOutput = z.strictObject({ messages: z.array(messageInput) })
export const startOutput = turnOutput.extend({ conversation_id: z.string().min(1) })
