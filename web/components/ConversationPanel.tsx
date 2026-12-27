import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { operatorTemplates } from '../../shared/ops-templates.ts'
import type { OpsConversationDetail, OpsLanguage, OpsMessageItem, OpsTemplateId } from '../../shared/ops.ts'
import {
  conversationStatusBadge,
  formatIst,
  languageLabels,
  ownerLabel,
  readOnlyMessage,
  reasonLabels,
} from '../format.ts'
import { StatusBadge } from './StatusBadge.tsx'

export function ConversationPanel({
  review,
  conversation,
  messages,
  hasOlder,
  loading,
  loadingOlder,
  error,
  notice,
  takingOver,
  sending,
  draft,
  onChangeDraft,
  onOpenContext,
  onRetry,
  onLoadOlder,
  onTakeOver, onRelease,
  onSendText,
  onSendTemplate,
}: {
  review?: boolean
  conversation: OpsConversationDetail | null
  messages: OpsMessageItem[]
  hasOlder: boolean
  loading: boolean
  loadingOlder: boolean
  error: string
  notice: string
  takingOver: boolean
  sending: boolean
  draft: string
  onChangeDraft: (text: string) => void
  onOpenContext: () => void
  onRetry: () => void
  onLoadOlder: () => void
  onTakeOver: () => void
  onRelease: (target: import('../../shared/ops.ts').ReleaseTarget) => void
  onSendText: (text: string) => void
  onSendTemplate: (templateId: OpsTemplateId, language: OpsLanguage) => void
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickBottomRef = useRef(true)
  const lastConvIdRef = useRef<string | null>(null)
  const lastFirstSeqRef = useRef<string | null>(null)
  const lastLastSeqRef = useRef<string | null>(null)
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null)
  const [newBelow, setNewBelow] = useState(false)
  const [templateLang, setTemplateLang] = useState<OpsLanguage>('en')

  useEffect(() => {
    if (conversation?.current_language) setTemplateLang(conversation.current_language)
    else setTemplateLang('en')
  }, [conversation?.conversation_id, conversation?.current_language])

  useLayoutEffect(() => {
    const el = scrollRef.current
    const convId = conversation?.conversation_id ?? null
    const firstSeq = messages[0]?.sequence ?? null
    const lastSeq = messages.at(-1)?.sequence ?? null
    const switching = lastConvIdRef.current !== convId
    const prevFirst = lastFirstSeqRef.current
    const prevLast = lastLastSeqRef.current
    lastConvIdRef.current = convId
    lastFirstSeqRef.current = firstSeq
    lastLastSeqRef.current = lastSeq

    if (!el) return
    if (switching) {
      prependAnchorRef.current = null
      el.scrollTop = el.scrollHeight
      stickBottomRef.current = true
      setNewBelow(false)
      return
    }
    const anchor = prependAnchorRef.current
    const prepended = Boolean(firstSeq && prevFirst && firstSeq !== prevFirst && lastSeq === prevLast)
    if (anchor && prepended) {
      prependAnchorRef.current = null
      el.scrollTop = anchor.top + (el.scrollHeight - anchor.height)
      return
    }
    if (stickBottomRef.current) {
      el.scrollTop = el.scrollHeight
      stickBottomRef.current = true
      setNewBelow(false)
      return
    }
    const tailAdded = Boolean(lastSeq && (!prevLast || BigInt(lastSeq) > BigInt(prevLast)))
    if (tailAdded) setNewBelow(true)
  }, [conversation?.conversation_id, messages.length, messages[0]?.sequence, messages.at(-1)?.sequence])

  // Follow the tail when a hidden pane returns or the composer resizes.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      if (el.clientHeight && stickBottomRef.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [conversation?.conversation_id])

  function handleLoadOlderClick() {
    const el = scrollRef.current
    if (el) prependAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop }
    onLoadOlder()
  }

  function handleScroll() {
    const el = scrollRef.current
    if (!el?.clientHeight) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickBottomRef.current = nearBottom
    if (nearBottom) setNewBelow(false)
  }

  function jumpToBottom() {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    stickBottomRef.current = true
    setNewBelow(false)
  }

  function submitDraft(event: FormEvent) {
    event.preventDefault()
    if (!conversation?.permissions.can_reply || sending || !draft.trim()) return
    stickBottomRef.current = true
    onSendText(draft)
  }

  if (!conversation && loading) {
    return (
      <section className="chat-pane" aria-label="Conversation">
        <div className="empty-state" role="status">Loading conversation…</div>
      </section>
    )
  }

  if (!conversation) {
    return (
      <section className="chat-pane" aria-label="Conversation">
        <div className="empty-state">
          <p>{error || 'Select a conversation from the inbox to inspect history and take action.'}</p>
          {error && <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>Retry</button>}
        </div>
      </section>
    )
  }

  const roReason = readOnlyMessage(conversation.permissions.read_only_reason)
  const status = conversationStatusBadge(conversation)
  const showReviewTag = conversation.needs_review && status.label !== 'Needs review'

  return (
    <section className="chat-pane" aria-label="Selected conversation">
      <header className="chat-header">
        <div className="chat-header-main">
          <div>
            <div className="chat-title-line">
              <h2 className="chat-awb">{conversation.awb}</h2>
              <StatusBadge label={status.label} tone={status.tone} />
              {showReviewTag && <StatusBadge label="Review" tone="warning" />}
              <StatusBadge
                label={ownerLabel(conversation)}
                tone={conversation.owned_by_me ? 'positive' : conversation.owner_kind === 'unassigned_human' ? 'warning' : 'neutral'}
              />
            </div>
            <div className="chat-subline">
              <span>{conversation.brand || 'Unknown brand'}</span>
              <span>·</span>
              <span>{reasonLabels[conversation.reason_code] ?? conversation.reason_code}</span>
              <span>·</span>
              <span>{conversation.current_language ? languageLabels[conversation.current_language] : 'Language unset'}</span>
              <span>·</span>
              <span>Attempted {formatIst(conversation.attempted_at)}</span>
            </div>
          </div>
        </div>
        <div className="chat-header-actions">
          {(review || conversation.permissions.can_open_sandbox_chat) && !conversation.suppressed && (
            <a className="btn btn-secondary btn-sm review-chat" href={(review ? '/demo/chat/' : '/ops/sandbox-chat/') + conversation.conversation_id}
              target="_blank" rel="noopener noreferrer" aria-label="Open customer chat in a new tab">
              Open customer chat
            </a>
          )}
          <button type="button" className="btn btn-secondary btn-xs tablet-context-toggle" onClick={onOpenContext}>
            Context
          </button>
          {conversation.permissions.can_unassign && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={takingOver || sending}
              onClick={() => onRelease('unassigned_human')}>Release to queue</button>
          )}
          {conversation.permissions.can_return_to_bot && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={takingOver || sending}
              onClick={() => onRelease('bot')}>Return to bot</button>
          )}
          {conversation.permissions.can_take_over && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={takingOver}
              onClick={onTakeOver}
            >
              {takingOver ? 'Taking over…' : 'Take over'}
            </button>
          )}
        </div>
      </header>

      {(conversation.suppressed || conversation.needs_review || error || notice) && (
        <div className="chat-banners">
          {conversation.suppressed && (
            <div className="banner banner-danger" role="status">
              Suppressed after customer STOP. Automated reminders and operator replies are disabled.
            </div>
          )}
          {!conversation.suppressed && conversation.needs_review && (
            <div className="banner banner-warning" role="status">
              Review required. Check pending, blocked or uncertain actions in the shipment context before replying.
            </div>
          )}
          {notice && (
            <div className="banner banner-warning" role="status">{notice}</div>
          )}
          {error && (
            <div className="banner banner-danger" role="alert">
              <span>{error}</span>
              <button type="button" className="btn btn-secondary btn-xs" onClick={onRetry}>Refresh</button>
            </div>
          )}
        </div>
      )}

      <div className="message-scroll" ref={scrollRef} onScroll={handleScroll}>
        {hasOlder && (
          <div className="load-older-wrap">
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={loadingOlder}
              onClick={handleLoadOlderClick}
            >
              {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
            </button>
          </div>
        )}
        {messages.length === 0 ? (
          <div className="empty-state">No messages recorded yet.</div>
        ) : (
          messages.map(msg => (
            <article key={msg.sequence} className={`msg-row msg-${msg.actor}`}>
              <div className="msg-meta">
                <span className="msg-actor">{msg.actor_label}</span>
                <span className="msg-seq">#{msg.sequence}</span>
                <time dateTime={msg.created_at}>{formatIst(msg.created_at)}</time>
              </div>
              <div className="msg-body">
                {msg.purged
                  ? <em className="muted-note">Message content purged under retention policy.</em>
                  : msg.unavailable
                    ? <em className="muted-note">Message content unavailable.</em>
                    : msg.text}
              </div>
            </article>
          ))
        )}
      </div>

      {newBelow && (
        <div className="new-msg-bar">
          <button type="button" className="btn btn-secondary btn-xs" onClick={jumpToBottom}>
            New messages below
          </button>
        </div>
      )}

      <footer className="composer">
        {conversation.permissions.can_reply ? (
          <>
            <details className="quick-replies">
              <summary>Quick replies</summary>
              <div className="quick-replies-head">
                <span className="quick-replies-label">Reviewed quick replies</span>
                <label className="lang-picker">
                  <span className="sr-only">Quick reply language</span>
                  <select
                    value={templateLang}
                    disabled={sending}
                    onChange={e => setTemplateLang(e.target.value as OpsLanguage)}
                  >
                    {(['en', 'hinglish', 'hi', 'ta'] as const).map(lang => (
                      <option key={lang} value={lang}>{languageLabels[lang]}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="quick-reply-chips">
                {operatorTemplates.map(template => (
                  <button
                    key={template.id}
                    type="button"
                    className="chip-btn"
                    disabled={sending}
                    title={template.text[templateLang]}
                    onClick={() => {
                      stickBottomRef.current = true
                      onSendTemplate(template.id, templateLang)
                    }}
                  >
                    {template.label}
                  </button>
                ))}
              </div>
            </details>
            <form className="composer-form" onSubmit={submitDraft}>
              <label htmlFor="ops-reply-input" className="sr-only">Operator message</label>
              <textarea
                id="ops-reply-input"
                rows={2}
                maxLength={2000}
                placeholder="Write a reply…"
                value={draft}
                disabled={sending}
                onChange={e => onChangeDraft(e.target.value)}
              />
              <div className="composer-actions">
                <span className="muted-note">
                  {draft.length}/2000 · v{conversation.version}
                </span>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={sending || !draft.trim()}
                >
                  {sending ? 'Sending…' : 'Send reply'}
                </button>
              </div>
            </form>
          </>
        ) : (
          <div className="composer-disabled" role="status">
            <span>{roReason ?? 'Composer is disabled for this conversation.'}</span>
          </div>
        )}
      </footer>
    </section>
  )
}
