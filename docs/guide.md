# Using Pi Artefacts

[Install Pi Artefacts][readme], then try the eclipse example below. Type commands in Pi between replies. Use a saved
conversation if you want to keep private notes or let an app save data.

- [Create and revise an artefact][create]
- [Find earlier work][find]
- [View, run and check a version][view]
- [Ask Pi or keep a private note][review]
- [Export a version][export]
- [Fork a session][fork]
- [Write a note without opening the artefact][form]
- [Save, share or delete app data][data]
- [Check storage and remove temporary files][storage]
- [Update or uninstall][update]

[readme]: ../README.md#install
[update]: #update-or-uninstall
[create]: #create-and-revise-an-artefact
[find]: #find-earlier-work
[view]: #view-run-and-check-a-version
[review]: #ask-pi-or-keep-a-private-note
[export]: #export-a-version
[fork]: #fork-a-session
[form]: #write-a-note-without-opening-the-artefact
[data]: #manage-local-documents
[storage]: #check-storage-and-remove-temporary-files

## Create and revise an artefact

Try this prompt in Pi.

> Make an artefact that shows how a solar eclipse works. Draw the Sun, Moon and Earth. Let me move the Moon and see
> where the shadow falls.

Type `/artefacts` and choose the diagram. To change it, continue the conversation.

> Add a slider so I can move the Moon slowly. Keep the original diagram for comparison.

Pi edits a draft. Each time Pi publishes it, you get a new version on your computer. You can reopen earlier versions
even after Pi changes the draft.

For charts, diagrams, maths or code examples, ask Pi to use the [built-in libraries][libraries]. The viewer doesn’t
download libraries from the web. Each version can include up to 200 files and 16 MiB in total.

[libraries]: reference.md#offline-library-catalogue

## Find earlier work

Type `/artefacts` to reopen recent work. Your last selection appears first. Choose a title to comment, watch for updates
or run an app with its saved data.

**Can comment** means you can discuss this version on the current branch. **Read-only** lets you look around without
changing which version Pi will edit.

- Choose **Browse history** to look through this session’s work.
- Choose **Search workspace** or type `/artefacts open solar eclipse` to find work across conversations in the same
  folder.
- Choose **Library in browser · this workspace** to browse in a read-only tab. To comment, go back to the search results
  in Pi and choose **Open for review**. If several entries point to the same version, choose one with `/artefacts`.
- For an unpublished draft, select its title to see where to resume. Use `/tree` to switch branches or `/resume` to
  search all folders for another conversation.

To discuss version 1 while you’re working on version 2, open version 1 and expand **Read-only**. Choose **Show the exact
request for Pi** and paste it into the conversation. Pi can refer to the original without disturbing your draft.

### Search other conversations

`/artefacts list` and `/artefacts gallery` start with work created in this session. **This workspace** includes
everything created in the same folder. To search all folders, use `/artefacts gallery global`. If you opened an artefact
from another conversation, look for it where you first made it. A copy appears in the session that created the copy.

Keep the library link private. Anyone who can open it can choose **All workspaces** and read published versions from
other conversations.

Search checks titles, descriptions and the text in the latest published page. It ignores case and spacing. It skips
private comments, unpublished files, earlier versions and text added by scripts.

If a page is too large to search, choose **Search titles and descriptions**. **Include page text** switches back. If a
file is missing or damaged, clear the search to browse by title.

Select a result to see the matching passage. Choose **Version history** in Pi or **History** in the browser to see
earlier versions. **Back** in Pi and **Back to results** in the browser return to your search.

### Show artefacts in the Pi footer

If you use `pi-session-footer`, the **Artefacts** widget shows what you can reopen with `/artefacts` on this branch. For
example, `1 artefact · v2` means that version 2 is selected. With several selections you see the count. The widget
disappears on an empty branch. Browsing an older version leaves the footer unchanged.

Rich and Workflow include the widget. Use `/footer config` to add it to a custom layout, move it or hide it.

## View, run and check a version

Type `/artefacts`, select a title with the arrow keys and press Enter. Check the version number if you’ve gone back to
an earlier point in the conversation.

Pi opens the page in your usual browser. On Linux you need `gio open` and a default browser. Keep the link private.
Anyone who can reach the viewer with the link can read the files. Pi keeps the link out of the conversation.

### Read the preview or inspect the source

**Preview** shows the page with scripts, forms and links turned off. Expand **Scripts off** to see what’s missing. If a
diagram needs JavaScript, choose **Run** or ask Pi for a static version.

Choose **Source** to inspect the code, text files or PNG images. Select a file to read it. Back and Forward remember
your position in each file until you close the tab. If a file won’t open, choose **Retry source selection** if
available.

### Watch revisions

When Pi switches versions, choose **Open version 2** to see the new version in a separate tab. The original tab keeps
your place, unsent comments and any running app. **Keep reading** dismisses the offer until you reload.

Choose **Follow** to watch the preview update as Pi works. The viewer tries to keep the same passage in view. If an
update fails, you can still read the last version. Press Escape to return to your original comments and drafts.

To run, export or comment on a new version, open it in its own tab.

### Run the page

Choose **Run** to interact with the page. If the app needs [saved data][data], choose **Run with data**.

If you see **Scripts remain off**, check that JavaScript is on and try a browser that supports [network
restrictions][network], such as Chromium 158. Expand **Run unavailable** to check for a missing library or another
problem with the page.

**Close** ends the run. You’ll lose unsaved changes. If the page uses Escape for its own controls, press Shift+Tab to
get back to **Close**. Return to **Preview** to add a comment.

[network]: https://developer.chrome.com/blog/connection-allowlist-announcement

### Check desktop and phone layouts

Run `pnpm exec playwright-core install chromium` in the extension folder. Then ask Pi to check the page on desktop and
phone in light and dark mode.

Pi takes four screenshots and reports anything that didn’t fit or failed to load. Ask Pi to scroll down to check a lower
section. Pi can use the screenshots until the session closes. These checks can’t read your comments or saved app data.

### Close a viewer or library

Closing a tab leaves the link active. To stop anyone from opening it again, save your unfinished comments, type
`/artefacts close` in Pi and choose **Close viewer** for the page or library. Other tabs can still display content
they’ve already loaded.

## Ask Pi or keep a private note

Use `/artefacts` from the branch that selected the version. Start a comment or expand **Comments**. When the browser
shows an eight-character code, press F8 in Pi to compare the codes. Press Enter only if the code matches the tab that
you want to use. A shared link alone cannot grant someone access to your private notes.

If Pi doesn’t offer F8, choose **Copy code** in the tab, paste the code in Pi and press Enter. You can also type the
code. Return to that tab and choose **Continue in this tab** after either method.

If Pi reports a problem with the session path, reopen the session using its full path without symbolic links, then type
`/artefacts` again. You don’t need to move the artefact.

### Add a comment

- For a diagram, choose **Point on page**, then click or tap a detail. You can also use Tab and Enter. Expand any
  collapsed sections first. Press Escape to cancel.
- For a passage, choose **Select text**, highlight the words and choose **Comment on selection**. Check the quotation
  above the editor. A browser selection can include words hidden behind another part of the page.
- For a general question, choose **Whole artefact**. This also works in **Source**.

If you need to connect the tab or reload the preview, choose **Point on page** again. The editor keeps your words.

Choose **Ask Pi…** to check the question and what Pi will see. **Ask Pi** sends the question and asks for a reply.
**Send only** adds it to the conversation without starting a reply. **Cancel** leaves a private note in **Comments**.

Choose **Keep private** to save the note for yourself. **Disconnect comments** hides your notes in this tab without
sending them.

### Recover a draft

Wait for **Draft saved privately** before reloading. Reopen the same version in the original conversation and connect
the tab again. Clearing the text box leaves the saved draft in place. Choose **Discard draft** to delete it.

If the conversation has moved on, choose **Whole artefact**, then **Find earlier draft**. Choose **Copy draft here** to
continue writing. Look for the draft before saving or discarding another on this branch. The search stops at the last
submitted comment or discarded draft.

If the viewer says your words are only in this tab, copy them or choose **Keep private** before reloading.

If two tabs have different edits, compare them. **Use saved draft** loads the saved copy. **Keep my edits** saves the
words and selection in this tab. **Use selected text** attaches your draft to a new passage.

If you’re unsure whether a draft was saved, choose **Retry draft**. For a comment, retry the same save. Check
**Comments** before choosing **Use a new submission** so you don’t create a duplicate.

### Locate and edit comments

Expand **Comments**. Use **Locate** to return to a pin, or **Locate text** to open any collapsed sections and highlight
a quotation. Activate a numbered group of overlapping markers to see its comments.

For an unsent comment on the selected version, choose **Edit comment** and **Save changes**, or **Delete comment** and
confirm. Press Escape to cancel. Editing keeps the original target and leaves any separate draft untouched.

If the viewer cannot confirm the result, choose **Retry save** or **Retry deletion**. **Stop waiting** interrupts the
request in this tab. The change may already have taken effect. If another tab changed the list, copy any edits before
choosing **Refresh comments**.

### Share feedback and read replies

Open **Comments** and choose **Ask Pi…** beside a note. To send several notes together, select them on the same page and
choose **Share selected…**. Check the conversation, version and selection before sending. Other notes and drafts stay
private.

Watch for the answer in Pi. If Pi received your question but didn’t start a reply, type “Answer my comments” in that
conversation. You don’t need to send the question again.

Sending disconnects the tab from your private notes. To read a saved answer, reconnect in **Comments** and choose
**Replies** beside the question. On a newer version, look under **Earlier comments**. Some answers appear only in Pi.

To ask another question after Pi replies or reloads, reopen the page with `/artefacts`. Pi can still answer a question
after publishing a revision. If you check out a different version, Pi can no longer add replies to those comments.

#### Did Pi get my question?

If you’re unsure, reopen the artefact from Pi and reconnect in **Comments**.

- **Sent** means Pi received your comment. It’s part of the conversation and you can no longer edit or delete it.
- If you can edit the note, it’s still private.
- **Check delivery** looks for your message without sending it again. If the message is missing from both the
  conversation and the saved session, you can edit it again. If Pi can’t tell, the comment stays pending.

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

Confirm the new position. This moves the marker only on the current version. The original stays as it was. To hide
earlier markers, collapse **Earlier comments**.

## Export a version

Choose **Export** and check the version number. Pi exports the published page, even if you’re reading a different file
in **Source**. The download leaves out comments, saved app data and changes made during a run.

- **Download static HTML** saves a self-contained, script-free copy. Charts that depend on scripts may be missing. If Pi
  had to omit content, open **Export details** in the file to see what changed.
- **Download PNG** saves the full page in light mode. If the page is too long, choose PDF.
- **Download PDF** creates a static copy sized to fit A4 paper. If the content is too wide, use PNG or static HTML.
- **Download interactive HTML** includes the published scripts. Open the file directly in a browser and choose **Run**
  each time. **Close** stops the scripts and discards changes. A local file cannot enforce the same network restrictions
  as the viewer. Run only scripts that you trust, preferably offline.

An app that uses Pi’s local documents needs the viewer to run. You can still download a static copy.

PNG and PDF keep the sections that you opened in **Preview**. If you go straight to **Source**, the published defaults
apply. Choose **Expand all sections in PNG and PDF** to include every section without changing the preview. Both formats
wrap long lines of code and need the [same browser as the layout check][checks]. HTML downloads work without it.

[checks]: #check-desktop-and-phone-layouts

## Fork a session

To try a different idea without losing the original, type `/clone` at the end of a saved conversation. Use the same
working folder for both sessions.

If you’ve changed a published artefact, Pi asks where to start.

- **Start from version** opens the selected version. Escape chooses this option too.
- **Copy the working draft** includes your unpublished changes. You can edit each copy independently.

If you’ve never published the artefact, Pi copies the current draft. Pi doesn’t keep a draft for every message.

If you fork from an earlier point, you get the version selected there. Changes after that point stay in the original
conversation. A fork from before the first publication leaves out an artefact that you published later.

## Write a note without opening the artefact

Type `/artefacts-review` to write a private draft without opening the artefact. Choose a version, enter the browser code
in Pi and press Enter. In the original tab, choose **Continue to private review**. The form expires after two minutes.
Choose **Close** or press Escape in Pi to finish.

- To reopen the draft, return to the same point in the original conversation. If you’ve moved on, [find the earlier
  draft][draft] in the viewer. Forks and copies of the session don’t include private drafts.
- To discard it, type `/artefacts-review discard`.
- To read comments or add a note about the whole page, type `/artefacts-review annotate`. **Add annotation** saves a
  private comment and leaves your draft alone. To see pins on the page, open **Preview**.

[draft]: #recover-a-draft

## Manage local documents

Ask Pi to let a notebook save your entries or a diagram remember your settings. Manage this data from the original
conversation. Copies and cloned sessions don’t get access. Publishing a new version doesn’t give the app permission to
read your data. Turning off storage in a later version leaves your documents intact.

### Let the page use its documents

Open the latest version from the original branch with `/artefacts`. Choose **Run with data** and check the title and
version in Pi. **Allow for this run** lets the app read, create, change and delete its own documents until the run ends.
**Run** and automated screenshots can’t access them.

Save before closing the app, switching branches or versions, publishing an update or reloading Pi. If a save fails, copy
your work before closing and check the saved document when you reopen the app.

### Let Pi read your documents

Type `/artefacts data` to see the number of saved documents. To let Pi read them, return to the original branch. The
latest version must be selected there and have app data enabled. Type `/artefacts data-grant` and choose the app.
Approve in the browser within two minutes. Pi can read the documents but can’t change them. The app’s own permission is
separate.

Pi may send the contents to the model and include them in the conversation. To stop further reads, run
`/artefacts data-grant` again and choose **Revoke agent access**. You can do this even while Pi is reading. Revoking
access doesn’t erase anything already in the conversation.

You can share one app’s documents at a time. Publishing a version, switching versions or branches, or reloading Pi ends
access. Even starting a branch switch and cancelling it can end access.

### Back up documents

Run `/artefacts data-backup` and choose an artefact. Pi saves a private JSON file under `app-data/backups/` in the
store. Pi shows the document count and location. If Pi displays a link, choose **Open backup**. Otherwise choose **Copy
backup path** or **Show backup path** to find the file. Open a copy in a text editor to read the document keys, values
and revisions. Keep the file private. Pi keeps previous backups and has no restore command.

If the app has never created a database, Pi skips the backup. If a document changes during the backup, Pi discards the
partial file. Try again.

### Remove live data

To delete an app’s saved documents, select its latest version, type `/artefacts data-remove` and choose the app. Check
the title, version and document count before confirming in the browser.

This deletes documents for **all versions** of the app. Pi keeps the artefact, backups and a record of the deletion.
Deleting documents doesn’t securely erase files.

Choose **Cancel** in the browser or **Cancel removal** in Pi to stop. Closing the tab leaves the request open for up to
two minutes. Check the result in Pi.

If you’re unsure what happened, run `/artefacts data-remove` again in the same session before switching or reselecting
versions. Choose the same app to see the last recorded deletion. Choose **Done** to keep any new documents.

## Check storage and remove temporary files

Type `/artefacts config` to see where Pi saves your work. By default Pi uses the `artefacts` folder in its agent
directory. To change the folder, type `/artefacts config storageRoot <absolute path>` and reload Pi. This doesn’t move
your files. A trusted project can override the setting in `.pi/artefacts.json`.

Use a [supported local filesystem][filesystems]. For private notes, keep the original session file at a path without
symbolic links.

Type `/artefacts usage` to see how much space this session’s work takes up. Add `workspace` for the current folder or
`global` for all folders. Shared libraries can appear in several reports. The totals exclude comments, exports, backups,
temporary files and caches, so they won’t tell you exactly how much space cleanup will free.

[filesystems]: reference.md#filesystems

### Remove temporary draft copies

Pi can leave temporary files behind when it copies a draft into a new session. Type `/artefacts cleanup` in that
session. Check the title and size, then choose **Remove files**. Your working draft, published versions, comments and
app data stay in place.

If Pi stops partway through, run the command again. Choose **Resume removal** for the same copy number. If the number is
missing, don’t select another copy.

### Remove temporary files after publishing

Type `/artefacts cleanup publications` to see temporary files that Pi no longer needs for publishing. Check the title,
version and result, then choose **Remove files**. Your draft and version history stay in place.

If Pi stops partway through, run the command again and choose **Resume removal** for the same item. The original size
includes any files already removed.

## Update or uninstall

Before the first release, updates can change how Pi stores artefacts. Pi can’t convert older folders. To keep your
existing work, leave the old folder intact. Before updating, use `/artefacts config storageRoot <absolute path>` to
choose a new, empty folder.

In the extension folder, run

```sh
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
```

Reload Pi and start a new session.

To uninstall, run `pi remove "$PWD"` from the extension folder.
