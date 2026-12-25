const paths = {
  overview: 'M4 20V11h3v9zM11 20V4h3v16zM18 20v-6h3v6z',
  inbox: 'M3 14 7 5h10l4 9v5H3zM3 14h5l2 2h4l2-2h5',
  chat: 'M5 17a8.5 8.5 0 1 1 4 3l-6 1zM8 10h8m-8 4h5',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  refresh: 'M20 10a8 8 0 1 0-1 6M20 4v6h-6',
  calendar: 'M4 6h16v15H4zM4 10h16M8 3v5m8-5v5',
  filters: 'M3 8h5m4 0h9M3 16h10m4 0h4M12 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0m5 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
}

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}

export function Mark() {
  return (
    <svg className="brand-mark" aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="currentColor">
      <path d="M5 3h11a13 13 0 1 1 0 26H2l2-6h12a7 7 0 1 0 0-14H3z"/>
      <path d="M2 13h15l-2 6H0z"/>
    </svg>
  )
}

export function PublicHeader() {
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <a href="/" className="brand-lockup"><Mark />Dellivery <span>NDR Rescue</span></a>
      </div>
    </header>
  )
}
