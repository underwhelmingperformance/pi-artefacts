# pi-artefacts

A Pi extension for local HTML artefacts. Target Pi 1.5.0.

## Development

- Use Node 24.15 or later in the 24.x series, or Node 26 or newer, and the pnpm version pinned in `package.json`.
- Add or change dependencies with pnpm. Keep host-provided Pi packages and TypeBox as wildcard peers, with pinned
  development dependencies when needed.
- Run `pnpm check` before every commit, plus the integration, browser and package tests that apply to the change.
- Commit verified work in logical slices. After each commit, request a fresh context-blind review and fix every valid
  finding. Repeat until no medium-or-higher findings remain.
- Put later fixes into the introducing commit with `--fixup` and autosquash. Keep the final commit series independently
  valid.
- Stage explicit paths. Do not commit research checkouts, generated output or local runtime state.

## Code

- Use explicit types, small domain models, guard clauses and early returns.
- Use typed errors and preserve causes as errors. Do not replace an error with a string field or branch on rendered
  error text.
- Keep stable serialised failure codes at protocol boundaries separate from internal error types.
- Validate untrusted input at service entry, including input already processed by Pi hooks. Validate structured tool
  output against its schema.
- Keep `index.ts` and other re-export modules free of application logic.
- Use tabs in source files, sorted imports and the configured 120-column format. Use spaces in Markdown code examples.
  Wrap Markdown prose with Oxfmt and keep Markdown lint clean. Do not weaken lint rules to accommodate code.
- Inject side-effectful interfaces into their consumers, including filesystem operations, environment/configuration
  reads, clocks, timers, subprocesses, network access and browser operations. Keep concrete host implementations at
  composition boundaries. Introduce small interfaces with their actual consumers, not a speculative general framework.
- Use semantic HTML, Tailwind and shared design tokens for trusted browser UI. Provide keyboard operation and responsive
  light/dark layouts.
- Give each persisted fact one authoritative source. Make the relationship between that source and any copies explicit.
  Add records, states and abstractions only when an implemented operation needs them.

## Tests

- Use Vitest and red/green TDD wherever behaviour permits.
- Assert complete structured results with `toStrictEqual`. Use parameterised tests for repeated cases.
- Test observable behaviour and typed errors. Do not test source text, implementation spelling or private structure.
- Fix flaky tests at their cause before accepting the affected work. A successful retry is not a fix. Do not skip,
  quarantine, weaken assertions or increase timeouts to hide nondeterminism.
- Use injected clocks and schedulers or Vitest fake timers as appropriate. Do not depend on elapsed wall-clock time,
  sleeps, machine speed or scheduler luck. Coordinate races and readiness with explicit barriers, completion promises,
  observable state or process messages.
- Give unit tests controlled dependencies. Do not use ambient process state or global/module replacement as a substitute
  for dependency injection. Restore fake timers and test doubles after each test.
- Keep required integration tests against real filesystem, kernel-lock, native, browser and packed-package
  implementations. Wire those implementations through the same interfaces, use isolated resources and await explicit
  completion.
- Keep timeout policy in the shared test-runner configuration. Do not add per-test timeouts or subprocess watchdog
  timers. Register spawned processes with harness cleanup.
- Do not skip required tests or permit an empty test suite to make a check pass.
- Test the packed package from an unrelated directory. Do not rely on undeclared dependencies or repository-only assets.

## Runtime boundaries

- Published versions are immutable. Preserve compare-and-swap checks, operation identity and recoverable commit
  receipts.
- Bind mutations and feedback to the correct session, branch and binding generation. Never silently reroute feedback
  after a lifecycle change.
- Generated documents are untrusted. Keep trusted controls and host capabilities outside their frame.
- A probe is compatibility evidence, not a network boundary. Require enforceable browser policy before authored scripts
  run.
- Use supported local filesystems and kernel-backed locks. Never reclaim a live or paused owner's lock through heartbeat
  expiry.
- Keep exports local. Static HTML is the default; interactive exports must explain their weaker isolation and require
  activation.

## Prose and commits

- Use British English and the term artefact consistently.
- Describe the current project directly. Do not include a project-origin narrative.
- Add comments only for hidden maintenance constraints. Put change rationale in commit messages.
- Use imperative commit subjects and wrap bodies at 72 columns. Explain the problem and why the change addresses it.
