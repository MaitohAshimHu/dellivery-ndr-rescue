import { formatIst, reasonLabels } from '../format.ts'
import { formatDuration, type MetricsState } from '../metrics.ts'
import { Icon } from './Identity.tsx'

type Props = { guest?: boolean; state: MetricsState; refresh: () => void }

function caseLabel(count: number) {
  return count === 1 ? 'case' : 'cases'
}

function Bar({ label, count, total, detail }: { label: string; count: number; total: number; detail?: string }) {
  return <div className="measure-row">
    <dt>{label}</dt><dd>{count}</dd>
    <dd className="measure-bar"><meter aria-label={label} min={0} max={Math.max(1, total, count)} value={count} />
      {detail && <small>{detail}</small>}
    </dd>
  </div>
}

export function OpsOverview({ guest, state: { snapshot, status, error }, refresh }: Props) {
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
              {error && <span>{error}</span>}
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
                  {snapshot.needs_review_cases !== undefined && <div><dt>Needs review</dt><dd>{snapshot.needs_review_cases}</dd></div>}
                  {snapshot.unassigned_handoff_cases !== undefined && <div><dt>Unassigned handoffs</dt><dd>{snapshot.unassigned_handoff_cases}</dd></div>}
                  {snapshot.suppressed_cases !== undefined && <div><dt>Suppressed</dt><dd>{snapshot.suppressed_cases}</dd></div>}
                  {snapshot.estimated_cost_per_rescue_inr !== undefined &&
                    <div><dt>Estimated cost per provisional rescue</dt><dd>{snapshot.estimated_cost_per_rescue_inr === null ?
                      'Unavailable' : '₹' + snapshot.estimated_cost_per_rescue_inr.toFixed(2)}</dd></div>}
                </dl>
              </section>
              <section>
                <h2>Outcomes</h2>
                <dl>
                  <Bar label="Resolved" count={snapshot.resolved_cases} total={snapshot.total_cases} />
                  <Bar label="Provisionally rescued" count={snapshot.provisionally_rescued_cases} total={snapshot.total_cases} />
                  <Bar label="Confirmed RTO" count={snapshot.confirmed_rto_cases} total={snapshot.total_cases} />
                  {snapshot.prepaid_links_sent !== undefined && <Bar label="Prepaid links sent" count={snapshot.prepaid_links_sent} total={snapshot.total_cases} />}
                </dl>
              </section>
              {snapshot.by_reason && <section>
                <h2>By failure reason</h2>
                <dl>{Object.entries(snapshot.by_reason).map(([key, group]) =>
                  <Bar key={key} label={reasonLabels[key] ?? 'Other'} count={group.total} total={snapshot.total_cases}
                    detail={`${group.contacted} contacted · ${group.resolved} resolved · ${group.rescued} rescued`} />)}</dl>
                {!snapshot.total_cases && <p>No reports yet.</p>}
              </section>}
              {snapshot.by_language && <section>
                <h2>By language</h2>
                <dl>{Object.entries(snapshot.by_language).map(([key, count]) =>
                  <Bar key={key} label={key === 'en' ? 'English' : key === 'ta' ? 'Tamil' : key === 'hi' ? 'Hindi' :
                    key === 'hinglish' ? 'Hinglish' : 'Missing'} count={count} total={snapshot.total_cases} />)}</dl>
              </section>}
            </div>
            <footer className="metrics-notes">
              <p>
                Outreach counts web chat openings. Of {outreach.eligible_cases} eligible {caseLabel(outreach.eligible_cases)},{' '}
                {outreach.within_window_unopened_cases} {outreach.within_window_unopened_cases === 1 ? 'is' : 'are'} still
                within the initial 30-minute window without an opening.
              </p>
              <p>Resolution time starts at the failed attempt. A provisional rescue confirms a reattempt booking or address correction. Delivery remains unverified.</p>
              <p>Bars show counts against all NDR cases. Language uses the shipment preference. Prepaid links leave payment pending. Counts can overlap. {guest ? 'Only shipments assigned to this workspace are included.' : 'Historical demo cases are included.'}</p>
            </footer>
          </>
        )}
      </div>
    </main>
  )
}
