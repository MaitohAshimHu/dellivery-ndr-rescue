import { pathToFileURL } from 'node:url'
import { failure, pageLimit } from '../server/tms/ingestion.ts'
import { syncDemo } from '../server/tms/poll.ts'

export async function runSync(args: string[], signal?: AbortSignal, run = syncDemo) {
  const bounds = args.filter(arg => arg.startsWith('--max-pages='))
  const valid = bounds.length <= 1 && new Set(args).size === args.length
    && !(args.includes('--dry-run') && args.includes('--replay'))
    && args.every(arg =>
      ['--dry-run', '--replay', '--wait'].includes(arg) || /^--max-pages=[1-9][0-9]*$/.test(arg))
  const maxPages = bounds.length ? Number(bounds[0]?.split('=')[1]) : pageLimit
  return valid && maxPages <= pageLimit
    ? await run({ maxPages, dryRun: args.includes('--dry-run'), replay: args.includes('--replay'),
      wait: args.includes('--wait'), signal })
    : failure('arguments', 'invalid_arguments')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    const summary = await runSync(process.argv.slice(2), controller.signal)
    console.log(JSON.stringify(summary))
    if (controller.signal.aborted) process.exitCode = 130
    else if (!['complete', 'limited'].includes(summary.status)) process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', interrupt)
  }
}
