# pi-artefacts

Build a diagram, chart or small app with Pi and open it in your browser. Point to a detail, ask a question or request a
change. You can return to any version. Your artefacts stay on your computer.

> Generate me an artefact to explain how a solar eclipse works.

[![Pi creates a solar eclipse diagram. Choosing Run lets you move the Moon into totality.][create-preview]][create]

[Watch the walkthrough (MP4)][create]

[create-preview]: docs/demos/create.webp
[create]: docs/demos/create.mp4

## Install

You need Pi 1.10.0, pnpm 12.11.2 and Node.js 24.15 or later in the 24.x series, or Node.js 26 or newer. Use Linux (x64
or arm64) or an Apple silicon Mac with arm64 Node.js.

```sh
git clone https://github.com/underwhelmingperformance/pi-artefacts.git
cd pi-artefacts
pnpm install --frozen-lockfile
pnpm build
pi install "$PWD"
```

Start Pi or type `/reload` in an open session. Keep the folder in place. Pi loads the extension from there.

[Update or uninstall][update]

[update]: docs/guide.md#update-or-uninstall

## Create and explore

Type the prompt above, or choose **Insert example prompt** from `/artefacts` in a new conversation. Add “Give me a
slider to move the Moon” and send the prompt.

1. When Pi finishes, type `/artefacts` and select your artefact.
2. Read the **Preview** or choose **Source** to see the files. Neither runs the code.
3. Choose **Run** to move the Moon. **Close** takes you back to the preview.

Keep the browser link private. Anyone who can reach the viewer with that link can read the files.

## Ask Pi about a detail

Open **Comments**. When a code appears, press F8 in Pi. Press Enter only if the codes match. If F8 is unavailable, enter
the code at the prompt in Pi. Return to the browser and choose **Continue in this tab**.

- For a diagram, choose **Point on page** and click the part that interests you.
- For a passage, choose **Select text**, highlight the words and choose **Comment on selection**.
- For a question about the entire page, choose **Whole artefact**.

Try “Why can’t I see the corona?” Choose **Ask Pi…** to check which conversation will receive your question. Choose
**Ask Pi** to send it or **Cancel** to keep it private.

Watch Pi respond in the terminal. To read a saved answer, open **Comments**, reconnect and choose **Replies** beside
your question. On a newer version, look under **Earlier comments**.

To save a thought for later, choose **Keep private**. You can send it from **Comments** whenever you’re ready.

[![Ask Pi why the corona disappears outside totality.][review-preview]][review]

[Watch the conversation (MP4)][review] · [Drafts, replies and earlier comments][comments]

[review-preview]: docs/demos/review.webp
[review]: docs/demos/review.mp4
[comments]: docs/guide.md#ask-pi-or-keep-a-private-note

## Follow revisions

Ask Pi to show what happens at totality. Choose **Open version 2** to see the result in a new tab. Your original tab
keeps your place and your comments.

Choose **Follow** to watch the diagram change as Pi works. **Exit Follow** takes you back to the original.

[![The revised explanation appears beside a new illustration of the corona.][revisions-preview]][revisions]

[Watch a revision appear (MP4)][revisions]

[revisions-preview]: docs/demos/revisions.webp
[revisions]: docs/demos/revisions.mp4

## Find earlier work

Type `/artefacts` to reopen recent work or `/artefacts open corona` to search for “corona”. Choose **Browse history**
for older versions or **Search workspace** to look across conversations.

Use `/artefacts gallery` to browse in a read-only tab. Keep the library link private. It gives access to all workspaces.
To comment, choose **Open for review** in Pi when available.

If you use `pi-session-footer`, the [Artefacts widget][footer] shows your current version or a count of available
artefacts.

[footer]: docs/guide.md#show-artefacts-in-the-pi-footer

[![Find the original eclipse diagram and check that Pi still selects version 2.][gallery-preview]][gallery]

[Watch the library search (MP4)][gallery] · [Search and version history][find]

[gallery-preview]: docs/demos/gallery.webp
[gallery]: docs/demos/gallery.mp4
[find]: docs/guide.md#find-earlier-work

## Let an app remember a choice

Ask Pi to make the diagram remember your favourite eclipse phase. Choose **Run with data** and approve access in Pi.
Save before closing the app or switching versions. Each run needs your approval. Pi needs separate permission to read
the saved data.

[![Save a favourite eclipse phase and restore it in a new run.][data-preview]][data]

[Watch the app remember a choice (MP4)][data] · [Permissions, backup and deletion][documents]

[data-preview]: docs/demos/data.webp
[data]: docs/demos/data.mp4
[documents]: docs/guide.md#manage-local-documents

## Save a copy

Choose **Export** and download static HTML to read offline. The copy leaves out scripts, comments and app data. Some
diagrams may look different or need scripts to appear.

An interactive HTML file can make network requests that the viewer would block. Only choose **Run** in an exported file
if you trust the code.

For PNG, PDF or screenshots, run `pnpm exec playwright-core install chromium` in the extension folder.

[![Download a static HTML file and open it offline.][export-preview]][export]

[Watch the offline export (MP4)][export] · [Export formats][formats]

[export-preview]: docs/demos/export.webp
[export]: docs/demos/export.mp4
[formats]: docs/guide.md#export-a-version

## Documentation

[User guide][guide] · [Authoring skill][skill] · [Development][development] · [Architecture][architecture] · [Technical
reference][reference]

[guide]: docs/guide.md
[skill]: resources/skills/artefacts-authoring/SKILL.md
[development]: docs/development.md
[architecture]: docs/architecture.md
[reference]: docs/reference.md

## Licence

[MIT][licence].

[licence]: ./LICENSE
