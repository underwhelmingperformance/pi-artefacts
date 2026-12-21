# Delivery plan

Milestones 1 to 13 delivered the [architecture] and the first implementation. The December 2026 walkthrough exposed
problems across those milestones. For example, a reader could follow a revision to version 2, leave **Follow** and
accidentally export version 1. Milestones 14 to 20 cover the experience of using the extension from start to finish.

[architecture]: architecture.md

## Open and use artefacts

The first demonstration starts with “Generate me an artefact to explain a solar eclipse”. The reader should see the
diagram in their usual browser, move the Moon and understand totality. They can ask Pi to add the corona in the
conversation. The task is complete even if they never open the comments panel.

Use two more examples to check the design. A reader should be able to consult a document and refer to an earlier
edition. Someone using a notebook should be able to reopen saved work and keep typing when Pi publishes an update. The
following table tracks the work against the acceptance criteria below.

| Milestone                       | Progress                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 14. Open and use                | Viewers open in Preview. A new version opens separately. Follow preserves the reader’s position.                                                         |
| 15. Find and reopen             | Pi and the gallery can search and open earlier versions. The optional session footer reports published selections on the active branch.                  |
| 16. Private comments            | The viewer and keyboard commands support private comments and replies across revisions. A real Linux desktop launch verified access in the intended tab. |
| 17. Permissions and maintenance | Pi offers pickers, separate grants for pages and the agent, backup and removal confirmation, storage totals and cleanup recovery.                        |
| 18. Agent and terminal results  | Tool calls report the title, version and outcome. Selective reads return an inventory and useful text by default.                                        |
| 19. Save a copy                 | Downloads use the displayed version and title. PNG and PDF respect open sections. The viewer checks interactive HTML before offering it.                 |
| 20. Guide and demonstrations    | The README links to six scripted recordings. The user guide, reference and development instructions cover the details.                                   |

### 14. Open the right version and use it

Give launches from Pi, exact versions, library results and updates the same viewer. Put the title and version in the tab
and above the content. Open on the rendered artefact whenever possible. Put files under **Source**, show supported
images directly and explain what can be done with other assets. Keep the document visible when private feedback is
unavailable.

Model the displayed version separately from the latest available version and the conversation selection. Derive the
available actions and their targets from the displayed version and current permissions. Check the target again when the
user acts. Opening history must leave the conversation selection unchanged.

- Offer **Open version 2** and **Keep reading version 1** when an update arrives. Allow readers to follow updates to a
  document and return to an earlier version. Preserve reading position and keep the last usable view if an update fails.
  Never replace a running app, unsaved input or a comment draft without a choice.
- Verify that **Run**, **Export** and comments refer to the version on screen after an update, a failed update and a
  return to history. Label older versions and give a direct route to the latest. If a comment cannot be sent from an
  older version, explain why and preserve the draft.
- Fix overflow with **Export** and **Scripts off** expanded, including widths from 385 to 560 pixels. At 320 pixels,
  keep the title, content and primary action accessible. Check the whole viewer with a keyboard, zoom, light and dark
  themes and forced colours. The agent's page check covers only the generated document.

Prototype the first interaction with a plain document, the eclipse and a page drawn entirely by script. Start with a
useful static view and a clear action to enable interaction when needed. Compare that with opening directly into an
isolated interactive view when the user chooses to open it in Pi. A tool call alone cannot authorise execution. Choose
the simplest flow that makes the diagram usable and explains any unavailable interaction. Require enforceable browser
isolation before authored scripts run. Keep ordinary links safe to inspect, and keep access to local data a separate
decision.

**Decision.** Open the preview first. It gives the reader a useful document without starting authored code. A viewer URL
can be reopened by someone other than the person who requested it. Each interactive run therefore starts with an
explicit choice in the browser. A page drawn entirely by script needs a static alternative for readers who cannot run
it.

### 15. Find and reopen work from Pi or the browser

- Make `/artefacts` a picker with recent work, search, the library, settings and help. In an empty session show a
  creation prompt. Shorten the command description, support `help` and argument completion, and suggest valid actions on
  an unknown command. Explain when a mode lacks an interactive picker.
- Let **Open**, **List** and the gallery open a search result directly. Show the matching passage when available, use
  ordinary search terms, and show newest versions first with navigation in both directions. Use the available terminal
  width. Distinguish repeated titles by version, workspace or time. Keep browsing, selecting a version for the
  conversation, attaching a reference and making an editable copy distinct.
- Identify open viewers by title, version and time in **Close**. Explain that closing the viewer revokes access for
  every tab using its URL. Pages already loaded can remain visible. Default to **Keep open**. Verify with two tabs that
  both lose access on reload.
- Show the effective storage location and any required reload in settings. Explain the effect of cloning, switching
  branches or reloading on open tabs, private drafts and permissions when relevant.

In a 90-column terminal, create the explanation and ask Pi to add a paragraph about the corona to the static HTML. In
another session in the same workspace, select a different artefact. Search the **Workspace** for “corona” and open the
matching revision. Browse backwards and forwards, then verify that the second session still has its original selection.

#### Optional Pi session footer widget

Show what the user can reopen with `/artefacts` on the current branch. Use the same published selections as **Open**.
Show `1 artefact · v2` for a single selection or `3 artefacts` for several. Hide the widget when the list is empty or
the branch is changing. Browsing history or opening another tab must leave the count unchanged.

- In Pi Artefacts, use the existing `pi-session-footer` status contract over `pi.events`. Publish source `artefacts` on
  `dotfiles:status:v1` with `version: 1`, the native session ID, an active flag and optional plain text. Update on
  selection changes and answer `dotfiles:status:request:v1` only for version 1 and the current session. Publish
  `active: false` to hide the widget. Clear the status and remove the listener on shutdown. Reuse current branch state
  without polling or reading storage during rendering. Keep titles, private comments, file paths and viewer URLs off the
  event bus. Pi Artefacts must work without the footer installed.
- The existing footer can display this source in `statuses`. In a separate change to `pi-session-footer`, add
  `artefacts` to the widget catalogue and the Rich and Workflow layouts. Let users move, style or hide it through
  `/footer config`. Follow the Planning widget's example and exclude this source from `statuses` even when the dedicated
  widget is hidden.
- Test both extension load orders in an isolated Pi session. Publish twice, add a second artefact, switch to an empty
  branch and return. Verify the count and selected version after reload and session replacement. Check that the footer
  displays the status once, respects hiding it and ignores updates from another session.

### 16. Make private feedback optional

Investigate removing the code prompt for a tab opened directly by Pi. The desktop opener reports a launch request
without identifying the resulting tab. An ordinary URL can also appear in the conversation. Prototype a single-use
launch credential outside the model result, exchange it for access in the intended tab and remove it from the address
bar. Keep ordinary links read-only. Opening an artefact must never share a draft or grant access to application data.

Before retiring manual pairing, test copied links, duplicate tabs, competing opens, reload, failed launch, revocation,
session changes and branch changes. Check that another tab or the agent cannot acquire private comments from an ordinary
link. If the handoff cannot distinguish the intended recipient, keep explicit confirmation for private access only. If a
code is needed, accept a complete paste and require confirmation. Enable the editor once access is ready. Verify the
actual opener in an isolated desktop session. An intercepted launch cannot establish which tab received access.

- Group page, passage and element targeting under **Comment**. On narrow screens give the editor its own panel with the
  target and primary action visible. Keep a keyboard path in Pi for annotating without running the page. Use the same
  picker and vocabulary for editing and discarding drafts.
- Keep drafts private. Show the destination conversation, title, version and selected comments before **Send**. Explain
  that sending adds context for the next turn. A separate **Ask Pi now** action is an option to test if people expect an
  immediate answer. Only an explicit request may start a model turn.
- Render the question, passage and reply in Pi. Show delivery status and how to check an uncertain send. Verify that
  retrying never duplicates feedback or redirects it after a branch change. Resolve an unusable session path before
  offering delivery and explain how to recover without losing text.
- From version 2, find a comment on version 1, see its original target and read Pi's reply. Allow a reply to a shared
  question after publication on the receiving branch. Keep the original version visible. When moving a pin is ambiguous,
  dim the rest of the page and let the user compare candidates or choose a replacement by keyboard or pointer.

**Decision.** Keep ordinary viewing independent of private access. A launch request gives Pi no way to distinguish two
tabs that receive the same URL. A single-use credential would authorise whichever tab redeemed it first. Compare the
tab’s code in Pi before sharing private state. In an isolated Linux desktop, Pi opened Chromium through `gio`. A second
tab with the same URL could not read the saved draft. Reload required a new confirmation. Pasting the complete code left
the editor disabled until the user pressed Enter.

### 17. Make permissions and maintenance understandable

Use human choices to construct typed requests for every command. Keep internal identifiers, digests, ports and JSON out
of the human interface, including expanded output and exported pages. Keep exact identities, checks and receipts in
storage and structured automation results. No ordinary task should require copying an identifier or composing JSON.

- Match the title and version in the browser and Pi. Explain who can read, edit or delete which documents, for how long
  and how to end access. Default to declining. Show active permissions and allow revocation. Approve a page run and
  agent access independently. Verify denial, revocation during use and reopening a saved notebook.
- Let the user pick an artefact and distinguish an empty document list from a failed read. Show the backup location,
  document count and how to use the files. Explain what deletion removes and which backups remain. Do not promise a
  restore command.
- Show readable storage totals and scope first. For cleanup, repeat the item type, title, size and consequence at
  confirmation. Default to keeping the files. Offer **Resume removal** for an interrupted job and check the outcome
  before retrying an uncertain deletion.

### 18. Give the agent useful results and the user concise output

- Show the draft title after creation. Offer to open the result after publication. Report the version, available access
  and whether Pi requested a browser launch. Report a loaded page only with evidence. Keep private launch details out of
  tool results.
- Check that the terminal summaries for `attach` and `checkout` show the title and version. Say whether Pi attached a
  reference, made an editable copy or changed the selected version.
- Give listings a scope and a useful next action. Return a file inventory and relevant text by default on **Read**.
  Describe omissions and how to request individual files, complete content or binary data. Verify that a two-file page
  with a large image does not send the image to the model by default. Update tool schemas and authoring guidance
  together, including opening, referencing, copying and selective reads.
- Distinguish a saved operation from a pending conversation update in summaries and recovery. Render Unicode format
  characters correctly in expanded output. Show the viewport and a remedy for failed page checks. Preview the target and
  reply for **Answer**. Summarise document access and counts without exposing private values in collapsed output.
  Preserve typed errors for automation and give people a safe next step.

### 19. Save a useful copy

Keep static HTML as the default. Open the exported file offline and check that a plain paragraph needs no warning and
that the eclipse still explains totality. Preserve layout, styles, SVG and accessible text. Prototype a static
representation for canvas and script-generated content. Compare the result with the displayed version before choosing
how to capture it. Check collapsed and expanded sections in PNG and PDF. Preserve the chosen view unless the user asks
for all sections.

Determine which formats work before offering a download. For example, explain why an app that needs local documents
cannot run independently and offer a usable static copy. Never silently include private data. If a format loses
essential content, identify the loss and offer a working alternative. Reserve warnings for decisions with consequences,
including deletion, access to data and weaker network restrictions on interactive exports. Keep explicit activation for
interactive HTML. Test both HTML formats offline on isolated Linux.

**Decision.** Static downloads use the publication. The canvas prototype captured a running chart and its caption, but a
capture of a running app can also include local data and unsaved edits. Keep this experiment in the tests. For pages
that depend on scripts, explain what the static copy omits and offer interactive HTML when the page can run offline. Ask
Pi for a static alternative if the page has no static text or image.

### 20. Publish the guide and reproducible demonstrations

Keep the README to an introduction, installation, example prompts and basic use. Separate longer user guidance from the
command reference, development instructions and architecture. Put the eclipse recording first. Add short clips beside
the relevant sections for revisions, search and reopening, local data, export and optional feedback.

Script fresh Pi sessions and browser interactions with repeatable inputs. Disclose scripted replies. Record the actual
extension and verify each outcome, including reopening the saved choice and the offline file. Fix defects before
recording again. Check that every preview, video and guide link works from the repository and the installed package.
Keep recording instructions and dependencies reproducible. Use an isolated Linux desktop when a recording needs the real
browser handoff.

### Findings from the independent walkthrough

- A chart lost its colours and SVG values when opened from Pi. Check the same publication through the current branch,
  **Follow** and the gallery. Keep supported drawings and styles consistent across all three. In the comments workflow,
  check that hidden words stay out of a selection and **View original** keeps its target visible.
- After publication, the viewer offered the original page but no replies. Check the receiving session before sending and
  read the question and replies under **Earlier comments** on the new version.
- A running notebook could lose permission to save after publication. Check the next save, keep the editor open and show
  how to recover the unsaved text.
- The terminal exposed machine instructions in a feedback receipt and the gallery exposed digests. Review normal and
  expanded output. Check workspace search, duplicate titles and browsing without a desktop opener.

The final walkthrough identified two further improvements to try with readers.

- At 1024 × 620, the comment editor can leave only 46 pixels for reading after **Add comment**. Try collapsing the
  editor after a successful save. Keep **Review and send** visible and let the reader choose which notes to share.
- Leaving **Follow** can show the same update offer again. Try **Exit Follow** for the action that returns to the
  original version. Reserve **Keep reading** for dismissing the offer in that tab.

### Delivery and verification

Start with the version mismatch in milestone 14. In parallel, assign independent subagents the command picker, the
private launch experiment and export examples. The main session coordinates interfaces, reviews changes and integrates
small signed commits from separate worktrees with a shared pnpm store. Integrate independent fixes as soon as they are
ready. Finish the recordings after the demonstrated workflows stabilise.

Use the staged hook for each commit and the [project checks] for each complete feature. Run the affected workflows with
disposable homes, Pi sessions, stores and browser profiles. Never use real credentials, the user's Keychain or their
desktop for tests. Reserve isolated Linux runs for explicit checks. Request fresh context-blind reviews until none finds
a medium or higher severity issue introduced by the feature. Fold corrections into the introducing commits. If a problem
recurs, split the change or revisit the design.

[project checks]: development.md#check-changes

## Delivered milestones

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
13. **Distribution** (complete). The installed workflow creates a draft, publishes two versions, sends a comment,
    reopens the session, exports the revision and removes temporary files. The workflow passed on macOS arm64, Linux
    arm64 and emulated Linux x64.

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
