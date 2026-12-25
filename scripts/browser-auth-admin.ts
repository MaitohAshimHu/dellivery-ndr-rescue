import { Writable } from 'node:stream'
import { createInterface } from 'node:readline/promises'
import { createPool } from '../server/db.ts'
import { pruneBrowserAuth } from '../server/persistence/browser-customers.ts'
import { provisionOperator } from '../server/persistence/browser-operators.ts'

async function promptPassword() {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('Use an interactive terminal')
  const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
  const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 })
  const cancelled = new AbortController()
  terminal.on('SIGINT', () => cancelled.abort())
  terminal.on('close', () => cancelled.abort())
  try {
    process.stderr.write('Operator password (hidden): ')
    const password = await terminal.question('', { signal: cancelled.signal })
    process.stderr.write('\nRepeat password (hidden): ')
    const confirmation = await terminal.question('', { signal: cancelled.signal })
    if (password !== confirmation) throw Error('Passwords differ')
    return password
  } finally {
    terminal.close()
    process.stderr.write('\n')
  }
}

async function main() {
  const [action, tenant, username, ...extra] = process.argv.slice(2)
  if (action === 'prune' && tenant === undefined) {
    const pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
    try { console.log(`Expired browser records removed: ${await pruneBrowserAuth(pool)}`) }
    finally { await pool.end() }
  } else if (action === 'provision' && tenant && username && extra.length === 0) {
    const password = await promptPassword()
    const pool = createPool({ statement_timeout: 2500, lock_timeout: 1500 })
    try {
      await provisionOperator(pool, tenant, username, password)
      console.log('Operator provisioned.')
    } finally {
      await pool.end()
    }
  } else {
    console.error('Usage: node scripts/browser-auth-admin.ts provision <demo-tenant> <username> | prune')
    process.exitCode = 1
  }
}

main().catch(() => {
  console.error('Browser authentication administration failed. Check the database target, tenant, username and password requirements.')
  process.exitCode = 1
})
