import { useEffect, useState } from 'react'
import { slots } from '../../shared/contracts.ts'

type Day = { date: string; eligible: boolean }
type Slot = typeof slots[number]

function format(date: string, options: Intl.DateTimeFormatOptions) {
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-IN', { ...options, timeZone: 'UTC' })
}

export function SchedulingPreview({ onNavigate }: { onNavigate: (path: string) => void }) {
  const [days, setDays] = useState<Day[]>([])
  const [date, setDate] = useState('')
  const [slot, setSlot] = useState<Slot>('evening')
  const [reply, setReply] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function reload() {
    setBusy(true)
    setReply('')
    setError('')
    try {
      const res = await fetch('/api/window')
      if (!res.ok) throw Error()
      const window: Day[] = await res.json()
      setDays(window)
      setDate(window.find(day => day.eligible)?.date ?? '')
      setSlot('evening')
    } catch {
      setError('Unable to load dates. Check the local API and reset.')
    } finally { setBusy(false) }
  }
  useEffect(() => { void reload() }, [])

  async function preview() {
    setBusy(true)
    setError('')
    setReply('')
    try {
      const res = await fetch('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, slot }),
      })
      const data = await res.json()
      if (!res.ok) return setError(data.error || 'Please reset and try again.')
      const label = format(data.date, { weekday: 'long', day: 'numeric', month: 'long' })
      setReply('Would you like us to try again on ' + label + ' in the ' + data.slot + '?')
    } catch {
      setError('The API did not reply. Please try again.')
    } finally { setBusy(false) }
  }

  return (
    <div className="public-shell">
      <header className="site-header">
        <div className="site-header-inner">
          <div className="brand-lockup">
            <span className="brand-mark" aria-hidden="true">D</span>
            <a href="/" className="brand-title" onClick={e => { e.preventDefault(); onNavigate('/') }}>Dellivery NDR Rescue</a>
            <span className="brand-divider">Scheduling preview</span>
          </div>
          <div className="header-links">
            <span className="badge badge-warning">Preview only</span>
            <a href="/ops/login" className="btn btn-secondary btn-sm" onClick={e => { e.preventDefault(); onNavigate('/ops/login') }}>
              Operator sign in
            </a>
          </div>
        </div>
      </header>
      <main className="preview-main">
        <p className="eyebrow">Re-attempt scheduling</p>
        <h1>Find a delivery slot</h1>
        <p className="lead">Check the next four calendar days in India (IST). Sundays are unavailable.</p>
        <section className="preview-sheet">
          <div className="preview-controls">
            <fieldset disabled={busy}>
              <legend>Delivery date <small>IST</small></legend>
              <div className="preview-days">
                {days.map(day => (
                  <button
                    key={day.date}
                    type="button"
                    className="preview-option"
                    disabled={!day.eligible}
                    aria-pressed={date === day.date}
                    onClick={() => { setDate(day.date); setReply(''); setError('') }}
                  >
                    <span>{format(day.date, { weekday: 'short' })}</span>
                    <strong>{format(day.date, { day: 'numeric', month: 'short' })}</strong>
                    {!day.eligible && <small>Closed</small>}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset disabled={busy}>
              <legend>Time of day</legend>
              <div className="preview-slots">
                {slots.map(value => (
                  <button
                    key={value}
                    type="button"
                    className="preview-option preview-slot"
                    aria-pressed={slot === value}
                    onClick={() => { setSlot(value); setReply(''); setError('') }}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="preview-actions">
              <button type="button" className="btn btn-primary" disabled={!date || busy} onClick={preview}>
                Preview message
              </button>
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={reload}>
                Reset
              </button>
            </div>
            {error && <p className="inline-error" role="alert">{error}</p>}
          </div>
          <aside className="preview-aside">
            <p className="eyebrow">Sample phrasing</p>
            <div className="preview-bubble">I missed my delivery. Can you try again?</div>
            <div aria-live="polite">
              {reply
                ? <div className="preview-bubble preview-answer">{reply}</div>
                : <p className="muted-note">Select a slot and preview the confirmation request here.</p>}
            </div>
            <small className="muted-note">Sample only. No message is sent and no delivery is booked.</small>
          </aside>
        </section>
      </main>
    </div>
  )
}
