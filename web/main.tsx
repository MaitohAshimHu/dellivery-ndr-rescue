import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { slots } from '../shared/contracts.ts'
import './style.css'

type Day = { date: string, eligible: boolean }
type Slot = typeof slots[number]

function format(date: string, options: Intl.DateTimeFormatOptions) {
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-IN', { ...options, timeZone: 'UTC' })
}

function App() {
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
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, slot }),
      })
      const data = await res.json()
      if (!res.ok) return setError(data.error || 'Please reset and try again.')
      const label = format(data.date, { weekday: 'long', day: 'numeric', month: 'long' })
      setReply('Would you like us to try again on ' + label + ' in the ' + data.slot + '?')
    } catch { setError('The API did not reply. Please try again.') }
    finally { setBusy(false) }
  }

  return <>
    <header><div className="top">
      <div className="brand"><span className="mark" aria-hidden="true">D</span> Dellivery <span className="sub">NDR Rescue</span></div>
      <span className="mode">Preview only</span>
    </div></header>
    <main>
      <div className="eyebrow">Re-attempt scheduling</div>
      <h1>Find a delivery slot</h1>
      <p>Check the next four calendar days in India. Sundays are unavailable.</p>
      <section className="sheet">
        <div className="settings">
          <fieldset disabled={busy}>
            <legend>Delivery date <small>IST</small></legend>
            <div className="days">
              {days.map(day => <button key={day.date} disabled={!day.eligible}
                aria-pressed={date === day.date}
                onClick={() => { setDate(day.date); setReply(''); setError('') }}>
                {format(day.date, { weekday: 'short' })}
                <strong>{format(day.date, { day: 'numeric', month: 'short' })}</strong>
                {!day.eligible && <small>Closed</small>}
              </button>)}
            </div>
          </fieldset>
          <fieldset disabled={busy}>
            <legend>Time of day</legend>
            <div className="slots">{slots.map(value =>
              <button key={value} aria-pressed={slot === value}
                onClick={() => { setSlot(value); setReply(''); setError('') }}>{value}</button>)}
            </div>
          </fieldset>
          <div className="actions">
            <button className="primary" disabled={!date || busy} onClick={preview}>Preview message <span>→</span></button>
            <button className="reset" disabled={busy} onClick={reload}>Reset</button>
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
        <aside>
          <div className="eyebrow">Customer chat</div>
          <div className="bubble">I missed my delivery. Can you try again?</div>
          <div aria-live="polite">
            {reply ? <div className="bubble answer">{reply}</div> :
              <p className="hint">Select a slot and preview the confirmation request here.</p>}
          </div>
          <small>Sample conversation · No message sent or delivery booked.</small>
        </aside>
      </section>
    </main>
  </>
}
createRoot(document.getElementById('root')!).render(<App />)
