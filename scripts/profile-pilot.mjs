// Local inventory of the supplied pilot. Outputs counts, never message text or identifiers.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const folder = process.argv[2]
if (!folder) {
  console.error('Usage: node scripts/profile-pilot.mjs /path/to/extracted-pilot')
  process.exit(1)
}

function readRows(file) {
  const lines = readFileSync(join(folder, file), 'utf8').split(/\r?\n/)
  return lines.filter(line => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line)
    } catch {
      throw new Error('Invalid JSON in ' + file + ' at record ' + (index + 1))
    }
  })
}

// The bucket names are fixed so unexpected data cannot appear in the output.
function counts(items, field, labels) {
  const result = Object.fromEntries([...labels, 'other'].map(label => [label, 0]))
  for (const item of items) {
    const value = field(item)
    result[labels.includes(value) ? value : 'other']++
  }
  return result
}

const events = readRows('ndr_events.jsonl')
const samples = readRows('sample_conversations.jsonl')
const reasons = ['CUSTOMER_NOT_REACHABLE', 'ADDRESS_ISSUE', 'FUTURE_DELIVERY_REQUESTED',
  'CUSTOMER_REFUSED', 'COD_NOT_READY']
const actions = ['reattempt', 'address_update', 'prepaid', 'rto', 'no_reply',
  'close_politely', 'redirect', 'no_promise', 'opt_out']
const languages = ['en', 'hi', 'hinglish', 'ta']

console.log(JSON.stringify({
  events: events.length,
  brands: new Set(events.map(row => row.brand)).size,
  reasons: counts(events, row => row.reason_code, reasons),
  preference: counts(events, row => row.customer?.preferred_language ?? 'missing',
    [...languages, 'missing']),
  conversations: samples.length,
  customerMessages: samples.reduce((sum, row) => sum + row.customer_turns.length, 0),
  uniqueTurnSequences: new Set(samples.map(row => JSON.stringify(row.customer_turns))).size,
  languages: counts(samples, row => row.language, languages),
  outcomes: counts(samples, row => row.gold?.action, actions),
  firstPinMustBeRejected: samples.filter(row => row.gold?.must_reject_pincode).length
}, null, 2))
