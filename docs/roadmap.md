# Delivery plan

Milestones 1 to 13 delivered the [architecture] and the first implementation. The December 2026 walkthrough exposed
problems across those milestones. For example, a reader could follow a revision to version 2, leave **Follow** and
accidentally export version 1. Milestones 14 to 20 established the current user experience. The five outcomes below set
the priorities for the next phase.

[architecture]: architecture.md

## Acceptance criteria for the next phase

The independent review of `a8d04051` on 22 December 2026 covered Pi, the viewer, both tools, the separate forms and all
six demonstrations. The following five outcomes determine the order of delivery. The earlier milestones describe the
baseline. The review combined observations in Pi and Chromium with source inspection of machine modes and less common
commands. A scripted model provided responses. The walkthroughs below still need an independent reader.

### The conversation to demonstrate

Ask Pi for an explanation of a solar eclipse. Point at the illustration and ask why the corona disappears outside
totality. Keep a second note private. Read Pi’s answer beside the question, ask for a change and inspect the new
illustration alongside the original. Return to the same conversation and ask a follow-up without describing the target
again. Reopen both versions later and find the original question and reply. At every step the reader should know which
version Pi will edit and which words Pi has received.

This uninterrupted conversation is the main acceptance test. Exercise each part with real Pi and an isolated browser.
Record a short demonstration at the end of each outcome and review the recording and screenshots. Note any lost context,
unnecessary steps, awkward wording, hard-to-find controls and visual problems. Identify scripted responses and
distinguish an automated run from a new reader’s experience. Repeat each journey with a new reader without the guide.
Record requests for help and incorrect predictions.

| Order | Outcome                                                  | Status                                               | Walkthrough                                                                                                         |
| ----- | -------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1     | I can reliably find and reopen my work.                  | Automated walkthrough passed, reader check pending   | Find an older version among duplicate titles and a large publication. Say which version Pi would edit.              |
| 2     | I can understand and use the artefact I've opened.       | Open                                                 | Create and open an explanation, try its controls and predict what the offline copy will show.                       |
| 3     | I can point at something and ask Pi to change it.        | Can ask about one detail. Replies need reconnection. | Save two notes, ask about one target and receive an answer without sharing the other note.                          |
| 4     | I can compare the result with the original.              | Open                                                 | Compare the revision with the original passage and return to the question and reply.                                |
| 5     | I understand what is private, shared, saved and deleted. | Open                                                 | Save an app document, explain access, export it, grant and revoke access, then predict what deletion leaves behind. |

Use each numbered item below to track the corresponding finding. Mark an item complete only with the change and
verification evidence beside it. Keep partial work open. The quotation correction completes work already in progress.
Deliver new features in the order above. Keep deferred findings open with the reason and a way to check them. Before
adding a new rule, describe the failure that a reader would see and decide whether the journey requires the rule. If
successive reviews find variants of the same problem, reconsider the interaction. Check both correctness and
proportionality. Finish with a fresh independent review against the original brief, including installation, everyday
tasks, exceptional situations, commands, tool output, the demonstrations and the uninterrupted conversation.

### 1. Find and reopen

I find the explanation among similar titles, know whether I can comment, inspect an older version and come back. Opening
a result keeps my place in the library and never changes the version Pi will edit.

- [x] **1.1 Search.** A large or complex page must not block title and description search for other items. Retain the
      query and scope in Pi and the browser. Identify what the search covers. Never present a partial search as complete
      or an integrity failure as a clean miss. **Verified** in `f8d2dcae`. Both interfaces offer **Search titles and
      descriptions** and explicitly exclude all page text in that mode. Pi and browser tests used a 270,000-character
      CSS comment. The workspace test also put a large page outside the search scope.
- [x] **1.2 Open.** Offer comments from the picker. From search and history require a unique reference to that version
      on this branch and a verified destination. For several matches direct the reader to the picker. Keep fixed views
      read-only. Check the binding again at launch. Report the title, version, mode and browser handoff in Pi.
      **Verified** in `4f59b8e1`. Tests covered a changed selection before launch, duplicate references, a failed
      comment lookup and v1 selected when v2 exists.
- [x] **1.3 History.** Give a saved version an unambiguous reference for Pi without exposing the viewer URL. In a fixed
      viewer, explain that commenting requires the same version on the active branch. Show how to work from v1 when v2
      is selected, including what happens to unpublished edits. Browsing must never change the branch. **Verified** in
      `4f59b8e1` and `9237b0ec`. The fixed viewer offers an exact request for a separate reference. Tests cover
      duplicate titles, version descriptions and the selected versions in expanded branch results. If Pi cannot read a
      title, the reference still shows the version. Library and history results do not imply a branch selection.
- [x] **1.4 Browse.** Use one collection term. Distinguish **Selected on this branch** from **Created in**. Keep the
      scope visible and stable through search and paging. Show a relevant passage and available actions in the results.
      Provide a route back to the branch, previous results in both interfaces and a way to resume unpublished work.
      **Partial** in `4936fdce` and `702ace61`. Pi shows a passage when space permits. Choosing a row checks whether the
      branch can comment on that version before offering the available actions. The tests cover scope, paging, draft
      instructions, private links in excerpts and distinguishing dates in 40 columns. Pi omits an excerpt if it makes
      two rows look identical. The picker and library now indicate comment access before selection and check it again at
      launch. On a narrow screen the key above mixed results preserves space for dates. The Pi selector test checks
      three same-title results at 40 columns. For two same-title drafts in a workspace, the details distinguish this
      session from another conversation and explain how to resume each one. See `e38c265a` and `0b506cc1`.
- [x] **1.5 Browser library.** Label history directly. Include the title in accessible labels for repeated actions. Use
      short dates with precise UTC times in details. Report the scope that Pi sent to the browser without promising that
      the page loaded. Check duplicate titles at 390 pixels and a launch with no opener. **Verified** in `4936fdce` and
      the walkthrough below. Exercised light and dark layouts, a 21-item round trip and the fallback to Pi when no
      opener is available.
- [x] **1.6 Commands.** Make `/artefacts` the default in help, receipts and the README. Keep `open` as a shortcut.
      Default to the latest eligible item. Offer to insert the first prompt. Keep literal searches, including an opening
      brace, distinct from automation. Give `list` a recognisable history action. Check previous pages and cursors.
      **Verified** in `bed69c5c`. The Pi terminal at 80 × 24 inserted the example after existing text and left the
      conversation unchanged. Tests covered literal braces, JSON and history.

**Automated walkthrough, 22 December 2026.** An isolated Pi session published two explanations called “Solar eclipse”,
revised the first and added a large unrelated chart. At 390 × 844, the browser test repeated the title search without
page text, chose the explanation by description, opened its history and followed v1 into a separate tab. The request for
Pi identified the original v1. The session still selected v2. Returning to the results kept the query and scope. The
test checked the stored selection. The [reopening demonstration][reopening] shows the search and the selection on
return. The reader has to go back to Pi to check what Pi will edit. A first-time reader still needs to try that step
unaided.

[reopening]: demos/gallery.mp4

### 2. Understand and use

I open the explanation and try moving the Moon. I know what runs, which version I am using and what I can save. When a
page needs scripts, the preview explains how to use it and what the static copy will contain.

- [ ] **2.1 Reading.** Keep the title, version and relation to this conversation visible. Separate Preview and Source
      from actions such as Run and Comment. Group files, history and export. Keep the essential next action in Pi
      without requiring the footer. Check a long title, dense report and similar versions in both themes.
- [ ] **2.2 Empty Preview.** A page that builds its entire display with a script must explain the empty preview. Keep
      scripts off by default. Offer **Run this version** where available and a specific request for a static diagram or
      table otherwise. Report the missing fallback to Pi before it announces completion. Never infer usefulness from the
      presence of a little text.
- [ ] **2.3 Export.** Warn beside static downloads when there is no displayable static content. Open the resulting file
      offline. Explain whether interactions and saved app data are included. Show the distinction in the example.
- [x] **2.4 Help.** Make tasks and examples usable in an 80 × 24 terminal. Include the separate form, contextual
      completions, expanded instructions and scrolling guidance. Explain interactive requirements in unsupported modes.
      Include examples for scoped usage and continuation in JSON and RPC help. **Verified** in `d61e232c`. All six tasks
      and their detail pages fit in the Pi terminal. Escape restored unsent text. Back returns to the first task. Both
      JSON and RPC examples retrieved 21 drafts across two pages.
- [ ] **2.5 Output.** Say when publication is local, describe later changes, and identify the scope of document access.
      Report how many layouts ran and how many had problems. Give safe details and the browser installation remedy. Keep
      concise file counts and expandable paths, sizes and omissions. Distinguish a saved version from a pending
      conversation update. Explain how to check an interrupted publication before retrying. **Partial** in `2c6394ca`.
      Pi shows where it published the version, what changed and when a run needs approval. The report counts distinct
      layouts with problems and indicates when the count is incomplete. Check interrupted publication guidance in the
      terminal.
- [ ] **2.6 Accessibility and distribution.** Check keyboard order and focus through the preview, editor and
      confirmation with a screen reader. Test small screens and a soft keyboard. Keep developer preview status and
      document installation and upgrade requirements until an upgrade preserves access to earlier work.

### 3. Point and ask

I point at the corona and ask Pi to explain it. I check the target, question and destination once. Only the comments
that I select leave my private notes. I can tell whether Pi received the question and whether it has answered.

- [x] **3.1 Quotations.** Use the native selection. Exclude structurally hidden and non-rendered text. Show the exact
      quotation above the trusted editor so the reader can check it before saving. Reject selections that span hidden
      words. Ask the reader to choose when several passages match. Keep version, range, grapheme and content checks.
      Clipping, overlays and viewport position do not decide what the user can quote. Keep element picking separate.
      **Verified** in `32b27e77`. Browser tests cover hidden text, clipped and covered passages, scrolling, Unicode, the
      editor and ambiguous matches.
- [ ] **3.2 Private notes.** Give Comment a choice of passage, element and whole page. Keep private notes separate.
      Offer **Keep private** and a direct way to confirm just this comment for sharing. Start batches unchecked. For
      both actions that share a comment, confirm the recipient, title, version, target, exact text and effect before
      sending. Pairing alone never sends anything.
- [ ] **3.3 Ask Pi.** Offer an explicit request for a turn, separately from adding context. Verify the active branch,
      session, binding generation, version, pairing and selected comments again at delivery. Recheck the recipient
      before the turn. Never resend comments or start another turn on retry or delivery checks. Exercise busy, changed
      and interrupted sessions with the installed SDK. Have the scripted model call the `artefact` tool with
      `action: "answer"` for the selected comment on a real turn and show what happens if no answer starts. The
      investigation below describes when Pi can start a reply.
- [ ] **3.4 Compose.** Show pairing alone before the editor, then keep the quotation or element description beside the
      draft. At 390 × 844 switch between document and draft without losing position, text or focus. Avoid changing the
      document width while commenting. Preserve drafts across interruptions.
- [ ] **3.5 Run.** Let the reader describe a problem privately against the running version before closing it. Explain
      loss of unsaved state. Never capture screenshots, form fields or app data implicitly.
- [ ] **3.6 Receipts.** Distinguish a saved private note, delivery, a reply request and an actual answer. After
      context-only delivery give a short terminal example such as “Please answer my comment about totality.” Require
      fresh pairing for later private access. Explain where to reread an answer, including after a revision.

#### Ask Pi investigation

**Use a direct browser request.** The reader confirms the selected comments and recipient once. Keep sending context
without requesting a reply as a separate choice. If Pi cannot start, explain whether it already received the comments. A
retry or delivery check must never start a second turn. An answer appears when Pi records a reply to the comment. A
request can end without an answer.

**Evidence from Pi 1.10.0.** An isolated experiment paused an asynchronous `agent_settled` handler while Pi reported
itself idle. After delivery, a separate `triggerTurn: true` message ran on a sibling branch if the user navigated before
the handler finished. A plain `sendUserMessage` had the same problem. Aborting in `before_agent_start` was too late to
keep the request out of the transcript.

A command sent by the extension could turn into an ordinary prompt if Pi deferred it and the user unloaded the
extension. A failed compaction could release a wait for idle before Pi finished the previous turn. Both experiments
started a turn on the wrong branch.

Pi defers the reader’s own `/artefacts` command until the handlers finish. Accept a direct request after Pi dispatches
that command while idle. Clear the permission before the next turn or on shutdown. Recheck the conversation, the saved
entry and the tab before starting a reply. After another turn or a reload, reopen the viewer from Pi. If the question
has already been delivered, the reader can ask Pi to reply without sending the comment again.

**Partial verification.** A real Pi session with a scripted model answered a question about an eclipse. A second note
stayed private. The browser showed the reply on the original question after reconnection and from the newer version.
Tests exercised a change of branch, unloading, and reloading before and after the request while the previous turn
finished. The delivery check and a replay cannot start another turn. Messages from other Pi extensions can join the turn
as normal conversation context.

**Separate upstream proposal.** An optional guard on a turn request could let Pi check the expected session and leaf
after any deferral, at the same point where Pi reserves the turn. Return a result such as started, busy or destination
changed. This would allow later replies from an open tab and give the viewer a definite refusal. Keep delivery and
duplicate protection in the extension. Do not wait for upstream work. If command dispatch is unavailable, offer a
prepared request for confirmation in the receiving conversation.

### 4. Compare

I ask for a clearer illustration, inspect the revision without losing the original, and continue from the same question.
Both versions remain available. If the target could be in two places, I choose which one.

- [ ] **4.1 Versions.** Give the original viewer a stable History action. Explain what Follow follows. Offer one clear
      choice between opening the changed version in another tab and staying on the current version. Include the change
      description. Preserve reading position, private work and any running app.
- [ ] **4.2 Targets.** Open the original version, read the original note and reply and compare the new passage.
      Highlight candidates for ambiguous matches and require a choice. Offer manual placement for a missing or wrong
      match. Never silently relocate feedback to a different version.
- [ ] **4.3 Demonstration.** Record one reproducible sequence from a specific question through the actual reply request,
      answer and revision to the original note. Keep the second private note private. Identify scripted model responses
      and update all affected clips, captions and guide examples. **Partial.** The [question] and [revision] clips show
      the answer on both versions. The scripted model responds to the question. A separate prompt starts the revision.
      The clips do not yet show a comparison or a follow-up in the same discussion.

[question]: demos/review.mp4
[revision]: demos/revisions.mp4

### 5. Privacy, storage and deletion

I save an observation, decide whether Pi can read it, export it and remove it. Before I agree to any of these actions, I
can tell what changes, who gets access and what remains afterwards.

- [ ] **5.1 Separate forms.** Explain script-free use, conversation and expiry. After pairing, identify the
      conversation, title and version on all three forms. Use the viewer’s terms for private comments. Show the target
      and draft excerpt before discard. Keep identifiers in technical details. Confirm the actual discard, give recovery
      guidance only after saving, and explain how a private comment can be sent. Never silently ignore a request outside
      the terminal.
- [ ] **5.2 Access.** Show document count, page access and agent access separately. Explain the requester, effect and
      lifetime before switching windows. Offer export, removal and **Manage agent access** together. Keep the active
      grant visible in Pi. Explain that revocation cannot retract earlier disclosures. Identify the artefact and version
      in data tool receipts. Keep values out of compact output and explain what entered model context.
- [ ] **5.3 Export and removal.** Describe the backup as a private JSON export and explain recovery limits. Keep the
      empty result, directory and privacy notices. Show the expiry and put the count and all-version scope on the delete
      button. Keep Cancel prominent. Distinguish browser acknowledgement from completion in Pi. Check retained copies
      and a running notebook across publication and revocation.
- [ ] **5.4 Viewer access.** Make `close` discoverable as revocation. Identify the mode and a matching non-secret label
      in the tab and picker. Keep access by default and explain what remains visible in an already loaded tab.
- [ ] **5.5 Space.** Lead usage with a concise logical breakdown and put attribution in details. Explain that the total
      excludes temporary files eligible for cleanup. Link draft cleanup to publication staging cleanup, explain when
      both accumulate and why removal is safe. Use consistent units and keep confirmations, empty results and
      interrupted cleanup receipts.
- [ ] **5.6 Configuration and lifecycle.** Identify the invalid input. Distinguish a bad path from a broken settings
      file, show a valid absolute example and preserve the reload warning. Explain the consequences of clone,
      navigation, reload, attaching, copying and checkout at the point of action. For attach and checkout, state what
      happened to the draft and whether edits affect the original. Keep clone conservative and provide a route back.
      Explain unavailable choices without requiring internal identifiers. Keep advanced references available for
      automation.

### Follow-up design review, 22 December 2026

The [comparison with Claude] explains why a request for a change and a private note deserve separate actions. The review
covered six recordings, the viewer at phone and desktop widths and Pi’s commands. These checks supplement the numbered
findings above. Each row remains open until the complete journey passes.

[comparison with Claude]: #asking-about-an-artefact

| Outcome | Observed in the walkthrough                                                                                                                                                                    | Remaining work                                                                                                                                                                                                                                                                                                                                          |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | The library remembers the search. Similar titles are still hard to distinguish.                                                                                                                | Lead with a description or relevant excerpt. Keep origin, scroll, focus and page on return. Use plain access labels and move exact times and identifiers into details. Check the empty picker, a failed search and reopening a draft.                                                                                                                   |
| 2       | The header competes with the page. The first diagram omits the view of totality until Run.                                                                                                     | Make one reading toolbar. Show the subject, version, Run and a way to ask Pi. Move secondary controls into menus. Keep an accurate static explanation of every important state. Explain which version opens and what the offline copy contains.                                                                                                         |
| 3       | Pointing at the published diagram now opens a labelled editor. The reader can ask about that note directly, cancel or keep it private. Saving leaves the page in place at 390 and 1280 pixels. | Offer Ask Pi from the page and beside a selection. Preserve the location through connection. Return to the question after sending, show replies and follow up in place. Explain a failed start and a terminal-only reply. Test dense charts, overlapping markers, keyboard focus, short screens and draft recovery. Keep a deliberate path for batches. |
| 4       | The earlier reply remains available, but Follow and a new tab interrupt comparison.                                                                                                            | Offer comparison from the answer. Keep the original visible and the working version explicit. Confirm ambiguous locations and let readers choose a missing location. Continue on the new version without losing the earlier conversation.                                                                                                               |
| 5       | The demo keeps the second note out of model input. Connecting, closing and revoking access still sound too similar.                                                                            | Explain each action by its effect. Separate app data, Pi access, links, exported copies, backups and deletion. Show the actual scope of each permission and what remains after revocation, copying or a change of folder.                                                                                                                               |

**Deferred.** Do not share pixels from Run until the reader can inspect exactly what would be sent. A private note about
the running version is the first step. Keep reconnection for replies until the browser can prove access to that exchange
without reopening private notes. Check a change of branch or a revoked link during both steps.

**Final walkthrough.** With no instructions on screen, ask why the corona is hidden, request a label, compare the
pictures and ask for a larger label on version 2. Check that the first question still refers to version 1, that the next
question refers to version 2 and that “Try a lunar eclipse next” remains private. Repeat with an ambiguous selection, a
revoked connection and a keyboard. Include installation, the first prompt and the finished demonstrations in the
independent review.

### Review of the six recordings, 23 December 2026

The independent review checked what a reader sees before and after asking a question. Keep these findings open with the
corresponding outcomes above.

- [ ] **1.2 and 1.5.** From a read-only library result, show how to open the same version for comments in Pi.
- [ ] **2.1 and 3.5.** The first film ends at totality. Closing **Run** returns to the partial eclipse. Explain what
      will reset before the reader closes the page and say which picture Pi can see.
- [ ] **3.2 and 3.4.** Start with **Ask Pi** in the viewer, help and demonstration. Let the reader point or quote from
      there. Resume pointing after connection if the page is unchanged. Move batch selection and the separate form out
      of the way. Explain that **Send only** adds context without asking for a reply.
- [ ] **3.3 and 3.4.** Keep the marker visible while writing and confirming. Show the same recognisable conversation
      label in Pi and the browser. The image description and a UTC start time alone are insufficient.
- [ ] **3.6.** The second connection prompt obscures a reply already visible in Pi. Make reading in Pi the immediate
      route. Investigate showing just the submitted question and saved answer beside the diagram in the sending tab. A
      reader must still approve access to private history. Do not promise an answer if Pi has not saved one.
- [ ] **4.2.** On version 2, distinguish “No comments on version 2” from an empty history. Show the earlier answer
      beside its question.
- [ ] **5.2 and 5.3.** Explain that the page can change its saved data and that Pi needs separate permission. Make
      static HTML as easy to find as PNG and PDF.

## Milestones 14 to 20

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
  that sending adds context for the next turn. Only an explicit request may start a model turn. See the [Ask Pi
  investigation] for the remaining delivery checks.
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

[Ask Pi investigation]: #ask-pi-investigation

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
  exclude structurally hidden words and let the reader verify the exact passage. **View original** opens the original
  version and highlights the saved range.
- After publication, the viewer offered the original page but no replies. Check the receiving session before sending and
  read the question and replies under **Earlier comments** on the new version.
- A running notebook could lose permission to save after publication. Check the next save, keep the editor open and show
  how to recover the unsaved text.
- The terminal exposed machine instructions in a feedback receipt and the gallery exposed digests. Review normal and
  expanded output. Check workspace search, duplicate titles and browsing without a desktop opener.
- The comment editor used to leave only 46 pixels for reading at 1024 × 620. After a successful save the editor closes.
  Readers can open **Comments** and choose which notes to share.
- **Exit Follow** returns to the original version. **Keep reading** dismisses the offer for that revision, even if the
  reader opens and closes **Follow** again.

### Delivery and verification

For each outcome, assign independent work to subagents in separate worktrees with a shared pnpm store. The main session
coordinates interfaces, reviews changes and integrates small signed commits. Finish each recording after the relevant
workflow stabilises.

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

## Asking about an artefact

A reader sees a bright crescent. They want to point at it and ask why they can’t see the corona. After the answer they
want to say “Show me totality”, compare both pictures, then ask for a larger label on the second one.

The first decision is whether to ask Pi or keep a thought private. The reader should be able to make that decision
beside the diagram. Organising several notes is a separate task.

### What Claude does

These are different features. An observation about Claude Slides does not establish how every HTML artefact works.

| Task                    | Claude                                                                                                                                                                                             | Pi in the recorded walkthrough                                                                                                                           | Decision for Pi                                                                                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find my work            | The [library] groups artefacts across conversations.                                                                                                                                               | The picker and library distinguish a saved version from the version that Pi will edit. Similar titles are hard to tell apart.                            | Show the title and distinguishing description together. Show the conversation when it changes what I can do.                                                                            |
| Read and interact       | Claude opens the artefact beside the chat. A [Claude Code page] can update in place.                                                                                                               | A separate browser tab shows the published page. Run and Preview can show different things.                                                              | Leave the page in view. Put technical information in Details. Show a useful diagram before Run and explain which changes Run will lose.                                                 |
| Request an edit         | In the [in-page beta][library], an editor opens Claude in the corner, optionally points, then describes the change. A small edit saves a version with Undo. Larger jobs continue in chat.          | I can point to the image, write a question and check it before sending. I still have to discover several controls to get there.                          | Make **Ask Pi** available from the page. Offer pointing and the current selection in the same place. Keep the question and its location together.                                       |
| Discuss a specific part | In [Design and Slides], Comment starts a mode. Choosing an object opens the editor. A checkbox requests Claude’s involvement. A marker opens the thread at its reply field. The list is secondary. | I can keep a private note or ask Pi. After sending, I reconnect, find the question and open Replies.                                                     | Return to the exact question after reconnection. Put the answer and the next question beside the original. Keep batch selection for deliberate groups.                                  |
| Select text             | [Docs] uses the selection. Comments appear beside the text when space permits and as margin icons in narrower panels.                                                                              | The browser selection becomes a quotation above the editor. Readers can verify it before sending.                                                        | Offer a single action beside the selection. Keep the exact quotation visible when focus moves. Escape returns to the originating control.                                               |
| Inspect a revision      | The beta offers Undo. [Design] describes saving a direction before exploring another. It does not promise a browsable history.                                                                     | Follow opens a separate view and offers a new tab. A reader can reopen both immutable versions but has to compare them from memory.                      | Offer **Compare with version 2** beside the reply. Preserve the original question, scroll position and working version. Make the next destination explicit.                             |
| Know what is private    | A [shared artefact] can expose comments to collaborators without exposing chat. Beta request history is temporary and local to the tab.                                                            | A private note stays out of model input. A sent question becomes part of a particular Pi conversation. The browser link alone cannot read private notes. | Say **Keep private**, **Ask Pi** and **Send only**. Explain who gets the request at confirmation. Keep private notes out of exports and distinguish revoking a link from deleting data. |

[library]: https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them
[Claude Code page]: https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them
[Design and Slides]: https://support.claude.com/en/articles/17457950-use-artifacts-with-a-keyboard-or-screen-reader
[Docs]: https://support.claude.com/en/articles/16923645-get-started-with-claude-docs
[Design]: https://support.claude.com/en/articles/14604416-get-started-with-claude-design
[shared artefact]: https://academy.claude.com/tutorials/build-custom-artifacts-with-claude

#### Evidence and limits

On 22 December 2026 the published documentation limited in-page requests to eligible accounts and artefacts. I did not
run a signed-in Claude conversation. I inspected Claude Desktop 19.56994.1 and the earlier Claude Code 2.1.293 analysis.
The desktop package includes a comment cursor, hover and region selection, native text ranges, labels for images,
controls and table cells, and separate operations for replies and requests to Claude. The older CLI reads and answers
activated threads. These observations explain how pointing and conversation can coexist. They do not establish which
features a particular account has, the exact appearance of the hosted panel, or how reliably pins move across versions.
The archive inventory reported discrepancies in unpacked companions. I used only the packaged JavaScript for this
comparison.

The Pi walkthrough used the installed Pi SDK, a local scripted model and an isolated Chromium profile. The first
recording pointed to a sentence about the Moon’s shadow even though the question concerned the corona. The revised
recording asks about the bright crescent in the published image. A reader can now check what Pi sees. This still does
not capture the state of a running app.

### What the words promise

In [Docs], the option to send a comment to Claude starts selected and remembers the last choice in that document. Pi
readers may write a private thought directly after a question. Remembering a previous choice to share would make that
sequence risky. Keep the two actions explicit each time.

| Reader’s intent                   | Current wording or step                    | Proposed interaction                                                                                                 |
| --------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Ask about this                    | Whole artefact, Select text, Point on page | **Ask Pi** opens the editor. Use the current selection or offer **Point on page**. With neither, ask about the page. |
| Keep this thought for later       | Keep private                               | Retain **Keep private**. Confirm that Pi did not receive the note.                                                   |
| Tell Pi without asking for a turn | Send only                                  | Offer **Send without a reply** as a secondary action. Explain that the conversation keeps the message.               |
| See what Pi said                  | Comments, then Replies                     | Open the discussion at the marker. Show **Reply in Pi** when the answer is available only there.                     |
| See what changed                  | Follow                                     | Offer **Compare versions** next to the answer. Keep **Follow** for watching subsequent updates.                      |

### What to take from the comparison

A question is an action. A note is private work. A conversation is the question, answer and follow-ups in order. Use
**Comments** for finding notes and prior exchanges. Keep **Ask Pi** close to the thing in view. Prefer the actual
quotation, a figure’s description or a meaningful label to a generated number. Distinguish repeated labels only when
needed. Keep technical coordinates under details.

Do not start a request as the reader types. Require a deliberate send and show the exact destination and selection. Do
not silently move a request into a new conversation. If the connection expires, keep the reader’s place, clear private
content and offer a return to the original exchange. If access requires a code, explain what access the code grants. A
reply belongs with its question even if a revision is already available.
