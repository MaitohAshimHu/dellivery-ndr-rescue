// First determine the Indian civil date. Use UTC only for arithmetic on that date.
const indianDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
})

export function deliveryWindow(now: Date) {
  const start = Date.parse(indianDate.format(now) + 'T00:00:00Z')
  return Array.from({ length: 4 }, (_, offset) => {
    const day = new Date(start + offset * 86_400_000)
    return { date: day.toISOString().slice(0, 10), eligible: day.getUTCDay() !== 0 }
  })
}
