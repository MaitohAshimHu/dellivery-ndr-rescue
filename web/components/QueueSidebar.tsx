import { Icon, Mark } from './Identity.tsx'
import { opsQueues, type OpsQueue, type OpsQueueCounts, type OpsSessionInfo } from '../../shared/ops.ts'
import { queueLabels } from '../format.ts'

export function QueueSidebar({
  overview,
  onOverview,
  activeQueue,
  counts,
  session,
  connectionState,
  onSelectQueue,
  onLogout,
  loggingOut, onSync, syncing, syncStatus,
}: {
  overview: boolean
  onOverview: () => void
  activeQueue: OpsQueue
  counts: OpsQueueCounts
  session: OpsSessionInfo | null
  connectionState: 'live' | 'reconnecting' | 'paused'
  onSelectQueue: (queue: OpsQueue) => void
  onLogout: () => void
  loggingOut: boolean
  onSync: () => void
  syncing: boolean
  syncStatus: string
}) {
  const statusLabel = connectionState === 'live'
    ? 'Connected'
    : connectionState === 'paused'
      ? 'Paused (tab hidden)'
      : 'Reconnecting'

  return (
    <aside className="queue-rail" aria-label="Operational queues">
      <div className="rail-brand">
        <Mark />
        <div>
          <div className="rail-title">Dellivery</div>
          <div className="rail-subtitle">NDR Rescue</div>
        </div>
      </div>

      <button className="overview-toggle" type="button" aria-expanded={overview} onClick={onOverview}>
        <Icon name={overview ? 'inbox' : 'overview'} />{overview ? 'Workspace' : 'Overview'}
      </button>
      <select className="queue-picker" aria-label="Select conversation queue" value={activeQueue}
        onChange={event => onSelectQueue(event.target.value as OpsQueue)}>
        {opsQueues.map(queue => <option key={queue} value={queue}>{queueLabels[queue]} ({counts[queue]})</option>)}
      </select>
      <nav className="queue-nav" aria-label="Queues">
        <div className="rail-section-label">Queues</div>
        {opsQueues.map(queue => {
          const active = !overview && activeQueue === queue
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
        {session && <>
          <button type="button" className="btn btn-secondary btn-sm" disabled={syncing} onClick={onSync}>
            {syncing ? 'Syncing…' : 'Sync TMS'}
          </button>
          {syncStatus && <small role="status">{syncStatus}</small>}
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
        </>}
      </div>
    </aside>
  )
}
