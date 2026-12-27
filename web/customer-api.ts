import { browserRequest } from './public-demo.ts'
import {
  customerConversationHeader,
  customerExchangeResponseSchema,
  customerHistorySchema,
  customerTurnResponseSchema,
  type CustomerHistory,
} from '../shared/customer.ts'

export type CustomerApiErrorKind =
  | 'unauthorized'
  | 'invalid_grant'
  | 'conversation_changed'
  | 'human_ownership_required'
  | 'conflict'
  | 'origin_denied'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large'
  | 'rate_limit'
  | 'provider'
  | 'timeout'
  | 'unavailable'
  | 'network'
  | 'malformed'
  | 'aborted'

export class CustomerApiError extends Error {
  readonly kind: CustomerApiErrorKind
  readonly status: number
  readonly code: string
  readonly retryAfterSeconds?: number

  constructor(kind: CustomerApiErrorKind, status: number, code: string, retryAfterSeconds?: number) {
    super(code)
    this.kind = kind
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export function parseRetryAfterSeconds(header: string | null, nowMs = Date.now()): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (!trimmed) return undefined
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed)
    return Number.isFinite(value) ? Math.min(86_400, value) : undefined
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isFinite(dateMs)) return undefined
  const diffSec = Math.ceil((dateMs - nowMs) / 1000)
  return Math.min(86_400, Math.max(0, diffSec))
}

function classifyErrorStatus(status: number, code: string, retryAfterSeconds?: number): CustomerApiError {
  if (status === 401) {
    return new CustomerApiError(code === 'invalid_grant' ? 'invalid_grant' : 'unauthorized', 401, code)
  }
  if (status === 403) {
    return new CustomerApiError(code === 'origin_denied' ? 'origin_denied' : 'forbidden', 403, code)
  }
  if (status === 409) {
    const kind: CustomerApiErrorKind =
      code === 'conversation_changed'
        ? 'conversation_changed'
        : code === 'human_ownership_required'
          ? 'human_ownership_required'
          : 'conflict'
    return new CustomerApiError(kind, 409, code)
  }
  if (status === 413) return new CustomerApiError('too_large', 413, code)
  if (status === 400 || status === 415) return new CustomerApiError('invalid_input', status, code)
  if (status === 429) return new CustomerApiError('rate_limit', 429, code, retryAfterSeconds)
  if (status === 502) return new CustomerApiError('provider', 502, code)
  if (status === 504) return new CustomerApiError('timeout', 504, code)
  return new CustomerApiError('unavailable', status, code)
}

async function fetchCustomer(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await browserRequest(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
  } catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new CustomerApiError('aborted', 0, 'aborted')
    }
    throw new CustomerApiError('network', 0, 'network')
  }
}

async function readError(response: Response): Promise<CustomerApiError> {
  let code = 'request_failed'
  try {
    const payload = await response.json() as unknown
    if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') {
      code = payload.error
    }
  } catch {
    // Non-JSON proxy or gateway errors keep the HTTP status classification.
  }
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'))
  return classifyErrorStatus(response.status, code, retryAfterSeconds)
}

function bindingHeaders(binding?: string, json = false): Record<string, string> {
  const headers: Record<string, string> = {}
  if (json) headers['Content-Type'] = 'application/json'
  if (binding !== undefined) headers[customerConversationHeader] = binding
  return headers
}

export async function exchangeCustomerGrant(grant: string, signal?: AbortSignal): Promise<{ conversation_id: string }> {
  const response = await fetchCustomer('/api/customer/auth/exchange', {
    method: 'POST',
    headers: bindingHeaders(undefined, true),
    body: JSON.stringify({ grant }),
    signal,
  })
  if (!response.ok) throw await readError(response)
  if (response.status !== 200) throw new CustomerApiError('malformed', response.status, 'malformed')
  const json = await response.json().catch(() => null)
  const parsed = customerExchangeResponseSchema.safeParse(json)
  if (!parsed.success) throw new CustomerApiError('malformed', response.status, 'malformed')
  return parsed.data
}

export async function getCustomerHistory(
  options: { binding?: string; after_seq?: string; before_seq?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<CustomerHistory> {
  if ((options.after_seq || options.before_seq) && !options.binding) {
    throw new CustomerApiError('invalid_input', 400, 'binding_required')
  }
  const params = new URLSearchParams()
  if (options.after_seq) params.set('after_seq', options.after_seq)
  if (options.before_seq) params.set('before_seq', options.before_seq)
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  const qs = params.toString()
  const response = await fetchCustomer(`/api/customer/messages${qs ? '?' + qs : ''}`, {
    method: 'GET',
    headers: bindingHeaders(options.binding),
    signal,
  })
  if (!response.ok) throw await readError(response)
  if (response.status !== 200) throw new CustomerApiError('malformed', response.status, 'malformed')
  const json = await response.json().catch(() => null)
  const parsed = customerHistorySchema.safeParse(json)
  if (!parsed.success) throw new CustomerApiError('malformed', response.status, 'malformed')
  if (options.binding && parsed.data.conversation_id !== options.binding.toLowerCase()) {
    throw new CustomerApiError('conversation_changed', 409, 'conversation_changed')
  }
  return parsed.data
}

export async function sendCustomerMessage(
  binding: string,
  text: string,
  signal?: AbortSignal,
): Promise<{ status: 200 | 204; messages: { text: string }[] }> {
  if (!binding) throw new CustomerApiError('invalid_input', 400, 'binding_required')
  const response = await fetchCustomer('/api/customer/messages', {
    method: 'POST',
    headers: bindingHeaders(binding, true),
    body: JSON.stringify({ text }),
    signal,
  })
  if (response.status === 204) return { status: 204, messages: [] }
  if (!response.ok) throw await readError(response)
  if (response.status !== 200) throw new CustomerApiError('malformed', response.status, 'malformed')
  const json = await response.json().catch(() => null)
  const parsed = customerTurnResponseSchema.safeParse(json)
  if (!parsed.success) throw new CustomerApiError('malformed', response.status, 'malformed')
  return { status: 200, messages: parsed.data.messages }
}

export async function sendCustomerStop(
  binding: string,
  text = 'STOP',
  signal?: AbortSignal,
): Promise<void> {
  if (!binding) throw new CustomerApiError('invalid_input', 400, 'binding_required')
  const response = await fetchCustomer('/api/customer/stop', {
    method: 'POST',
    headers: bindingHeaders(binding, true),
    body: JSON.stringify({ text }),
    signal,
  })
  if (response.status === 204) return
  if (!response.ok) throw await readError(response)
  throw new CustomerApiError('malformed', response.status, 'malformed')
}

export async function logoutCustomer(
  binding?: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchCustomer('/api/customer/auth/logout', {
    method: 'POST',
    headers: bindingHeaders(binding, true),
    body: '{}',
    signal,
  })
  if (response.status === 204) return
  if (!response.ok) throw await readError(response)
  throw new CustomerApiError('malformed', response.status, 'malformed')
}
