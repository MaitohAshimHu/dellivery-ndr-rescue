import { browserRequest } from './public-demo.ts'
import { opsMetricsResponseSchema, type OpsMetricsResponse } from '../shared/ops.ts'
import type {
  OpsConversationDetail,
  OpsLanguage,
  OpsListResponse,
  OpsMessageItem,
  OpsMessagesResponse,
  OpsOwnerFilter,
  OpsQueue,
  OpsReason,
  OpsSessionInfo,
  OpsState,
  OpsTemplateId,
  OpsTimelineResponse,
} from '../shared/ops.ts'

export type ApiErrorKind =
  | 'unauthorized'
  | 'invalid_credentials'
  | 'rate_limited'
  | 'origin_denied'
  | 'forbidden'
  | 'missing'
  | 'conflict'
  | 'policy_rejected'
  | 'invalid_input'
  | 'unavailable'
  | 'network'
  | 'aborted'

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number
  readonly code: string
  readonly reason?: string
  readonly retryAfterSeconds?: number

  constructor(kind: ApiErrorKind, status: number, code: string, reason?: string, retryAfterSeconds?: number) {
    super(code)
    this.kind = kind
    this.status = status
    this.code = code
    this.reason = reason
    this.retryAfterSeconds = retryAfterSeconds
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await browserRequest(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new ApiError('aborted', 0, 'aborted')
    }
    throw new ApiError('network', 0, 'network')
  }

  if (response.status === 204) return undefined as T

  let payload: Record<string, unknown> | null = null
  try {
    payload = await response.json() as Record<string, unknown>
  } catch {
    payload = null
  }

  if (response.ok) return payload as T

  const code = typeof payload?.error === 'string' ? payload.error : 'request_failed'
  const reason = typeof payload?.reason === 'string' ? payload.reason : undefined
  const retryHeader = response.headers.get('Retry-After')
  const retryAfter = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : undefined

  if (response.status === 401) {
    throw new ApiError(code === 'invalid_credentials' ? 'invalid_credentials' : 'unauthorized', 401, code, reason)
  }
  if (response.status === 429) {
    throw new ApiError('rate_limited', 429, code, reason, retryAfter)
  }
  if (response.status === 403) {
    throw new ApiError(code === 'origin_denied' ? 'origin_denied' : 'forbidden', 403, code, reason)
  }
  if (response.status === 404) throw new ApiError('missing', 404, code, reason)
  if (response.status === 409) throw new ApiError('conflict', 409, code, reason ?? code)
  if (response.status === 422 && code === 'policy_rejected') {
    throw new ApiError('policy_rejected', 422, code, reason)
  }
  if (response.status === 400 || response.status === 413 || response.status === 415) {
    throw new ApiError('invalid_input', response.status, code, reason)
  }
  throw new ApiError('unavailable', response.status, code, reason)
}

export function getSession(signal?: AbortSignal) {
  return requestJson<OpsSessionInfo>('/api/ops/auth/session', { signal })
}

// Channel access is optional, including in contexts that expose the API but
// deny individual operations. Only server responses determine authentication.
function optionalChannelOperation<T>(operation: () => T): T | undefined {
  try {
    return operation()
  } catch {
    return undefined
  }
}

function openSessionChannel() {
  return optionalChannelOperation(() => typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel('ops-session'))
}

function notifySessionChange() {
  const channel = openSessionChannel()
  if (!channel) return
  optionalChannelOperation(() => channel.postMessage('changed'))
  optionalChannelOperation(() => channel.close())
}

export function watchOperatorSession({
  invalidate, success, reject, checkImmediately = true,
}: {
  invalidate: () => void
  success: (session: OpsSessionInfo) => void
  reject: (error: unknown) => void
  checkImmediately?: boolean
}) {
  let active: AbortController | undefined
  let stopped = false

  function check() {
    const controller = new AbortController()
    active = controller
    void getSession(controller.signal).then(
      info => { if (!controller.signal.aborted) success(info) },
      error => { if (!controller.signal.aborted) reject(error) },
    )
  }

  // Restart immediately, even when React's session state is already null.
  function reset() {
    if (stopped) return
    active?.abort()
    invalidate()
    check()
  }

  const onShow = (event: PageTransitionEvent) => { if (event.persisted) reset() }
  const channel = openSessionChannel()
  optionalChannelOperation(() => channel?.addEventListener('message', reset))
  window.addEventListener('pageshow', onShow)
  if (checkImmediately) check()

  return () => {
    stopped = true
    active?.abort()
    window.removeEventListener('pageshow', onShow)
    optionalChannelOperation(() => channel?.removeEventListener('message', reset))
    optionalChannelOperation(() => channel?.close())
  }
}

export async function loginOperator(username: string, password: string) {
  const session = await requestJson<OpsSessionInfo>('/api/ops/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  notifySessionChange()
  return session
}

export async function logoutOperator() {
  await requestJson<void>('/api/ops/auth/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  notifySessionChange()
}

export type ListFilters = {
  queue: OpsQueue
  awb?: string
  brand?: string
  reason?: OpsReason | ''
  state?: OpsState | ''
  language?: OpsLanguage | 'missing' | ''
  owner?: OpsOwnerFilter | ''
  limit?: number
  cursor?: string
}

export function listConversations(filters: ListFilters, signal?: AbortSignal) {
  const params = new URLSearchParams()
  if (filters.queue && filters.queue !== 'all') params.set('queue', filters.queue)
  if (filters.awb) params.set('awb', filters.awb)
  if (filters.brand) params.set('brand', filters.brand)
  if (filters.reason) params.set('reason', filters.reason)
  if (filters.state) params.set('state', filters.state)
  if (filters.language) params.set('language', filters.language)
  if (filters.owner) params.set('owner', filters.owner)
  if (filters.limit) params.set('limit', String(filters.limit))
  if (filters.cursor) params.set('cursor', filters.cursor)
  const qs = params.toString()
  return requestJson<OpsListResponse>(`/api/ops/conversations${qs ? '?' + qs : ''}`, { signal })
}

export function getConversation(id: string, signal?: AbortSignal) {
  return requestJson<{ conversation: OpsConversationDetail }>(`/api/ops/conversations/${encodeURIComponent(id)}`, { signal })
}

export function getMessages(
  id: string,
  params: { after_seq?: string; before_seq?: string; limit?: number } = {},
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams()
  if (params.after_seq) qs.set('after_seq', params.after_seq)
  if (params.before_seq) qs.set('before_seq', params.before_seq)
  if (params.limit) qs.set('limit', String(params.limit))
  const suffix = qs.toString()
  return requestJson<OpsMessagesResponse>(
    `/api/ops/conversations/${encodeURIComponent(id)}/messages${suffix ? '?' + suffix : ''}`,
    { signal },
  )
}

export function getTimeline(
  id: string,
  params: { after_event_id?: string; limit?: number } = {},
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams()
  if (params.after_event_id) qs.set('after_event_id', params.after_event_id)
  if (params.limit) qs.set('limit', String(params.limit))
  const suffix = qs.toString()
  return requestJson<OpsTimelineResponse>(
    `/api/ops/conversations/${encodeURIComponent(id)}/timeline${suffix ? '?' + suffix : ''}`,
    { signal },
  )
}

export function syncTms() {
  return requestJson<{ inserted: number }>('/api/ops/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })
}

export function reconcileConversation(id: string, expectedVersion: string) {
  return requestJson<{ results: { reason: string }[] }>(
    `/api/ops/conversations/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: expectedVersion }),
    })
}

export function takeOverConversation(id: string, expectedVersion: string, target?: import('../shared/ops.ts').ReleaseTarget) {
  return requestJson<{ changed: boolean; conversation: OpsConversationDetail }>(
    `/api/ops/conversations/${encodeURIComponent(id)}/${target ? 'unassign' : 'takeover'}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: expectedVersion, target }),
    },
  )
}

export function sendTemplateReply(id: string, expectedVersion: string, templateId: OpsTemplateId, language: OpsLanguage) {
  return requestJson<{ message: OpsMessageItem; conversation_version: string; conversation_state: OpsState }>(
    `/api/ops/conversations/${encodeURIComponent(id)}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expected_version: expectedVersion,
        mode: 'template',
        template_id: templateId,
        language,
      }),
    },
  )
}

export function sendTextReply(id: string, expectedVersion: string, text: string) {
  return requestJson<{ message: OpsMessageItem; conversation_version: string; conversation_state: OpsState }>(
    `/api/ops/conversations/${encodeURIComponent(id)}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expected_version: expectedVersion,
        mode: 'text',
        text,
      }),
    },
  )
}

export async function getMetrics(signal: AbortSignal): Promise<OpsMetricsResponse> {
  return opsMetricsResponseSchema.parse(await requestJson<unknown>('/api/ops/metrics', { signal }))
}
