# pi-artefacts

A Pi extension for local HTML artefacts. Use the Pi SDK version pinned in `package.json`.

## Development

- Use Node 24.15 or later in the 24.x series, or Node 26 or newer, and the pnpm version pinned in `package.json`.
- Add or change dependencies with pnpm. Keep host-provided Pi packages and TypeBox as wildcard peers, with pinned
  development dependencies when needed.
- The main session coordinates parallel subagents on independent changes, reviews the combined work and integrates it.
  Use separate worktrees with a shared pnpm store and separate build outputs. Preserve unrelated work.
- Commit verified work in small, signed, independently valid changes. Stage explicit paths. Keep history linear. Use
  `--fixup=<commit>` or `--fixup=amend:<commit>` and autosquash corrections into the introducing commit. Recheck the
  final diff and signatures after rewriting history.
- At each completed feature, request a fresh context-blind review of the complete change against its requirements. Give
  reviewers the scope and requirements without prior findings or preferred solutions. Verify and correct valid findings.
  Repeat with fresh reviewers until none find a medium or higher severity problem introduced by the feature. Report
  unrelated defects separately. If findings recur, reconsider the design or split the feature.
- Keep user instructions in `README.md`, design decisions in `docs/architecture.md` and progress in `docs/roadmap.md`.
- Do not commit research checkouts, generated output or local runtime state.

## Verification

- Use the staged hook for each commit. Check the index, including both paths of renames and deletions. Run the focused
  tests for the changed modules and tests selected by explicit browser, native and packaging rules. Broaden the
  selection for unknown inputs. A shared storage dependency alone does not require the browser or package suite.
- Run `pnpm check` at feature completion and in CI. Exercise the affected workflows in the browser on the combined
  feature. Run the installed package test for changes to packaging, dependencies or build outputs, including the SQLite
  worker.
- When rebasing verified commits, compare each replayed tree with its tested revision. Reuse a passing result when its
  source, dependencies, test fixtures, build inputs and environment are unchanged. Run affected checks for any
  differences, including conflict resolutions. If the impact is unclear, run the full relevant suite. Check the combined
  feature once and verify the final tree and signatures.
- Run `pnpm test:integration:offline` manually on an isolated Linux runner once export support is available. Check
  offline exports before release. An offline package install tests dependency availability, not export behaviour.

## Architecture

- Keep a single extension with modules organised by product responsibility. Model valid states and transitions in pure
  TypeScript. Keep Pi, the DOM, SQL and Effect out of domain decisions. Give each module control of its own data.
- Use Effect for host resource ownership, cancellation and typed failures. Wait for actual shutdown before releasing
  resources. Compile browser code from TypeScript. Decode requests and responses at each trust boundary.
- Use SQLite for structured local state and files for editable drafts, immutable payloads, libraries and exports. The
  on-disk format can change freely before release. Do not add migration or dual-write code.
- Paginate growing collections. Document and expose per-request limits in the tool schema and guidance. Do not cap
  lifetime history, operation counts or aggregate store size.
- Use the user's normal browser for viewing. Reserve managed headless browsers for checks, tests and exports. Keep
  unsent review text private. Only an explicit Send shares feedback with Pi.
- Build for the Pi authoring tool and user commands. Defer a public extension API until another client needs it.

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
- Isolate every test from real user state. Use temporary homes, Pi settings, sessions, stores and browser profiles. Do
  not read or change the user's configuration, credentials or Keychain. Give child processes only the environment they
  need. Run ordinary checks locally. Reserve isolated Linux environments for explicit verification.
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
