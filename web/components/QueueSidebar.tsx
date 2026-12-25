import { opsQueues, type OpsQueue, type OpsQueueCounts, type OpsSessionInfo } from '../../shared/ops.ts'
import { queueLabels } from '../format.ts'

export function QueueSidebar({
  activeQueue,
  counts,
  session,
  connectionState,
  onSelectQueue,
  onLogout,
  loggingOut,
}: {
  activeQueue: OpsQueue
  counts: OpsQueueCounts
  session: OpsSessionInfo
  connectionState: 'live' | 'reconnecting' | 'paused'
  onSelectQueue: (queue: OpsQueue) => void
  onLogout: () => void
  loggingOut: boolean
}) {
  const statusLabel = connectionState === 'live'
    ? 'Live polling'
    : connectionState === 'paused'
      ? 'Paused (tab hidden)'
      : 'Reconnecting'

  return (
    <aside className="queue-rail" aria-label="Operational queues">
      <div className="rail-brand">
        <span className="brand-mark brand-mark-sm" aria-hidden="true">D</span>
        <div>
          <div className="rail-title">Dellivery NDR Rescue</div>
          <div className="rail-subtitle">Operations Console</div>
        </div>
      </div>

      <nav className="queue-nav">
        <div className="rail-section-label">Queues</div>
        {opsQueues.map(queue => {
          const active = activeQueue === queue
          return (
            <button
              key={queue}
              type="button"
              className={`queue-item ${active ? 'is-active' : ''}`}
              aria-current={active ? 'true' : undefined}
              onClick={() => onSelectQueue(queue)}
            >
              <span className="queue-label">{queueLabels[queue]}</span>
              <span className="queue-count">{counts[queue]}</span>
            </button>
          )
        })}
      </nav>

      <div className="rail-footer">
        <div className={`connection-pill is-${connectionState}`} role="status">
          <span className="connection-dot" aria-hidden="true" />
          <span>{statusLabel}</span>
        </div>
        <div className="tenant-meta" title={`Tenant ${session.tenant_id}`}>
          Tenant: <strong>{session.tenant_id}</strong>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm btn-block"
          disabled={loggingOut}
          onClick={onLogout}
        >
          {loggingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    </aside>
  )
}
