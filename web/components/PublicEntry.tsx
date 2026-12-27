import { Icon, PublicHeader } from './Identity.tsx'

export function PublicEntry() {
  return (
    <div className="public-shell entrance">
      <PublicHeader />
      <main className="public-main">
        <h1>Missed a delivery?</h1>
        <p className="lead">Check why a delivery failed, correct an address or request another delivery attempt.</p>
        <nav aria-label="Delivery support">
          <div>
            <Icon name="chat" />
            <div><a href="/chat">Customer delivery chat</a><span>Use your one-time code to get help with a delivery.</span></div>
            <Icon name="arrow" />
          </div>
          <div>
            <Icon name="inbox" />
            <div><a href="/ops/login">Operations console</a><span>Review failed deliveries and reply to customers.</span></div>
            <Icon name="arrow" />
          </div>
        </nav>
        <div className="entry-links">
          <a className="preview-link" href="/preview"><Icon name="calendar" />Preview delivery time slots</a>
        </div>
        {/* Integration guide reserved for a later release. */}
      </main>
    </div>
  )
}
