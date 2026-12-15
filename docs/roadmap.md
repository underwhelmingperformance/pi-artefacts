# Delivery plan

The [architecture] describes the target design. Complete the redesign across existing behaviour before resuming product
features. Each milestone can include several independently testable commits.

[architecture]: architecture.md

## Milestones

1. **Development workflow** (complete). The contributor rules cover parallel worktrees, independent feature review and
   signed commits. The unfinished annotation changes remain available for the viewer milestone.
2. **Pi and verification** (complete). The extension uses Pi 1.10.0. Tests cover navigation, cancellation, permission
   prompts and tool discovery. The commit hook checks the staged files in a temporary checkout and selects local tests.
   The installed package has a separate test. The verification baseline below includes startup and publication timings.
3. **Domain boundaries and host lifecycle** (in progress). The public extension API has been removed. Effect manages
   static viewer ownership through startup, handoff, cancellation and failed shutdown. Pi branch selection now
   distinguishes startup, rebuilding and readiness. The authoring tool derives action types from the input schemas,
   describes publication limits and rechecks arguments after hooks. Split the remaining Pi runtime by responsibility and
   derive result types from the output schemas.
4. **Storage, review and browser foundations** (in progress). The viewer and document bridge compile from TypeScript.
   Long Pi sessions no longer block private review. A fresh check still reads the whole transcript to detect duplicate
   entry IDs on other branches. Find a way to avoid that scan without losing the check. Replace JSON metadata with
   indexed SQLite operations. Exercise crashes, concurrent writers, exact retries and growing histories. Remove the
   remaining lifetime limits. Model private review and version placement explicitly. Demonstrate a local interactive
   chart, changing DOM, element annotation and automated inspection in an ordinary browser. Verify enforceable isolation
   before enabling authored scripts.
5. **Independent architecture review**. Give fresh reviewers only the product requirements and working code once Pi,
   Effect ownership, SQLite publication and recovery, review and the interactive browser demonstration work together.
   Reconsider technology choices in light of the findings.
6. **Complete the conversion**. Move all existing operations to their owning modules. Remove superseded persistence,
   string scripts and duplicate controls once behaviour matches. Exercise recovery, navigation, publication, search,
   application data and private review through an installed Pi extension.
7. **Use the extension**. Build and revise an architecture diagram, a database visualisation, a progress dashboard and
   an interaction prototype. Check latency and recovery against the baseline. Correct problems before adding features.

8. **Viewer and annotations**. Provide responsive, keyboard-accessible light and dark layouts. Unify private review,
   autosave and conflict handling. Support document, element and cross-node Unicode text selection. Show the original
   version with a return action. Match unique targets with consistent evidence. For ambiguous matches, dim the page
   around numbered candidates and allow keyboard confirmation or manual placement. Keep missing targets recoverable.
9. **Send and reply**. Let users edit and delete unsent comments. Send an immutable selection to the intended Pi branch
   only on request. Recover uncertain deliveries without duplicates. Display replies on shared comments.
10. **Interactive artefacts**. Support offline libraries and live updates. Preserve reading position and the last good
    preview on failure. Report diagnostics and capture light and dark screenshots at 1280×800 and 390×844.
11. **Application documents**. Support local reads, edits, revision conflicts, backup and authorised deletion.
    Demonstrate separate page and agent permissions across navigation and restart.
12. **Library, cleanup and export**. Search and browse by origin, inspect usage and preview removals before
    confirmation. Protect retained and active versions. Default to self-contained static HTML. Require explicit
    activation for interactive HTML and explain the weaker isolation. Support PNG and PDF. Verify offline behaviour on
    an isolated Linux runner.
13. **Distribution**. Install the packed extension outside the checkout. Exercise the full author, revise, annotate,
    send, reopen, export and cleanup workflow on macOS and Linux across x64 and arm64. Document supported environments
    and any remaining limitations.

## Verification baseline

Vitest ran 247 files in 15 minutes 24 seconds with four workers on an arm64 Mac with Node 24.21.0 and pnpm 12.11.2. The
installed extension test took 38 seconds with a populated pnpm store. Both measurements include contention from other
work on the machine. Record the worker count and machine load when comparing future runs.

A disposable Pi session took 803 ms to start after imports. Creating an HTML artefact took 385 ms. Publishing a single
`index.html` took 1.49 seconds for the first version. The median publication time was 3.04 seconds for versions 6 to 10
and 2.68 seconds for versions 16 to 20. Fetching the first version five times gave median latencies of 7 ms, 37 ms and 3
ms with 1, 10 and 20 versions respectively. The variation makes these measurements unsuitable for estimating a growth
rate.

The JSON store rejected publication 21. Repeat the same sequence with SQLite, check that version 21 publishes, then page
back through the history and retry the first operation. The retry must return the original receipt.

Routine checks use temporary Pi and browser profiles on the local machine. Reserve a separate Linux environment for
explicit offline and distribution checks. The offline installation test checks package contents and dependencies.
Testing an exported document without network access is a separate check in milestone 12.

The hook selected 24 Vitest files and 245 browser cases for a branch selection change. An authoring tool change selected
10 Vitest files and 185 browser cases. The private review tests load the entire extension to register Pi commands.
Separate the tests for extension registration from the tests for browser interactions so a change to the authoring tool
need not repeat the private review suite. Keep coverage of the installed extension and its commands.
