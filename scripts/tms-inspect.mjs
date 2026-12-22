import { pathToFileURL } from 'node:url'
import { isValidApiKey, retryAfterSeconds } from '../server/tms/request-values.ts'

const origin = 'https://d2fx6o52qv8n2b.cloudfront.net'
const recordFields = ['data', 'items', 'events', 'results', 'ndrs', 'ndr', 'records', 'record', 'shipments', 'shipment']

// Candidate schema names only. Unknown keys may contain customer data.
const schemaFields = [
  ...recordFields, 'next_page', 'page', 'total', 'per_page', 'id', 'ndr_id', 'awb', 'awb_number',
  'shipment_id', 'order_id', 'tenant_id', 'brand', 'brand_id', 'brand_name', 'status',
  'reason', 'reason_code', 'reason_description', 'ndr_reason', 'attempt_number', 'attempt_count',
  'attempted_at', 'last_attempt_at', 'created_at', 'updated_at', 'customer', 'customer_details',
  'name', 'customer_name', 'phone', 'customer_phone', 'mobile', 'email', 'language',
  'preferred_language', 'customer_language', 'address', 'customer_address', 'delivery_address',
  'line1', 'line2', 'landmark', 'city', 'state', 'pin', 'pincode', 'postal_code',
  'payment_mode', 'payment_type', 'cod_amount', 'order_value', 'delivery_date', 'delivery_slot',
]

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    const shapes = new Map()
    for (const item of value) {
      const shape = describe(item)
      shapes.set(JSON.stringify(shape), shape)
    }
    return { type: 'array', items: [...shapes.values()] }
  }
  if (typeof value !== 'object') return typeof value

  const fields = {}
  for (const name of schemaFields) {
    if (Object.hasOwn(value, name)) fields[name] = describe(value[name])
  }
  return { type: 'object', fields }
}

// The exact provider grammar is unverified. Only use bounded identifier tokens.
function awbText(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) return value
}

function* awbs(value) {
  if (Array.isArray(value)) {
    for (const item of value) yield* awbs(item)
    return
  }
  if (value === null || typeof value !== 'object') return

  if (Object.hasOwn(value, 'awb')) {
    const awb = awbText(value.awb)
    if (awb !== undefined) yield awb
  }
  for (const name of recordFields) {
    if (Object.hasOwn(value, name)) yield* awbs(value[name])
  }
}

export async function inspectTms(apiKey, request = fetch, report = line => console.log(JSON.stringify(line))) {
  if (!isValidApiKey(apiKey)) return 1

  async function read(params) {
    const url = new URL('/v1/ndr', origin)
    url.search = new URLSearchParams(params).toString()
    const response = await request(url, {
      method: 'GET', headers: { Authorization: 'Bearer ' + apiKey },
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    report({ http_status: response.status })
    if (response.status === 429 && !response.redirected) {
      const seconds = retryAfterSeconds(response.headers.get('Retry-After'))
      if (seconds !== undefined) report({ retry_after_seconds: seconds })
    }
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {})
      throw new Error()
    }

    const body = await response.json()
    report({ schema: describe(body) })
    return body
  }

  try {
    const open = await read({ status: 'open', per_page: '1' })
    const awb = awbs(open).next().value
    if (awb === undefined) {
      report({ awb_found: false })
      return 1
    }

    const filtered = await read({ awb })
    const matching = awbs(filtered).some(value => value === awb)
    report({ matching_awb: matching })
    return matching ? 0 : 1
  } catch {
    // The status, when available, has already been reported. Exceptions may contain PII.
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await inspectTms(process.env.TMS_API_KEY)
}
