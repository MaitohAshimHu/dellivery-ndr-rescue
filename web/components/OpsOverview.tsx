import { formatIst } from '../format.ts'
import { formatDuration, type MetricsState } from '../metrics.ts'
import { Icon } from './Identity.tsx'

type Props = { guest?: boolean; state: MetricsState; refresh: () => void }

function caseLabel(count: number) {
  return count === 1 ? 'case' : 'cases'
}

export function OpsOverview({ guest, state: { snapshot, status }, refresh }: Props) {
  const refreshing = status === 'refreshing' || status === 'retrying'
  const busy = status === 'loading' || refreshing
  const rescue = snapshot?.provisional_rescue_rate
  const outreach = snapshot?.outreach_30m
  const median = snapshot?.median_resolution
  return (
    <main className="overview" aria-labelledby="overview-heading">
      <div className="overview-inner">
        <header className="overview-header">
          <div>
            <p className="eyebrow">{guest ? 'Workspace metrics' : 'All-time demo metrics'}</p>
            <h1 id="overview-heading">Overview</h1>
            <div role="status" className="snapshot-bar">
              {(status === 'error' || status === 'retrying') && <strong>{snapshot ? 'Stale data. Refresh failed. ' : 'Could not load metrics. '}</strong>}
              {status === 'loading' && 'Loading metrics…'}
              {snapshot && <span>Last updated <time dateTime={snapshot.as_of}>{formatIst(snapshot.as_of)}</time></span>}
            </div>
          </div>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={refresh}>
            <Icon name="refresh" />{status === 'error' ? 'Try again' : refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </header>
        {snapshot && rescue && outreach && median && (
          <>
            <dl className="measures">
              <div>
                <dt>Provisional rescue rate</dt>
                <dd>{rescue.percentage === null ? 'Unavailable' : rescue.percentage + '%'}</dd>
                <dd>{rescue.numerator} / {rescue.denominator} contacted {caseLabel(rescue.denominator)}</dd>
              </div>
              <div>
                <dt>Median resolution</dt>
                <dd>{formatDuration(median.seconds)}</dd>
                <dd>{median.sample_size} {caseLabel(median.sample_size)} with valid timing</dd>
              </div>
              <div>
                <dt>Outreach within 30 minutes</dt>
                <dd>{outreach.percentage === null ? 'Unavailable' : outreach.percentage + '%'}</dd>
                <dd>{outreach.numerator} / {outreach.denominator} assessed {caseLabel(outreach.denominator)}</dd>
              </div>
            </dl>
            <div className="case-breakdown">
              <section>
                <h2>Case activity</h2>
                <dl>
                  <div><dt>Total NDR cases</dt><dd>{snapshot.total_cases}</dd></div>
                  <div><dt>Web chat outreach</dt><dd>{snapshot.contacted_cases}</dd></div>
                  <div><dt>Active pending</dt><dd>{snapshot.pending_cases}</dd></div>
                </dl>
              </section>
              <section>
                <h2>Outcomes</h2>
                <dl>
                  <div><dt>Resolved</dt><dd>{snapshot.resolved_cases}</dd></div>
                  <div><dt>Provisionally rescued</dt><dd>{snapshot.provisionally_rescued_cases}</dd></div>
                  <div><dt>Confirmed RTO</dt><dd>{snapshot.confirmed_rto_cases}</dd></div>
                </dl>
              </section>
            </div>
            <footer className="metrics-notes">
              <p>
                Outreach counts web chat openings. Of {outreach.eligible_cases} eligible {caseLabel(outreach.eligible_cases)},{' '}
                {outreach.within_window_unopened_cases} {outreach.within_window_unopened_cases === 1 ? 'is' : 'are'} still
                within the initial 30-minute window without an opening.
              </p>
              <p>Resolution time starts at the failed attempt. A provisional rescue confirms a reattempt booking or address correction. Delivery remains unverified.</p>
              <p>Counts can overlap. {guest ? 'Only shipments assigned to this workspace are included.' : 'Historical demo cases are included.'}</p>
            </footer>
          </>
        )}
      </div>
    </main>
  )
}
