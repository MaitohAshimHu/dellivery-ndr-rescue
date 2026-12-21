# Working agreement

Use the same project rules with any coding assistant. Start with this file, README.md, docs/PLAN.md and the active phase only. Read relevant parts of ARCHITECTURE.md, docs/DECISIONS.md and docs/SECURITY.md as needed.

## Resume

- Use a handoff supplied by the operator. Read or edit an external handoff file only when the operator or launcher explicitly provides it. A standalone clone needs only Git, test results and the public phase checklists.
- Run `git status --short --branch`, inspect staged and unstaged changes and the latest commits if any. Check the implementation against the handoff. Preserve local changes and flag disagreements.
- Name the next unchecked outcome, its relevant files and a small failing test. In review mode, give findings only. When asked to implement, keep one outcome in scope.

## Work

- Explain the state transition, external effects and failure handling. Keep TypeScript strict and prefer small functions. Do not add frameworks for a single task.
- Use synthetic fixtures. Never read .env, private pilot records, chat logs or credentials into a model. Never expose a key in a URL, error, browser bundle, screenshot or log. Skip real TMS calls, external posting and Git pushes unless explicitly requested.
- Preserve the evaluator routes and keys exactly. UI and eval must use one conversation service. Validate proposals in code, confirm business actions and persist one immutable action before retries. STOP suppresses further outreach immediately.
- Never silently substitute a date or announce a successful booking without confirmation from the transport system. Uncertain writes belong in the ops queue for reconciliation.

## Finish

Run the focused tests, then `npm run check` and `npm run smoke` when appropriate. Give actual results and untested limits. Update the phase checklist with evidence, README feature status and AI log when affected. Log material changes of approach in docs/DECISIONS.md. Update the supplied private handoff if write access was granted. Otherwise return a short replacement handoff in chat. Never create a second status file in the repo. Leave the commit decision to the operator unless instructed.
