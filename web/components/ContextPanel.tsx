import type { OpsConversationDetail, OpsTimelineItem } from '../../shared/ops.ts'
import {
  actionKindLabels,
  closeReasonLabels,
  conversationStatusBadge,
  evidenceLabels,
  formatIst,
  languageLabels,
  reasonLabels,
} from '../format.ts'
import { StatusBadge } from './StatusBadge.tsx'

export function ContextPanel({
  conversation,
  timeline,
  onCloseMobile, onReconcile, busy,
}: {
  conversation: OpsConversationDetail | null
  timeline: OpsTimelineItem[]
  onReconcile?: () => void
  busy: boolean
  onCloseMobile?: () => void
}) {
  if (!conversation) {
    return (
      <aside className="context-pane" aria-label="Shipment context">
        <div className="empty-state">Select a conversation to view shipment context and audit timeline.</div>
      </aside>
    )
  }

  return (
    <aside className="context-pane" aria-label="Shipment context">
      <div className="context-header">
        <h2 className="pane-title">Shipment context</h2>
        {onCloseMobile && (
          <button type="button" className="btn btn-secondary btn-xs tablet-context-toggle" onClick={onCloseMobile}>
            Close
          </button>
        )}
      </div>

      <div className="context-scroll">
        <section className="context-section">
          <h3>Shipment</h3>
          <dl className="kv-list">
            <div><dt>AWB</dt><dd className="mono">{conversation.awb}</dd></div>
            <div><dt>Brand</dt><dd>{conversation.brand || 'Unknown'}</dd></div>
            <div><dt>Reason</dt><dd>{reasonLabels[conversation.reason_code] ?? conversation.reason_code}</dd></div>
            <div><dt>NDR status</dt><dd>{conversation.ndr_status || 'Unknown'}</dd></div>
            <div><dt>Preferred lang</dt><dd>{conversation.preferred_language ? languageLabels[conversation.preferred_language] : 'Missing'}</dd></div>
            <div><dt>Current lang</dt><dd>{conversation.current_language ? languageLabels[conversation.current_language] : 'Missing'}</dd></div>
            <div><dt>Failed attempt</dt><dd>{formatIst(conversation.attempted_at)}</dd></div>
            <div><dt>Last activity</dt><dd>{formatIst(conversation.last_activity_at)}</dd></div>
            <div><dt>Status</dt><dd>{conversationStatusBadge(conversation).label}</dd></div>
            {conversation.close_reason && (
              <div><dt>Close reason</dt><dd>{closeReasonLabels[conversation.close_reason]}</dd></div>
            )}
            <div><dt>Suppression</dt><dd>{conversation.suppressed ? 'Active (STOP)' : 'Not suppressed'}</dd></div>
            <div><dt>Version</dt><dd className="mono">v{conversation.version}</dd></div>
          </dl>
        </section>

        <section className="context-section">
          <h3>Current proposal</h3>
          {!conversation.proposal ? (
            <p className="muted-note">No active draft or presented proposal.</p>
          ) : conversation.proposal.summary_unavailable ? (
            <p className="muted-note">Proposal v{conversation.proposal.version} summary unavailable.</p>
          ) : (
            <dl className="kv-list">
              <div><dt>Kind</dt><dd>{actionKindLabels[conversation.proposal.kind] ?? conversation.proposal.kind}</dd></div>
              <div><dt>Status</dt><dd>{conversation.proposal.status} (v{conversation.proposal.version})</dd></div>
              {conversation.proposal.kind === 'reattempt' && (
                <>
                  <div><dt>Date</dt><dd>{conversation.proposal.date || 'Unset'}</dd></div>
                  <div><dt>Slot</dt><dd>{conversation.proposal.slot || 'Unset'}</dd></div>
                </>
              )}
              {conversation.proposal.kind === 'address_update' && (
                <>
                  <div><dt>Fields</dt><dd>
                    {[
                      conversation.proposal.has_line ? 'line' : null,
                      conversation.proposal.has_landmark ? 'landmark' : null,
                      conversation.proposal.has_city ? 'city' : null,
                    ].filter(Boolean).join(', ') || 'Incomplete'}
                  </dd></div>
                  <div><dt>PIN</dt><dd className="mono">{conversation.proposal.pin || 'Unset'}</dd></div>
                  {conversation.proposal.rejected_pin && (
                    <div><dt>Rejected PIN</dt><dd className="mono">{conversation.proposal.rejected_pin}</dd></div>
                  )}
                </>
              )}
              {conversation.proposal.expires_at && (
                <div><dt>Expires</dt><dd>{formatIst(conversation.proposal.expires_at)}</dd></div>
              )}
            </dl>
          )}
        </section>

        <section className="context-section">
          <h3>Actions and evidence</h3>
          {onReconcile && conversation.actions.some(a => ['pending', 'uncertain', 'blocked'].includes(a.state)) &&
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
              onClick={onReconcile}>Re-check TMS status</button>}
          {conversation.actions.length === 0 ? (
            <p className="muted-note">No business actions recorded.</p>
          ) : (
            <ul className="action-list">
              {conversation.actions.map(action => (
                <li key={action.action_id} className="action-card">
                  <div className="action-card-top">
                    <strong>{actionKindLabels[action.kind] ?? action.kind}</strong>
                    <StatusBadge
                      label={action.state}
                      tone={
                        action.state === 'succeeded' ? 'positive'
                          : action.state === 'uncertain' || action.state === 'blocked' || action.state === 'processing' ? 'warning'
                            : action.state === 'failed' ? 'danger'
                              : 'neutral'
                      }
                    />
                  </div>
                  <div className="action-detail">{evidenceLabels[action.evidence_classification]}</div>
                  <div className="action-meta">
                    Attempts: {action.attempt_count} · {action.dispatch_started ? 'Dispatched' : 'Not dispatched'}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="context-section">
          <h3>Scheduled jobs</h3>
          {conversation.jobs.length === 0 ? (
            <p className="muted-note">No reminder or handoff jobs.</p>
          ) : (
            <ul className="job-list">
              {conversation.jobs.map(job => (
                <li key={`${job.kind}-${job.due_at}`} className="job-row">
                  <span>
                    {job.kind === 'reminder' ? 'Reminder' : 'Silence handoff'}
                    {(job.state === 'pending' || job.state === 'leased') && (
                      <small className="muted-note"> · Due {formatIst(job.due_at)}</small>
                    )}
                  </span>
                  <StatusBadge
                    label={job.cancel_reason ? `${job.state} (${job.cancel_reason})` : job.state}
                    tone={job.state === 'review' ? 'warning' : job.state === 'completed' ? 'positive' : 'neutral'}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="context-section">
          <h3>Shipment timeline</h3>
          {timeline.length === 0 ? (
            <p className="muted-note">No audit events recorded.</p>
          ) : (
            <ol className="timeline-list">
              {timeline.map(event => (
                <li key={event.event_id} className="timeline-item">
                  <div className="timeline-summary">{event.summary}</div>
                  <div className="timeline-meta">
                    <span>{event.actor_label}</span>
                    <span>·</span>
                    <time dateTime={event.created_at}>{formatIst(event.created_at)}</time>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </aside>
  )
}
