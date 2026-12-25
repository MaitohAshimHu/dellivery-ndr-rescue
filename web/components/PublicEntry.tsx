export function PublicEntry({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <div className="public-shell">
      <header className="site-header">
        <div className="site-header-inner">
          <div className="brand-lockup">
            <span className="brand-mark" aria-hidden="true">D</span>
            <span className="brand-title">Dellivery NDR Rescue</span>
            <span className="brand-divider">Operations Console</span>
          </div>
          <a
            href="/ops/login"
            className="btn btn-primary"
            onClick={e => { e.preventDefault(); onNavigate('/ops/login') }}
          >
            Operator sign in
          </a>
        </div>
      </header>
      <main className="public-main">
        <div className="public-card">
          <p className="eyebrow">Failed-delivery recovery</p>
          <h1>Operations desk console</h1>
          <p className="lead">
            Review non-delivery cases for your tenant, inspect shipment and action evidence,
            take over active conversations safely, and send policy-checked replies while honoring STOP suppression.
          </p>
          <div className="public-actions">
            <a
              href="/ops/login"
              className="btn btn-primary"
              onClick={e => { e.preventDefault(); onNavigate('/ops/login') }}
            >
              Sign in to Operations Console
            </a>
            <a
              href="/preview"
              className="btn btn-secondary"
              onClick={e => { e.preventDefault(); onNavigate('/preview') }}
            >
              Scheduling window preview
            </a>
          </div>
          <dl className="public-notes">
            <div>
              <dt>Access</dt>
              <dd>Authorized demo operators only. No public registration.</dd>
            </div>
            <div>
              <dt>Customer chat</dt>
              <dd>Self-service browser chat is not yet available.</dd>
            </div>
            <div>
              <dt>Safety boundary</dt>
              <dd>Console reads query PostgreSQL only and never trigger upstream TMS scans.</dd>
            </div>
          </dl>
        </div>
      </main>
    </div>
  )
}
