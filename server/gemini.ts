import { z } from 'zod'
import { remainingMs, type DatabaseBudget } from './db.ts'
import {
  clarificationOutput, permitsClarification, schedulingHint, type Clarification, type SchedulingHint,
} from './interpretation-input.ts'
import { retryAfterSeconds } from './tms/request-values.ts'

const model = 'gemini-3.5-flash-lite'
const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent'
const instruction = 'Choose a clarification topic for a delivery scheduling question. ' +
  'Relative day offsets are counted from today. An ambiguous_day cue leaves the date unclear. ' +
  'Prefer the date for ambiguous dates or day alternatives, and the slot for slot alternatives with a clear date. ' +
  'For tentative input, ask about the tentative date or slot. If neither is clear, return none. ' +
  'Return only the topic field. Never choose an appointment or infer a shipment action.'
const responseSchema = {
  type: 'object', properties: { topic: { type: 'string', enum: clarificationOutput.shape.topic.options } },
  required: ['topic'], additionalProperties: false,
}
const singleTopicField = /^\s*\{\s*"topic"\s*:\s*"[^"\\]*"\s*\}\s*$/u
const maxBytes = 16 * 1024
const maxInferenceMs = 2500
const turnReserveMs = 1500
const minute = 60_000
const day = 24 * 60 * minute

const tokenCount = z.number().int().min(0).max(10_000_000).catch(0).default(0)
const usageSchema = z.object({
  promptTokenCount: tokenCount, candidatesTokenCount: tokenCount, totalTokenCount: tokenCount,
})
const envelope = z.object({
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  candidates: z.array(z.object({
    finishReason: z.string(),
    content: z.object({
      parts: z.tuple([z.strictObject({ text: z.string(), thought: z.literal(false).optional(),
        thoughtSignature: z.string().optional() })]),
    }).optional(),
  })).optional(),
  usageMetadata: z.unknown().optional(),
})

type Outcome = 'suggested' | 'no_suggestion' | 'conflicting' | 'invalid_input' | 'invalid_output' | 'blocked' |
  'truncated' | 'unavailable' | 'authentication' | 'model_unavailable' | 'provider_error' | 'quota' | 'local_limit' |
  'cancelled' | 'timeout' | 'turn_budget'
type Result = { outcome: Exclude<Outcome, 'suggested'> } | { outcome: 'suggested'; topic: Clarification }
export interface InterpretationClient {
  suggest(hint: SchedulingHint, budget: DatabaseBudget): Promise<Clarification | undefined>
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

async function readBoundedJson(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) return
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const bytes = new Uint8Array(maxBytes)
    let used = 0
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (signal.aborted) return
      if (done) return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)))
      if (used + value.byteLength > bytes.length) return
      bytes.set(value, used)
      used += value.byteLength
    }
  } catch {
    return
  } finally {
    cancel()
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function requestBody(hint: SchedulingHint) {
  return JSON.stringify({
    systemInstruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(hint) }] }],
    generationConfig: {
      candidateCount: 1, maxOutputTokens: 128, thinkingConfig: { thinkingLevel: 'MINIMAL' },
      responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: responseSchema } },
    },
  })
}

export function createGeminiInterpreter(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch) {
  const key = env.GEMINI_API_KEY
  if (env.GEMINI_ENABLED !== 'true' || (env.GEMINI_MODEL ?? model) !== model ||
    !key || !/^[A-Za-z0-9._-]{16,256}$/u.test(key)) return
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': key }
  const admissions: number[] = []
  let inFlight = 0
  let cooldownUntil = 0
  let attempts = 0
  let latencyMs = 0
  let maxLatencyMs = 0
  const outcomes: Partial<Record<Outcome, number>> = {}
  const tokens = { prompt: 0, candidate: 0, total: 0, reports: 0 }

  function record(result: Result) {
    outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1
    return result.outcome === 'suggested' ? result.topic : undefined
  }

  function httpFailure(response: Response): Result {
    void response.body?.cancel().catch(() => {})
    const { status } = response
    if (response.redirected || (status >= 300 && status < 400)) return { outcome: 'provider_error' }
    // An extreme provider interval must not sideline assistance for the life of the process.
    const delay = status === 429 ? Math.min(day, Math.max(1000, (retryAfterSeconds(response.headers.get('Retry-After')) ?? 30) * 1000))
      : status === 401 || status === 403 || status === 404 ? minute : status >= 500 ? 5000 : 0
    cooldownUntil = Math.max(cooldownUntil, Date.now() + delay)
    if (status === 429) return { outcome: 'quota' }
    if (status === 401 || status === 403) return { outcome: 'authentication' }
    if (status === 404) return { outcome: 'model_unavailable' }
    return { outcome: status >= 500 ? 'unavailable' : 'provider_error' }
  }

  async function fetchSuggestion(hint: SchedulingHint, signal: AbortSignal): Promise<Result> {
    try {
      const response = await request(endpoint, { method: 'POST', headers, redirect: 'error', signal, body: requestBody(hint) })
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {})
        return { outcome: 'cancelled' }
      }
      if (response.status !== 200 || response.redirected) return httpFailure(response)
      const parsed = envelope.safeParse(await readBoundedJson(response, signal))
      if (!parsed.success) return { outcome: 'invalid_output' }
      const { candidates, promptFeedback, usageMetadata } = parsed.data
      const usage = usageSchema.safeParse(usageMetadata)
      if (usage.success) {
        tokens.reports++
        tokens.prompt += usage.data.promptTokenCount
        tokens.candidate += usage.data.candidatesTokenCount
        tokens.total += usage.data.totalTokenCount
      }
      if (promptFeedback?.blockReason && promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') return { outcome: 'blocked' }
      if (candidates?.length !== 1) return { outcome: 'invalid_output' }
      const candidate = candidates[0]!
      if (candidate.finishReason === 'MAX_TOKENS') return { outcome: 'truncated' }
      if (candidate.finishReason !== 'STOP') return { outcome: 'blocked' }
      const part = candidate.content?.parts[0]
      // JSON.parse alone silently takes the last value of duplicate keys.
      const suggestion = clarificationOutput.safeParse(part && singleTopicField.test(part.text) ? parseJson(part.text) : undefined)
      if (!suggestion.success) return { outcome: 'invalid_output' }
      const { topic } = suggestion.data
      if (topic === 'none') return { outcome: 'no_suggestion' }
      return permitsClarification(hint, topic) ? { outcome: 'suggested', topic } : { outcome: 'conflicting' }
    } catch {
      return { outcome: 'unavailable' }
    }
  }

  async function suggest(input: SchedulingHint, budget: DatabaseBudget) {
    if (budget.signal.aborted) return record({ outcome: 'cancelled' })
    const now = Date.now()
    const timeout = Math.min(maxInferenceMs, Math.min(remainingMs(budget), budget.deadlineMs - now) - turnReserveMs)
    if (timeout < 400) return record({ outcome: 'turn_budget' })
    const hint = schedulingHint.safeParse(input)
    if (!hint.success) return record({ outcome: 'invalid_input' })
    while (admissions[0] !== undefined && admissions[0] <= now - day) admissions.shift()
    if (inFlight >= 2 || now < cooldownUntil || admissions.length >= 120 ||
      admissions.filter(time => time > now - minute).length >= 10) return record({ outcome: 'local_limit' })
    admissions.push(now)
    attempts++
    inFlight++
    const started = performance.now()
    const controller = new AbortController()
    let finish!: (result: Result) => void
    const deadline = new Promise<Result>(resolve => { finish = resolve })
    function stop(outcome: 'cancelled' | 'timeout') {
      finish({ outcome })
      controller.abort()
    }
    const cancel = () => stop('cancelled')
    const timer = setTimeout(() => stop('timeout'), timeout)
    budget.signal.addEventListener('abort', cancel, { once: true })
    // A caller can fall back immediately on timeout. Keep the slot until the transport settles.
    const pending = fetchSuggestion(hint.data, controller.signal).finally(() => { inFlight-- })
    try {
      return record(await Promise.race([pending, deadline]))
    } finally {
      clearTimeout(timer)
      budget.signal.removeEventListener('abort', cancel)
      const elapsed = Math.round(performance.now() - started)
      latencyMs += elapsed
      maxLatencyMs = Math.max(maxLatencyMs, elapsed)
    }
  }

  return { suggest, stats: () => ({ attempts, latencyMs, maxLatencyMs, outcomes: { ...outcomes }, tokens: { ...tokens } }) }
}

// Evaluator and opted-in connected chat share a single process quota.
let sharedInterpreter: ReturnType<typeof createGeminiInterpreter>
export function defaultInterpreter() {
  return sharedInterpreter ??= createGeminiInterpreter()
}
