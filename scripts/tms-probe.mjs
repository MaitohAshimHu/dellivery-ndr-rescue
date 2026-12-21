// One read with your own tenant. Never print values, identifiers, bodies or headers.
const key = process.env.TMS_API_KEY?.trim()
if (!key) {
  console.error('Set TMS_API_KEY in the ignored .env first.')
  process.exit(1)
}
const url = new URL('https://d2fx6o52qv8n2b.cloudfront.net/v1/ndr')
url.searchParams.set('status', 'open')
url.searchParams.set('per_page', '1')
try {
  const result = await fetch(url, {
    headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  console.log('HTTP', result.status)
  if (!result.ok) {
    if (result.status === 429) console.log('Respect Retry-After before trying again.')
    process.exitCode = 1
  } else {
    const json = await result.json()
    const fields = ['data', 'items', 'events', 'results', 'ndrs', 'next_page', 'page', 'total']
    const found = fields.filter(name => Object.hasOwn(json, name))
    console.log('Known fields present:', Array.isArray(json) ? 'array response' : found.join(', ') || 'unrecognized envelope')
  }
} catch {
  console.error('Sandbox read failed or timed out. No shipment was changed.')
  process.exitCode = 1
}
