import { customerConversationHeader } from '../shared/customer.ts'
import { operatorChatId, reviewCaseHeader, reviewCaseId, uuidPattern } from '../shared/ops.ts'

// Each role opens in its own document. A page can pin exactly one exercise.
// All later requests carry this non-secret consistency check, including desk polling.
const path = typeof location === 'undefined' ? '' : location.pathname
const selected = reviewCaseId(path)
const staffCase = operatorChatId(path)
const guestPage = !!selected || path === '/demo/chat' || path === '/demo/ops'
let binding: string | undefined

export function browserRequest(url: string, init: RequestInit) {
  if (staffCase) {
    if (url === '/api/ops/auth/session' && (!init.method || init.method === 'GET')) return fetch(url, init)
    if (!/^\/api\/customer\/(?:messages|stop)(?:\?|$)/.test(url)) throw Error()
    const headers = new Headers(init.headers)
    const expected = headers.get(customerConversationHeader)
    if (expected && expected !== staffCase) throw Error()
    headers.set(customerConversationHeader, staffCase)
    return fetch(url.replace('/api/customer/', '/api/ops/sandbox-chat/'), { ...init, headers, redirect: 'error' })
  }
  if (!guestPage) return fetch(url, init)
  if (!binding || url.includes('/auth/')) throw Error()
  const headers = new Headers(init.headers)
  const expected = headers.get(customerConversationHeader)
  const role = path === '/demo/ops' ? 'ops' : 'customer'
  if (!url.startsWith('/api/' + role + '/')) throw Error()
  const target = selected ?? binding
  if (expected && expected !== target) throw Error()
  if (selected) headers.set(reviewCaseHeader, selected)
  headers.set(customerConversationHeader, target)
  return fetch('/api/demo' + url.slice(4), { ...init, headers, redirect: 'error' })
}

export async function currentExercise() {
  const response = await fetch('/api/demo/session', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: {
      ...(binding ? { [customerConversationHeader]: binding } : {}),
      ...(selected ? { [reviewCaseHeader]: selected } : {}),
    },
  })
  if (response.status === 401 || response.status === 404) return null
  if (!response.ok) throw Error()
  const { conversation_id: id, remaining_ms: remaining, sandbox } = await response.json()
  if (typeof id !== 'string' || !uuidPattern.test(id) || (binding && binding !== id) ||
      !Number.isFinite(remaining)) throw Error()
  binding = id
  return { id, remaining, sandbox: sandbox === true }
}

export function changeExercise(action: 'start' | 'end', sandbox = false) {
  const run = () => {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (action === 'end') {
      if (!binding) throw Error()
      headers.set(customerConversationHeader, binding)
    }
    return fetch('/api/demo/' + action, {
      method: 'POST', body: '{}', headers, redirect: 'error', signal: AbortSignal.timeout(sandbox && action === 'start' ? 25000 : 12000),
    })
  }
  // Serialize starts in different tabs, even before the first response sets the cookie.
  return navigator.locks ? navigator.locks.request('ndr-demo-lifecycle', run) : run()
}
