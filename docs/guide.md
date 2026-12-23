# Using Pi Artefacts

Start with the [installation instructions][readme]. Run the commands below in the Pi terminal when Pi is idle. You can
revoke agent access while Pi is busy. Use a saved session for private review and application data.

- [Create and revise an artefact][create]
- [Find a publication][find]
- [View, run and check a version][view]
- [Review a version and send feedback][review]
- [Export a version][export]
- [Fork a session][fork]
- [Open the separate review form][form]
- [Manage local documents][data]
- [Check storage and remove temporary files][storage]

[readme]: ../README.md
[create]: #create-and-revise-an-artefact
[find]: #find-a-publication
[view]: #view-run-and-check-a-version
[review]: #ask-pi-or-keep-a-private-note
[export]: #export-a-version
[fork]: #fork-a-session
[form]: #open-the-separate-review-form
[data]: #manage-local-documents
[storage]: #check-storage-and-remove-temporary-files

## Create and revise an artefact

Ask Pi to make an HTML artefact and publish it locally. Try this prompt.

> Make an artefact that shows how a solar eclipse works. Draw the Sun, Moon and Earth. Let me move the Moon and see
> where the shadow falls.

Pi can edit files in a working draft. Publishing saves a version in your local store. A publication contains
`index.html` and any supporting files, up to 200 files and 16 MiB in total. Ask Pi to use the bundled libraries for
diagrams, charts, maths and syntax highlighting. The viewer does not fetch libraries from the web.

To revise the result, ask Pi to change the draft and publish a new version. Each publication keeps its own files and
libraries. If Pi loses the response during publication, ask it to inspect the original operation before publishing
again. Load `/skill:artefacts-authoring` for [tool examples and recovery instructions][skill].

[skill]: ../resources/skills/artefacts-authoring/SKILL.md

## Find a publication

Type `/artefacts` to see recent work on this branch. The first entry is the most recent selection. Select a title here
to use **Comments**, **Follow** or **Run with data** when available. Row numbers follow the order on screen. **Reference
1** means the first reference to that artefact on the branch.

**Can comment** means you can open this version for comments on the current branch. **Read-only** lets you inspect a
version without changing the selection. When space is tight, use the key above the results to read the shorter labels.
Pi checks access again when you open a version.

Select an unpublished draft for instructions. If the draft belongs to this conversation, use `/tree` to find the branch.
For another conversation, search all folders in `/resume` with the search term from the draft details. Check the
conversation before continuing.

Choose **Browse history** for work created in this session or **Search workspace** to find work across sessions. You can
also type search terms after `/artefacts open`. For example, `/artefacts open {example}` searches for the literal text
`{example}`. Use `/artefacts list` for JSON options.

**Library in browser · this workspace** opens the same scope in your browser. In Pi, search results and version history
offer **Open for review** when this branch selects the same version and Pi can verify the destination for comments. If
several entries refer to that version, choose the entry with `/artefacts`. You can always open a fixed version
read-only. The browser library opens this way too. Browsing leaves the conversation selection unchanged.

If Pi selects v2 and you want to discuss v1, open v1 and expand **Read-only**. Choose **Show the exact request for Pi**
and copy the request into the conversation. It identifies v1 even if two titles match. A separate reference leaves your
working draft and unpublished changes in place. Keep the browser address private.

With no arguments, `/artefacts list` in Pi and `/artefacts gallery` in your browser start with artefacts created in this
session. **Workspace** includes artefacts created in the same working directory. **Global** includes all origins in the
active store. These filters describe where the artefact was created. A reference from another session keeps its original
location, so it may appear in **Global** but not **Session**. A copy belongs to the session that created the copy.

```text
/artefacts open solar eclipse
/artefacts gallery global
```

Search includes titles and descriptions, even for unpublished drafts. It also checks static text in the latest published
`index.html`. It ignores case and differences in spacing. It skips unpublished files, earlier versions, private comments
and text created by scripts. If a large or complex page prevents a text search, choose **Search titles and
descriptions**. Pi keeps the same words and scope. Choose **Include page text** to return to full search. If a published
file is missing or damaged, clear the query to browse the list without searching page text.

In Pi, the search results show a matching passage when space permits. Select a row to see the details. Open the result
directly or choose **Version history** to browse from the newest version back. Use **Previous page** and **Next page**
in Pi to move between results. In the browser library, use **Previous results** and **Next results**. Choose **History**
beside a title to compare versions. Expand **Artefact details** for the precise publication time in UTC.

In version history, use **Older versions** and **Newer versions** to change pages. **Back** in Pi or **Back to results**
in the browser returns to the same search. Press Escape in Pi to cancel.

### Show artefacts in the Pi footer

If you use `pi-session-footer`, the **Artefacts** widget shows what you can reopen with `/artefacts` on this branch. For
example, `1 artefact · v2` means that version 2 is selected. With several selections you see the count. The widget
disappears on an empty branch. Browsing an older version leaves the footer unchanged.

Rich and Workflow include the widget. Use `/footer config` to add it to a custom layout, move it or hide it.

## View, run and check a version

Type `/artefacts`, then use the arrow keys and Enter to select a published artefact. Pi shows each title, version and
publication time. A conversation branch can select a version older than the latest publication.

Pi opens a local URL in your usual browser. Linux needs `gio open` and a desktop URL handler. Keep viewer and library
URLs private. Anyone with local access to a live URL can read the content. Pi keeps the URL out of the conversation,
including when the agent asks Pi to open a viewer.

### Read the preview or inspect the source

**Preview** shows a copy of `index.html` with supported CSS, SVG drawings and local PNG images. It omits authored
scripts, forms, active links and external resources. Expand **Scripts off** for details or **Preview omissions** while
following updates. If the page draws its contents with scripts, choose **Run** when available or ask Pi for a static
alternative. **Source** still lets you inspect supported text files.

Choose **Source** to read HTML, CSS, JavaScript, JSON, SVG, Markdown or plain text without running the code. Select a
file to see its contents. You can also inspect supported PNG images here. Back and Forward restore the last reading
position for each file while the page is open. If file selection fails in a review, choose **Retry source selection**.
When Pi opens a version by its exact reference, you can also inspect the previous publication’s `index.html` if one
exists. That view is read-only.

### Watch revisions

When Pi selects another version on this branch, the viewer offers to open it in a new tab. The original tab keeps your
position, unsent comments and any running app. Choose **Keep reading** to dismiss the offer for that version until you
reload the page. You can still open the version from **Follow**.

Choose **Follow** to watch Pi publish revisions or switch versions on the same branch. While visible, the preview checks
for changes every two seconds. It tries to keep the same passage in view, or preserves your relative position if the
passage is ambiguous. The last working version stays visible if an update fails. Scripts stay off and the preview is
read-only.

For example, if you opened version 1 and Pi publishes version 2, choose **Open version 2** to use the new version in its
own tab. You can run the new version, export it or comment on it there. In **Follow**, choose **Exit Follow and return
to version 1** or press Escape to return to your original comments and drafts.

### Run the page

Choose **Run** to start the version on screen from its published `index.html`. For an artefact with [local
documents][data], **Run with data** requests separate approval.

**Run** needs JavaScript and a browser that enforces [Connection-Allowlist] and reports its active policy. We tested
Chromium 158. If the browser cannot confirm enforcement, the viewer shows **Scripts remain off**. Expand **Run
unavailable** for preparation errors, such as a missing library. Open **Details** to see any problems that the HTML
parser found in `index.html`. The parser cannot report runtime errors.

Choose **Close** to discard the interactive state. Press Shift+Tab to return to **Close** if the page handles Escape.
Edits already saved to local documents persist. To annotate the page, use **Preview**.

[Connection-Allowlist]: https://developer.chrome.com/blog/connection-allowlist-announcement

### Check desktop and phone layouts

Ask Pi to check a published version in light and dark mode. Pi uses a separate headless Chromium browser for four
screenshots, at 1280×800 and 390×844. Install the matching browser with `pnpm exec playwright-core install chromium` in
the checkout. Ask Pi to scroll to a specific vertical offset in CSS pixels to inspect a lower section.

The report includes overflow, failed loads, console warnings and errors. Check the diagnostics even if the report says
the check completed. The screenshots remain available to Pi until the session closes. The check has no access to
comments or private documents.

### Close a viewer or library

Run `/artefacts close`. Choose the title and version or the library scope. Pi shows when each viewer opened in UTC. Save
or copy unfinished comments first. Choose **Close viewer** to revoke the URL for all tabs that use it. **Keep open**
cancels the request. Closing a browser tab or choosing **Disconnect comments** leaves the viewer available to other
tabs. Pi cannot close a page already loaded in your browser.

## Ask Pi or keep a private note

Use `/artefacts` from the branch that selected the version. Start a comment or expand **Comments**. When the browser
shows an eight-character code, press F8 in Pi to compare the codes. Press Enter only if the code matches the tab that
you want to use. A shared link alone cannot grant someone access to your private notes.

If Pi doesn’t offer F8, choose **Copy code** in the tab, paste the code in Pi and press Enter. You can also type the
code. Return to that tab and choose **Continue in this tab** after either method.

The path to the saved Pi session must be absolute and free of symbolic links. This includes its parent directories. If
the viewer reports a problem with the session path, reopen the session using the real path to the file. Then type
`/artefacts` again. You do not need to move the artefact.

### Add a comment

- **Whole artefact** opens a comment on the version. This option also works in **Source**.
- **Point on page** lets you click or tap a point, or use Tab and Enter. If a code appears, connect the tab and choose
  **Point on page** again. Expand any collapsed sections first. Escape cancels picking. If you switch modes or reload
  the preview frame before adding the comment, pick the element again. The editor keeps your text.
- To quote a passage, choose **Select text**, select text across one or more paragraphs and choose **Comment on
  selection**. Check the exact quotation above the editor before saving. The browser can select text behind another
  element or outside a clipped area. If the quotation differs from what you intended, select the passage again. You can
  switch to source without losing the quotation.

Choose **Ask Pi…** to check the question and what Pi will see. **Ask Pi** sends the question and asks for a reply.
**Send only** adds it to the conversation without starting a reply. **Cancel** leaves a private note in **Comments**.

Choose **Keep private** to save the note without opening the confirmation. Once the note is saved, the editor closes and
clears the draft. **Disconnect comments** ends this tab’s access to private notes. It does not send anything.

### Recover a draft

The viewer saves the draft and its target as you type. Wait for **Draft saved privately** before reloading. Reopen the
same version from the same point in the original conversation and pair again. Clearing the editor leaves the saved draft
intact. Use **Discard draft** to remove it.

If the conversation has moved on, choose **Whole artefact**, then **Find earlier draft**. The viewer looks on the
current branch for the most recent draft of that version and binding. Choose **Copy draft here** to resume or **Dismiss
earlier draft** to keep both points unchanged. Search is available until you save, discard or submit a draft at the
current point. It stops at a previous discard or submission.

If Pi cannot reopen the current point, a warning tells you that text stays in the tab. Reloading loses any unsaved text.
You can still use **Keep private** to keep a local comment.

If another tab changes the draft, compare the two versions. **Use saved draft** replaces the editor contents. **Keep my
edits** saves the text and target in this tab. If Pi cannot confirm a save, use **Retry draft**. If a new selection
conflicts with a saved draft, choose **Use selected text** to move the draft or **Use saved draft** to keep the original
target.

After an unconfirmed submission, retry the same comment. The viewer warns if reloading would lose the attempt. If the
browser kept the attempt across a reload, choose **Whole artefact** or **Comment** and pair again to retry. Check
**Comments** before choosing **Use a new submission** to avoid a duplicate.

### Locate and edit comments

Expand **Comments**. Use **Locate** to return to a pin, or **Locate text** to open any collapsed sections and highlight
a quotation. Activate a numbered group of overlapping markers to see its comments.

For an unsent comment on the selected version, choose **Edit comment** and **Save changes**, or **Delete comment** and
confirm. Press Escape to cancel. Editing keeps the original target and leaves any separate draft untouched.

If the viewer cannot confirm the result, choose **Retry save** or **Retry deletion**. **Stop waiting** interrupts the
request in this tab. The change may already have taken effect. If another tab changed the list, copy any edits before
choosing **Refresh comments**.

### Share feedback and read replies

1. Open **Comments** and choose **Ask Pi…** beside a note. To share several at once, select them on the current page and
   choose **Share selected…**.
2. Check the conversation, title, version and the comments with their targets. Choose **Ask Pi** to request a reply in
   that conversation now or **Send only** to share the comments without requesting a reply. Both choices end the
   pairing. Unselected comments and drafts stay private.
3. Look in the Pi conversation for the receipt. If Pi received the comments but could not start, type “Please answer my
   comments” there. You do not need to share them again. After another turn or a reload, use `/artefacts` to reopen the
   viewer before asking a new question. A request can finish without a saved answer. Pi can still answer on that branch
   after publishing a revision. Checking out another version ends reply access for those comments.
4. Pair again on the current version. For a question about a previous version, expand **Earlier comments**. Choose
   **Replies** beside a sent comment to see the original version and newest replies first. Use **Older replies** to
   continue or **Newest replies** to refresh. Press Escape to return.

If the browser could not confirm delivery, reopen the artefact from Pi and reconnect in **Comments**.

- **Sent** means Pi received the comment. You cannot edit or delete it. You do not need to send it again.
- If you can still edit the note, it remains private.
- If you see **Check delivery**, choose it to check the conversation and the saved session. If the message is missing
  from both, the comments become private and editable again. An inconclusive check leaves the comments pending. The
  check never sends feedback.

### Locate comments on a revision

In **Preview**, expand **Comments**, then **Earlier comments**. **View original** highlights the original element or
quotation. For a whole-artefact comment, the viewer can show the original source if the preview is unavailable. **Return
to version** restores your reading position and draft.

Use **Locate text** or **Locate** to see a match on this version. If the viewer finds several candidates, choose
**Review matches**. Use the arrow keys to compare them. For elements, the viewer dims the rest of the page and numbers
the candidates. Choose **Confirm placement** or press Escape to cancel.

- For a missing or incorrect quotation, select **Choose passage**, highlight the text and choose **Use selection**.
- For an element, use **Place pin** if the original has gone, **Move pin** to adjust a marker or **Pick another
  element** to replace a suggestion.

Confirm the new position. It applies only to the displayed version. The original target stays unchanged. Use **More
earlier comments** to continue, even after an empty page, or **Newest earlier comments** to refresh and check an
uncertain save. Collapsing **Earlier comments** hides the earlier markers.

## Export a version

Choose **Export** in the viewer. Check the version number before downloading. Every format uses the published
`index.html` of the opening version, even while you inspect another file. Exports exclude review comments, local
application data and changes made during a run. Pi suggests a filename based on the title and version.

- **Download static HTML** saves a self-contained, script-free copy. Charts that depend on scripts may be missing. If Pi
  had to omit content, open **Export details** in the file to see what changed.
- **Download PNG** captures the full static page in light mode with a 1280×800 viewport. Above 33,554,432 pixels, choose
  PDF.
- **Download PDF** creates a static copy sized to fit A4 paper. If the content is too wide, use PNG or static HTML.
- **Download interactive HTML** includes the published scripts. Open the file directly in a browser and choose **Run**
  each time. **Close** stops the scripts and discards changes. A local file cannot enforce the same network restrictions
  as the viewer. Run only scripts that you trust, preferably offline.

When you open **Export**, Pi checks whether it can include the scripts and assets in a standalone file. A page that
loads Pi’s local document library needs the viewer. Use static HTML to save the published content.

PNG and PDF keep the sections that you opened in **Preview**. If you go straight to **Source**, the published defaults
apply. Choose **Expand all sections in PNG and PDF** to include every section without changing the preview. Both formats
wrap long lines of code and need the same managed browser as the [layout check][checks]. HTML downloads work without it.
If a download fails, read the explanation in **Export** and check the [interactive export restrictions][restrictions].

[checks]: #check-desktop-and-phone-layouts
[restrictions]: reference.md#interactive-html-export

## Fork a session

If the original artefact has never been published, a fork gets an independent copy of the current working draft. Pi does
not save a snapshot of the files at each conversation entry.

To continue editing a published artefact in another session, use `/clone` at the end of the saved conversation in the Pi
terminal. The two sessions must use the same working directory. If the working files differ from the selected version,
Pi offers a choice for each affected artefact.

Pi recreates labels when it copies a conversation. If a fork differs from the latest saved conversation only in its
labels, the extension offers the same choice. It always requires your approval to copy unpublished changes to a
published artefact.

- **Start from version** uses the selected publication. Pressing Escape also chooses this option.
- **Copy the working draft** copies the files as they were when the prompt opened. Your changes stay unpublished. You
  can edit the two drafts independently. Pi labels an empty draft explicitly. This can happen when the agent publishes
  files directly without editing the draft.

A fork from an earlier point starts with the version selected at that point. Later edits stay in the original session.
If you fork from before the first publication, Pi warns you and leaves that artefact out of the fork. Reopening a fork
keeps any draft that Pi already copied.

## Open the separate review form

Use `/artefacts-review` to edit a private draft without loading the page. To discard a draft, use
`/artefacts-review discard`. Choose a publication on this branch. Type the eight-character code from the browser in Pi,
press Enter and choose **Continue to private review** in the original tab. The form runs without scripts and expires
after two minutes. Choose **Close** in the browser or press Escape in Pi to end the session. If the browser loses the
save response, resubmit the original request before expiry.

Reopen the draft at the same point in the original saved conversation, with the same version and binding. Restarting Pi
opens the last saved entry. In Pi’s conversation tree, use the `all` filter and choose **No summary** if prompted. Pi
selects the parent of a user or custom message and hides some entries even with that filter. The form requires a point
that Pi can select directly. Use the viewer to [find an earlier draft][draft] on the same branch. Forks, other branches
and copies of the session file cannot recover that draft.

Use `/artefacts-review annotate` to choose a version and list its comments. **Add annotation** adds a local
whole-artefact comment without changing the draft. You can also read quotations and pin context. Locate pins in
**Preview**. **Older annotations** shows the next page. The form closes if the conversation point or binding changes.
You can reopen annotations later from the original session file and workspace if the branch still selects the binding
and version.

[draft]: #recover-a-draft

## Manage local documents

An artefact such as a notebook can store documents locally between runs. Ask Pi to enable application data when
publishing it. Turning off the feature in a later publication does not delete documents. Publishing alone never grants
access.

Use the original publication to manage local documents. References, including those in a cloned session, do not grant
access to the documents.

### Let the page use its documents

In a saved Pi session, open the latest version from the original branch with `/artefacts`. Choose **Run with data** and
check the title and version in Pi. Pi selects **Don’t allow** by default. If you choose **Allow for this run**, the page
can read, create, change and delete documents for this run. Save your work before closing the run, changing branches,
selecting another version, publishing an update or reloading Pi. Any of these actions can end access.

If a save fails, copy unsaved work before closing. Reopen the current version and check the saved document before
retrying. Each new run needs approval. **Run** and automated screenshots have no access.

### Let the agent read documents

Run `/artefacts data` and choose an artefact to inspect its documents without revealing their contents. To let the agent
read those documents, run `/artefacts data-grant` and choose the same artefact. The branch must select the latest
published version with data enabled.

Review the request in the separate browser page. The page shows no keys or values. Approve only if you are willing to
share the contents. Values that the agent reads can enter the model context and Pi transcript. The terminal can cancel
the request but cannot approve it. The review expires after two minutes.

Run `/artefacts data-grant` again and choose **Revoke agent access** to stop sharing. The agent has read-only access,
independent of the page’s permission. Only one grant can be active. Publishing, changing the binding, navigating
branches or reloading Pi requires fresh consent. Even a cancelled navigation can revoke access. You can revoke access
while Pi is reading. Values already shared can remain in the transcript.

### Back up documents

Run `/artefacts data-backup` and choose an artefact. Pi saves a private JSON file under `app-data/backups/` in the
store. Pi shows the document count and location. If Pi displays a link, choose **Open backup**. Otherwise choose **Copy
backup path** or **Show backup path** to find the file. Open a copy in a text editor to read the document keys, values
and revisions. Keep the file private. Pi keeps previous backups and has no restore command.

A missing database produces no file. An existing empty database produces an empty backup. If documents change
mid-backup, Pi discards the partial file. Try again for the new revision.

### Remove live data

Select the latest published version on this branch. Run `/artefacts data-remove` and choose the artefact. Check the
title, version and document count in the browser before confirming. Removal deletes the live documents across all
versions. Pi keeps the artefact, backups and operation records. Removal does not securely erase files.

Choose **Cancel** in the browser or **Cancel removal** in Pi to keep the data. Closing the tab leaves the request open
until the two-minute review expires. Changes to the selection or data invalidate approval. Pi can cancel the operation
until its final transaction check. Read the outcome in Pi.

If you are unsure whether removal succeeded, run `/artefacts data-remove` in the same session before changing the
selection. Choose the same artefact. Checking out even the same version again ends access to the earlier receipt from
this picker. Pi can show the last recorded removal and its time. Choose **Done** to keep any new documents. **Review
current documents for removal** starts a separate request that needs fresh approval.

## Check storage and remove temporary files

Use `/artefacts config` or `/artefacts` to check the active storage directory. By default Pi uses `artefacts` in its
agent directory. Save an absolute path with `/artefacts config storageRoot <absolute path>` and reload Pi to apply it. A
trusted project’s `.pi/artefacts.json` can override your agent setting. Changing the path does not move your existing
data.

Use a local APFS or HFS volume on macOS, or ext4, XFS, btrfs or tmpfs on Linux. For private review, keep the original
session file at a path without symbolic links. Use APFS on macOS. On Linux, private review requires glibc with `statx`
support, readable procfs mount information and a filesystem that reports file creation time and mount identity. Cleanup
also needs file creation times.

Run `/artefacts usage` to see logical sizes for editable drafts, publications, shared libraries, operation records and
application data. Like the catalogue, usage defaults to the current session. Use `/artefacts usage workspace` or
`/artefacts usage global` to include other sessions. Pi counts each draft where it was created. All versions and
application data count towards the original artefact, even when you publish through a reference in another workspace.
Shared libraries can appear in multiple reports. The totals exclude temporary files, caches, comments, exports, backups
and some metadata. They cannot predict how much disk space cleanup will recover.

### Remove temporary draft copies

When Pi inherits an unpublished draft, it saves a temporary copy of the files to create an independent working draft.
Run `/artefacts cleanup` while Pi is idle to choose a temporary copy from the current session. The list shows up to five
copies per page. Each row shows the title and original size. You can move between pages or press Escape to cancel.

Review the selection before confirming. Removal keeps the working draft, published versions, shared libraries, comments
and application data. **Resume removal** continues a deletion that you already approved. Some of those files may have
been removed, so the original size can exceed the space that you will recover.

Check the store, title and size before choosing **Remove files**. Pi selects **Keep files** by default. Use the arrow
keys to page through the details on a small terminal. If Pi shows **Confirm deletion**, press the two indicated keys in
order. If the result is uncertain, reopen `/artefacts cleanup` in the same session and look for the same copy number. If
the number is missing, do not retry with another copy.

### Remove publication staging files

Run `/artefacts cleanup publications` while Pi is idle. The list shows up to four publication attempts per page in the
current session. You can remove temporary files after a successful publication. Pi also lists failed attempts if another
publication changed the latest version and Pi recorded that file collection finished. Pi keeps files from attempts that
could still resume or lack a record of completed collection.

Check the title, version and outcome before choosing **Remove files**. Pi selects **Keep files** by default. Removal
keeps the working draft, version history, shared libraries and publication receipts. If Pi stops during removal, run
`/artefacts cleanup publications` again in the same session and choose **Resume removal** for the approved attempt. The
original size includes any files already removed.
