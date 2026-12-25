export type InboxItemKey = {
  conversation_id: string
  last_activity_at: string
}

export type InboxPageState<T extends InboxItemKey> = {
  items: T[]
  nextCursor: string | null
  hasMore: boolean
  paginated: boolean
}

export function compareBigIntStrings(a: string, b: string) {
  const left = BigInt(a)
  const right = BigInt(b)
  return left < right ? -1 : left > right ? 1 : 0
}

export function maxBigIntString(current: string | null, candidate: string | null) {
  if (!candidate) return current
  if (!current) return candidate
  return BigInt(candidate) > BigInt(current) ? candidate : current
}

export function minBigIntString(current: string | null, candidate: string | null) {
  if (!candidate) return current
  if (!current) return candidate
  return BigInt(candidate) < BigInt(current) ? candidate : current
}

function compareInboxOrder(a: InboxItemKey, b: InboxItemKey) {
  const timeA = Date.parse(a.last_activity_at)
  const timeB = Date.parse(b.last_activity_at)
  if (timeA !== timeB) return timeB - timeA
  return a.conversation_id < b.conversation_id ? 1 : a.conversation_id > b.conversation_id ? -1 : 0
}

// Preserve loaded tail rows and pagination cursor when silent polls refresh page 1.
// Drop stale head rows that remain strictly newer than page 1's bottom boundary (meaning they left the queue).
export function mergeInboxPage<T extends InboxItemKey>(
  prev: InboxPageState<T>,
  incoming: { conversations: T[]; nextCursor: string | null; hasMore: boolean; reset: boolean },
): InboxPageState<T> {
  if (incoming.reset || !prev.paginated) {
    return {
      items: incoming.conversations,
      nextCursor: incoming.nextCursor,
      hasMore: incoming.hasMore,
      paginated: false,
    }
  }

  const freshById = new Map(incoming.conversations.map(item => [item.conversation_id, item]))
  const pageBottom = incoming.conversations.at(-1)
  const seen = new Set<string>()
  const merged: T[] = []

  for (const item of incoming.conversations) {
    if (seen.has(item.conversation_id)) continue
    seen.add(item.conversation_id)
    merged.push(item)
  }

  for (const old of prev.items) {
    if (seen.has(old.conversation_id) || freshById.has(old.conversation_id)) continue
    if (!incoming.hasMore) continue
    if (pageBottom && compareInboxOrder(old, pageBottom) < 0) continue
    seen.add(old.conversation_id)
    merged.push(old)
  }

  merged.sort(compareInboxOrder)
  return {
    items: merged,
    nextCursor: prev.nextCursor,
    hasMore: prev.hasMore,
    paginated: true,
  }
}
