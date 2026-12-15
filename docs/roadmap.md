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
   describes publication limits and rechecks arguments after hooks. The output schemas define result types. Pi records
   operations and recovers branch associations in separate modules. Continue splitting the remaining runtime by
   responsibility.
4. **Storage, review and browser foundations** (in progress). The viewer and document bridge compile from TypeScript.
   Long Pi sessions no longer block private review. A fresh check still reads the whole transcript to detect duplicate
   entry IDs on other branches. Find a way to avoid that scan without losing the check. SQLite now records publication,
   creation, checkout and attachment operations. Tests cover crashes, concurrent writers, exact retries and growing
   histories. SQLite also records durable references, version tombstones and cleanup receipts. A temporary pin file
   still tracks active uses. Remove remaining lifetime limits. Model private review and version placement explicitly.
   Demonstrate a local interactive chart, changing DOM, element annotation and automated inspection in an ordinary
   browser. Verify enforceable isolation before enabling authored scripts.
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

The JSON store rejected publication 21. With SQLite, a disposable Pi session published 25 versions and returned the
complete history in five pages. All 26 operations appeared across six pages. Retrying creation and the first publication
returned the original receipts without adding session entries or changing the selected version.

The SQLite run used one Vitest worker on an arm64 Mac with Node 24.21.0. The one-minute load average ranged from 146
to 186. Pi started in 204 ms after imports and created the artefact in 375 ms. Publication took 1.41 seconds for the
first version and 1.20 seconds for version 21. The median times for versions 6 to 10, 16 to 20 and 21 to 25 were 2.00
seconds, 857 ms and 1.18 seconds respectively. Median first-page reads at 1, 10 and 20 versions took 4.9 ms, 1.5 ms and
4.0 ms. The runs used different worker counts and the measurements varied with machine load.

Routine checks use temporary Pi and browser profiles on the local machine. Reserve a separate Linux environment for
explicit offline and distribution checks. The offline installation test checks package contents and dependencies.
Testing an exported document without network access is a separate check in milestone 12.

The browser tests now register Pi commands separately from the tests for extension registration. The previous hook
followed shared storage imports into the browser tests. The attachment change selected 120 Vitest files and 238 browser
cases. The hook now checks the SQLite worker and the publication namespace directly for this change. The combined
feature still needs the browser and installation checks.
