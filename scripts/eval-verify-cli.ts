import { parseOptions, verifyEvaluator } from './eval-verify.ts'
import type { Summary } from './eval-verify.ts'
import { verifyActionEvaluator } from './eval-verify-actions.ts'
import { sandboxActionFixtureProvider, sandboxFixtureProvider } from './eval-verify-sandbox.ts'

const options = parseOptions(process.argv.slice(2))
let summary: Summary
if (!options) summary = { ok: false, failure: 'invalid_arguments' }
else if (options.synthetic && options.allowWrite) {
  try {
    const { verifyLocalFixture } = await import('./eval-verify-local.ts')
    summary = await verifyLocalFixture(options)
  } catch {
    summary = { ok: false, failure: 'synthetic_database_unavailable' }
  }
} else if (options.case && options.case !== 'reattempt') {
  summary = await verifyActionEvaluator(options.case, options,
    { primary: process.env.TMS_API_KEY, secondary: process.env.EVAL_VERIFY_SECOND_TMS_API_KEY,
      optOut: process.env.EVAL_VERIFY_OPTOUT_TMS_API_KEY },
    { provider: sandboxActionFixtureProvider() })
} else {
  summary = await verifyEvaluator(options, { primary: process.env.TMS_API_KEY, secondary: process.env.EVAL_VERIFY_SECOND_TMS_API_KEY },
    { provider: sandboxFixtureProvider() })
}
console.log(JSON.stringify(summary))
if (!summary.ok) process.exitCode = 1
