// One read with your own tenant. Never print values, identifiers, bodies or headers.
import { pathToFileURL } from 'node:url'
import { readNdrJson } from '../server/tms/read-json.ts'
import { isValidApiKey } from '../server/tms/request-values.ts'

export async function probeTms(key, request = fetch, report = console.log) {
  if (!isValidApiKey(key)) {
    report('invalid_credential')
    return 1
  }
  const result = await readNdrJson(request, key, { status: 'open', per_page: '1' }, 5000)
  if (result.status !== undefined) report('HTTP', result.status)
  if (result.kind !== 'ok') {
    report(result.kind)
    if (result.status === 429) report('Respect Retry-After before trying again.')
    return 1
  }
  const json = result.body
  if (!json || typeof json !== 'object') {
    report('malformed_response')
    return 1
  }
  const fields = ['data', 'items', 'events', 'results', 'ndrs', 'next_page', 'page', 'total']
  const found = fields.filter(name => Object.hasOwn(json, name))
  report('Known fields present:', Array.isArray(json) ? 'array response' : found.join(', ') || 'unrecognized envelope')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await probeTms(process.env.TMS_API_KEY)
}
