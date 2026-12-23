# pi-artefacts

Ask Pi to build an explanation, a chart or a small app and open it in your browser. Keep working in the same
conversation, pin comments to the result and watch Pi publish revisions. Your artefacts stay on your computer.

> Generate me an artefact to explain how a solar eclipse works.

[![Pi creates a solar eclipse diagram. Choosing Run lets you move the Moon into totality.][create-preview]][create]

[Watch the walkthrough (MP4)][create] · [How we recorded the demos][recording]

The demos use scripted replies. Pi and the browser run the extension in fresh local sessions.

[create-preview]: docs/demos/create.webp
[create]: docs/demos/create.mp4
[recording]: docs/development.md#record-the-demos

## Install

Use Pi 1.10.0, pnpm 12.11.2 and Node 24.15 or later in the 24.x series, or Node 26 or newer. Supported platforms are
macOS on Apple silicon with arm64 Node, and Linux on arm64 or x64.

From the root of this checkout, run

```sh
pnpm install --frozen-lockfile
pnpm build
pi install "$PWD"
```

Keep the checkout in place. Start Pi or type `/reload` in an existing session. Run `/artefacts config` to see where Pi
saves your work. To uninstall, run `pi remove "$PWD"` in the same directory.

The storage format can change before the first release. If you tried an earlier build, keep its store intact. Before
updating, use `/artefacts config storageRoot <absolute path>` to select a new, empty directory. Pull the changes, repeat
the first two commands and reload Pi. Use a new session for the new store. Pi cannot migrate earlier stores.

## Create and explore

Ask Pi to make an HTML artefact and publish it locally. On an empty branch, type `/artefacts` and choose **Insert
example prompt** to start. You can edit the prompt before sending it. For the eclipse example, try asking for buttons to
show the different phases. Pi can use bundled libraries for diagrams, plots, equations and syntax highlighting.

1. When Pi finishes, type `/artefacts` and select your artefact.
2. Read the **Preview** in your usual browser or choose **Source** to inspect the files. Both leave scripts off.
3. Choose **Run** to try the interactive page. **Close** takes you back to the preview.

Keep the viewer URL private. Anyone who can reach the local viewer with that link can read the files. If the browser
cannot enforce the network restrictions for **Run**, you can still [read the preview and inspect the source][viewer].

[viewer]: docs/guide.md#view-run-and-check-a-version

## Ask Pi about a detail

Open **Comments**. When a code appears, press F8 in Pi. Press Enter only if the codes match. If F8 is unavailable, enter
the code at the prompt in Pi. Return to the browser and choose **Continue in this tab**.

- For a diagram, choose **Point on page** and click the part that interests you.
- For a passage, choose **Select text**, highlight the words and choose **Comment on selection**.
- For a question about the entire page, choose **Whole artefact**.

Write your question and choose **Ask Pi…**. Check the conversation, the selection and your words. **Ask Pi** sends the
question and requests a reply. **Cancel** keeps the note private.

Watch Pi respond in the terminal. To read a saved answer, open **Comments**, reconnect and choose **Replies** beside
your question. On a newer version, look under **Earlier comments**.

Want to think it over? Choose **Keep private**. You can ask Pi about the note later from **Comments**.

[![Ask Pi why the corona disappears outside totality.][review-preview]][review]

[Watch the conversation (MP4)][review] · [Drafts, replies and earlier comments][comments]

[review-preview]: docs/demos/review.webp
[review]: docs/demos/review.mp4
[comments]: docs/guide.md#ask-pi-or-keep-a-private-note

## Follow revisions

When Pi publishes a change, choose **Open version 2** to see the revision in a new tab or **Keep reading version 1** to
dismiss the offer. Choose **Follow** to watch new previews appear as Pi works. **Exit Follow** returns you to the
original version and your comments.

[![The revised explanation appears beside a new illustration of the corona.][revisions-preview]][revisions]

[Watch a revision appear (MP4)][revisions]

[revisions-preview]: docs/demos/revisions.webp
[revisions]: docs/demos/revisions.mp4

## Find earlier work

Type `/artefacts` to reopen recent work. Choose **Browse history** to find earlier versions or **Search workspace** to
search across sessions. You can also type `/artefacts open corona` to search for “corona”. Use `/artefacts gallery` to
browse this session in your browser. In Pi, choose **Open for review** on a search result or in version history to
comment on the version selected on this branch. The browser library opens versions read-only.

If you use `pi-session-footer`, the [Artefacts widget][footer] shows the selected version or the number of artefacts on
this branch.

[footer]: docs/guide.md#show-artefacts-in-the-pi-footer

[![Find the original eclipse diagram and check that Pi still selects version 2.][gallery-preview]][gallery]

[Watch the library search (MP4)][gallery] · [Search and version history][find]

[gallery-preview]: docs/demos/gallery.webp
[gallery]: docs/demos/gallery.mp4
[find]: docs/guide.md#find-a-publication

## Let an app remember a choice

Ask Pi to add local storage to an artefact. Choose **Run with data** and approve access in Pi. The page can read and
change its own documents for this run. Save before you close, switch branches or versions, publish an update or reload
Pi. Each new run needs approval, and Pi needs separate permission to read the data.

[![Save a favourite eclipse phase and restore it in a new run.][data-preview]][data]

[Watch a setting persist (MP4)][data] · [Permissions, backup and deletion][documents]

[data-preview]: docs/demos/data.webp
[data]: docs/demos/data.mp4
[documents]: docs/guide.md#manage-local-documents

## Save a copy

Open **Export** and download static HTML to read offline. It leaves out scripts, comments and application data. The
layout can change. Interactive HTML includes scripts and has weaker network isolation. Only choose **Run** in an
exported file if you trust the code.

For PNG, PDF and automated screenshots, install the separate headless browser with
`pnpm exec playwright-core install chromium` in the checkout.

[![Download a static HTML file and open it offline.][export-preview]][export]

[Watch the offline export (MP4)][export] · [Export formats][formats]

[export-preview]: docs/demos/export.webp
[export]: docs/demos/export.mp4
[formats]: docs/guide.md#export-a-version

## Documentation

- [User guide][guide] covers commands, private review, session forks, recovery and cleanup.
- [Authoring skill][skill] explains how Pi creates, publishes and checks an artefact.
- [Development][development] covers builds, tests, Nix and recording the demos.
- [Architecture][architecture] explains how the extension is organised. The [technical reference][reference] covers
  command results, storage and browser isolation.

[guide]: docs/guide.md
[skill]: resources/skills/artefacts-authoring/SKILL.md
[development]: docs/development.md
[architecture]: docs/architecture.md
[reference]: docs/reference.md

## Licence

[MIT][licence].

[licence]: ./LICENSE
