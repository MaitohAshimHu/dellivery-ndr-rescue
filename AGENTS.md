# Repository guidelines

Start with this file, [README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/verification.md](docs/verification.md). Consult [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/SECURITY.md](docs/SECURITY.md) as needed.

## Engineering rules

- Keep TypeScript strict and prefer small functions. Do not add frameworks for a single task.
- Preserve the evaluator routes and keys exactly. UI and evaluator routes must share one conversation service.
- Validate proposals in code, confirm business actions explicitly and persist one immutable action before retries.
- STOP suppresses further outreach immediately, including during human ownership.
- Never silently substitute a date or announce a successful booking without provider confirmation. Uncertain writes belong in the operations review queue.

## Safety and privacy

- Use synthetic fixtures only. Never read `.env`, private datasets, chat logs or credentials into a model.
- Never expose a key in a URL, error, browser bundle, screenshot or log.
- Do not make real TMS calls, external posts or Git pushes unless explicitly requested.

## Documentation and verification

- Keep public docs aligned with actual implementation and verified evidence. Clearly distinguish local, synthetic, sandbox-verified and hosted behavior.
- Maintain one concise AI Usage Log entry per IST calendar day in [README.md](README.md#ai-usage-log), keeping development assistance separate from runtime Gemini usage.
- Preserve the two-page limit on [docs/discovery.md](docs/discovery.md). Log material changes of approach in [docs/DECISIONS.md](docs/DECISIONS.md).
- Never include credentials, raw records, customer PII or internal notes in public documentation.
- Run focused tests, then `npm run check` and `npm run smoke` when appropriate. Report actual results and untested limits.
- Leave commit decisions to the operator unless instructed.
