# Delivery plan

The [architecture] describes the target design. Complete the redesign across existing behaviour before resuming product
features. Each milestone can include several independently testable commits.

[architecture]: architecture.md

## Milestones

1. **Development workflow** (complete). The contributor rules cover parallel worktrees, independent feature review and
   signed commits.
2. **Pi and verification** (complete). The extension uses Pi 1.10.0. Tests cover navigation, cancellation, permission
   prompts and tool discovery. The commit hook checks the staged files in a temporary checkout and selects local tests.
   The installed package has a separate test. The verification baseline below includes startup and publication timings.
3. **Domain boundaries and host lifecycle** (implemented). The public extension API has been removed. Effect manages
   static viewer ownership through startup, handoff, cancellation and failed shutdown. Pi branch selection now
   distinguishes startup, rebuilding and readiness. The authoring tool derives action types from the input schemas,
   describes publication limits and rechecks arguments after hooks. The output schemas define result types. Pi records
   operations and recovers branch associations in separate modules. PiAppData owns application data grants and
   approvals. PiPrivateReview checks which branch and recipient may use each review, cancels stale requests and waits
   for active commands to finish on shutdown. The runtime retries failed viewer shutdown after session replacement.
   Capture cleanup checks the original branch before applying an approval and recovers an existing receipt if another
   session has already completed the cleanup.
4. **Storage, review and browser foundations** (implemented). SQLite records publication, creation, checkout,
   attachment, retention, active use, cleanup, review drafts, annotations and application documents. Tests cover
   crashes, concurrent writers, exact retries and growing histories. The viewer and document bridge compile from
   TypeScript. In a browser test, the user opens a chart with the keyboard, annotates a data point and locates the point
   again after collapsing the chart. The example uses native HTML controls with authored scripts disabled.
5. **Independent architecture review** (complete). Two independent reviewers assessed the combined implementation. Keep
   the single Pi extension, plain TypeScript domain models, Effect for host resource ownership, SQLite in a worker, and
   immutable files for published content.
6. **Complete the conversion** (implemented). The domain modules decide how to place annotations, edit private drafts,
   send feedback and retry replies. SQLite checks the latest records and commits the decisions. Review edits and
   recovery use the same operations. Publication checks data access against the requested base version. A failed attempt
   cannot overwrite an earlier result. The library coordinates approval and recovery for file removal.
7. **Use the extension** (trials complete). The four trials below cover creation, revision, opening and retries. Narrow
   previews now preserve diagram spacing and short table labels. A compact toolbar leaves most of the opening screen for
   the artefact.
8. **Viewer and annotations** (implemented). The viewer supports keyboard navigation in light, dark and forced colours.
   Users can comment on the whole artefact, an element or a passage across text nodes. The viewer saves drafts privately
   and lets users resolve conflicting edits. Earlier comments link to the original version. On a revision, users can
   compare highlighted matches by keyboard or choose a replacement. Each placement applies only to that revision.
9. **Send and reply** (implemented). Users can edit and delete private comments. Send shows the selected comments and
   their targets before adding them to the paired Pi conversation. Check delivery compares the live conversation and
   saved session before marking a batch as sent or returning missing comments to private editing. Pi can answer a shared
   comment on the receiving branch. The viewer displays replies in pages, newest first.
10. **Interactive artefacts** (implemented). The native viewer offers **Run** for the selected version with its offline
    libraries. It reports HTML diagnostics and checks browser support before loading authored scripts. **Follow**
    preserves the reading position across revisions and keeps the last successful preview on failure. The Pi tool
    reports runtime diagnostics and captures light and dark screenshots at 1280×800 and 390×844.
11. **Application documents** (implemented). **Run with data** requests permission for one run of the selected version.
    Pages can read and edit local documents, with revision checks for updates and deletions. Agent reads need separate
    approval. Tests cover backup, authorised deletion and conflicts. Reopening a saved session preserves the documents
    and requires fresh approval for both the page and the agent.
12. **Library, cleanup and export** (implemented). Users can search by origin, inspect usage and approve removal of
    temporary draft copies and publication staging files. Removal preserves working drafts and published versions.
    Static HTML is the default. Interactive HTML requires explicit activation and explains the weaker isolation. PNG and
    PDF are also available. Both HTML formats passed the offline tests on isolated Linux.
13. **Distribution** (verification in progress). The installed workflow creates a draft, publishes two versions, sends a
    comment, reopens the session, exports the revision and removes temporary files. The workflow passed on macOS arm64,
    Linux arm64 and emulated Linux x64. CI includes an Intel Mac. That run still needs verification.

## Findings from the architecture review

TypeScript checks the result and approval type for each database request. If the worker exits, the next request reopens
the existing database. An interrupted mutation still needs a receipt check before retry. Usage reporting scans drafts
and library bundles without a limit on the number of either. SQLite indexes both the complete operation history and each
status. Pi checks whether the active branch contains the corresponding references and the entries that authorised the
operations. A change to the listing invalidates the cursor. Unrelated conversation entries leave it valid. Binding
recovery skips operations already checked on the active branch. Pi checks up to 32 branch references per database
request and continues until it has read the branch. The authoring tool describes the request limits and tells Pi how to
request the next page.

Pi users can list open viewers and close a specific URL with `/artefacts close`. Closing a tab leaves other tabs
connected. If Pi cannot return a valid preview receipt, the extension closes the viewer. At startup Pi checks for
abandoned version pins. Only the store's lock provider can establish that an owner released its lease.

Application data backups stream to a private JSON file. The reader checks each document and the file checksum on retry.
An edit during capture invalidates the remaining pages. The extension discards the partial file.

Publishing and reading the current binding still walk the active branch. When Pi 1.10.0 reports that the path includes
every entry, the extension can skip a separate search for operations on other branches. A fresh private review check
still reads the transcript to detect duplicate entry IDs because Pi provides no revision that covers edits across the
entire session tree.

Historical forks start from the selected published version. When the Pi terminal clones the latest saved conversation,
the user can also copy unpublished edits. SQLite keeps the approved files until the new draft is ready. A retry uses
those files even if the original has changed. Unattended forks start from the selected version.

An unpublished artefact has no snapshot at each conversation entry. A fork copies its current draft only while the
artefact remains unpublished. If the original has since been published, Pi warns the user and skips that draft. Recovery
can still use a copy that the fork saved before publication.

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

The installed extension test simulates an interruption after SQLite commits a publication but before Pi records the
reference. The test reopens the same session and requests reconciliation. The saved transcript and the active branch
then contain exactly one copy of the original publication reference.

The SQLite run used one Vitest worker on an arm64 Mac with Node 24.21.0. The one-minute load average ranged from 146
to 186. Pi started in 204 ms after imports and created the artefact in 375 ms. Publication took 1.41 seconds for the
first version and 1.20 seconds for version 21. The median times for versions 6 to 10, 16 to 20 and 21 to 25 were 2.00
seconds, 857 ms and 1.18 seconds respectively. Median first-page reads at 1, 10 and 20 versions took 4.9 ms, 1.5 ms and
4.0 ms. The runs used different worker counts and the measurements varied with machine load.

On Linux arm64 the package test ran in an offline container with Node 24.22.3 and pnpm 12.11.2. It installed the package
in a separate directory and used a temporary session to exercise private review, including saving and closing a draft. A
test helper received the desktop URL. No user directories were mounted. This test does not exercise a real desktop
browser or offline exports.

## Product trials

Four disposable Pi sessions used the native authoring tool to publish and revise a parcel tracking diagram, a lending
database visualisation, a cycle path dashboard and a desk booking prototype. Each session opened both versions in a
headless browser at 1280×800 in light mode and 390×844 in dark mode. The prototype used nested HTML disclosures with
keyboard input. The trials used local examples without model calls or authored JavaScript.

All eight publications returned the original receipt on retry without adding transcript entries. With one browser worker
and a one-minute load average of 102 to 103, median publication times were 638 ms for the first version and 405 ms for
the revision. The median times from requesting a viewer to seeing its contents were 351 ms and 547 ms respectively.
Retries took 16 ms and 20 ms. These timings cover different documents from the storage baseline.

The artefact began 517 pixels below the top of the phone viewport and 347 pixels below the top of the desktop viewport.
The viewer now displays the title and version once and explains the limitations under **Scripts off**. The same eight
publications now start at 138 pixels on the phone and 95 pixels on the desktop. In the desktop layout, long comments
scroll independently of the artefact.

## Test selection

Routine checks use temporary Pi and browser profiles on the local machine. Reserve a separate Linux environment for
explicit offline and distribution checks. The offline installation test checks package contents and dependencies.
Testing an exported document without network access is a separate check in milestone 12.

The browser tests now register Pi commands separately from the tests for extension registration. The previous hook
followed shared storage imports into the browser tests. The attachment change selected 120 Vitest files and 238 browser
cases. The hook now checks the SQLite worker and the publication namespace directly for this change. The combined
feature still needs the browser and installation checks.

Changes to the Pi review session select the command and lifecycle suites. These cover private draft recovery, a branch
switch, a lost submission response, an interrupted review and a read of pins from an earlier version. The viewer and its
shared test fixture still select the layout tests. Linux CI runs all private review specs.

The Pi workflow tests use small files at the eight offline library entry points. These tests exercise publication,
storage and review without copying the full library bundle into every temporary store. Tests of the library catalogue
and the installed extension still use the packaged files. Changing the shared library fixture runs all the browser specs
that use it.

Adding a browser script no longer requires a change to the package manifest. The hook checks the browser build against
Pi, the renderer, the server, the preview service, every browser workflow and the installed extension. The hook selected
95 of 267 Vitest files for **Follow** and 103 of 273 for **Run with data**. The two runs took 289 and 315 seconds
respectively in Vitest with two workers. The full Vitest run for the screenshot dependency took 571 seconds. The runs
overlapped with other work. The browser and installation times are separate.

For a change to private draft decisions, the hook selected 16 Vitest files and the same six browser specs. Following
shared imports had selected 173 Vitest files. The full check after the domain conversion ran 277 Vitest files in 11
minutes 31 seconds with two workers on an arm64 Mac. The one-minute load average was 69 at the start and 30 at the end.
The installed package test took nine seconds with a populated pnpm store.
