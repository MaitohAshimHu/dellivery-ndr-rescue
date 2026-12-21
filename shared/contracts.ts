import { z } from 'zod'

export const slots = ['morning', 'afternoon', 'evening'] as const
export const proposal = z.strictObject({
  date: z.iso.date(),
  slot: z.enum(slots),
})

// Locked to the brief. These contract fixtures do not enable the evaluation API.
export const startInput = z.strictObject({
  awb: z.string().trim().min(1),
  tms_api_key: z.string().min(1),
})
export const messageInput = z.strictObject({ text: z.string().trim().min(1) })
export const turnOutput = z.strictObject({ messages: z.array(messageInput) })
export const startOutput = turnOutput.extend({ conversation_id: z.string().min(1) })
