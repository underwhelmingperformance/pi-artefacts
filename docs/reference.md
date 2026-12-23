# Technical reference

This reference describes the Pi commands, storage protocols and browser boundaries. See the [user guide][guide] for
tasks, the [authoring skill][skill] for tool requests, [development] for verification and [architecture] for ownership.
The TypeScript examples use internal modules from the checkout. The package exposes no public extension API.

- [Pi integration and command results][pi]
- [Storage and recovery][storage]
- [Application data and review][application]
- [Libraries and rendering][libraries]
- [Viewer lifecycle and isolation][viewer]

[guide]: guide.md
[skill]: ../resources/skills/artefacts-authoring/SKILL.md
[development]: development.md
[architecture]: architecture.md
[pi]: #pi-integration-and-command-results
[storage]: #storage-and-recovery
[application]: #application-data-and-review
[libraries]: #libraries-and-rendering
[viewer]: #viewer-lifecycle-and-isolation

## Pi integration and command results

`src/extension.ts` registers the package through `registerNativePiAuthoring`. The workspace ID is Pi’s absolute working
directory after lexical normalisation. The extension does not resolve symbolic links, query Git or infer a workspace
from the ambient process directory. The internal adapter can also take an explicit workspace ID. Session shutdown waits
for active operations before releasing the store lease.

The terminal, JSON and RPC modes support configuration, catalogue and usage commands. Plain print mode does not. The
`artefact` tool’s `list` action supports machine-readable queries in print mode.

### Configuration

`/artefacts config` reports the agent file, agent settings, effective settings, active storage root when available and
whether a reload is required. JSON and RPC use `pi-artefacts:configuration`. Settings come from the first applicable
source in this order.

1. An explicit host override.
2. `.pi/artefacts.json` in a trusted project.
3. `artefacts.json` in Pi’s agent directory.
4. The `artefacts` subdirectory of the agent directory.

A settings file accepts `schemaVersion: 1` and an optional absolute `storageRoot`. The file limit is 16 KiB and the path
limit is 4 KiB in UTF-8. Saving a new root updates the agent setting. It takes effect on reload unless a higher priority
setting overrides it.

### Catalogue

`/artefacts list` accepts a JSON object with optional `scope`, `query` and `cursor`. The default scope is `session`. The
other choices are `workspace` and `global`. Scope filters by creation origin, independently of the selected version or
feedback permissions. The command returns catalogue metadata, up to 20 artefacts per page. Version history lists the
identifier, version, title, description, UTC timestamp, file count and logical size of each publication. Metadata alone
does not verify file contents.

JSON and RPC send one `pi-artefacts:catalogue` custom message with `triggerTurn: false`. On success, `details` and the
serialised `content` specify `schemaVersion: 1`, `ok: true`, `action: "list"`, `selection: { scope, query }` and
`value: { items, nextCursor? }`. Reuse `nextCursor` as `cursor` with the same scope and exact query. A changed inventory
or invalid cursor returns `ok: false` with `error.code: "stale_cursor"`. Omit the cursor to restart. The selection limit
is 8 KiB, the decoded cursor limit is 1 KiB and the query limit is 1 KiB in UTF-8.

An empty scope or no matches produces an empty `items` array. Missing or invalid catalogue records produce errors. Only
one catalogue command runs at a time. Revoking the client closes native dialogues and discards late results. The command
disposes of its client on exit without appending authoring records or starting a model turn.

### Text search

The terminal catalogue and browser gallery compare substrings of titles, artefact descriptions and the static body text
of the latest published `index.html`. The extractor decodes HTML entities, separates text nodes with spaces, lowercases
text and collapses whitespace. It excludes scripts, styles, templates, head content, comments, `noscript` and subtrees
with `hidden`, including in SVG. CSS and `aria-hidden` do not affect this rule. Search ignores attributes, form values,
private feedback, version descriptions, earlier versions, drafts and supporting files. It never executes scripts.

An empty or whitespace-only query reads metadata only. In Pi and the browser, **Search titles and descriptions** also
uses only metadata. This option appears when a text search exceeds its limits. Switching search modes starts again at
the first page with the same query and scope. The tool and machine commands still search page text for non-empty
queries.

A full search reads metadata in batches of 100. It checks the latest publication for each artefact in scope. It verifies
the files and libraries before using cached text, even if the title matches. A missing or corrupt file fails the search.
Concurrent creation or publication invalidates the result. Cancellation takes effect between reads and on either side of
parsing.

Each input allows 256 KiB of HTML, 10,000 parser allocations, 128 levels of nesting and 256 KiB of extracted text. A
result page allows 4 MiB. The cache keeps up to 64 entries and 2 MiB of UTF-8 keys and text. Eviction leaves cursors
valid. No limit applies to total catalogue size.

### Usage

In the terminal, run `/artefacts usage` with an optional scope of `session`, `workspace` or `global`. In JSON and RPC
modes, `/artefacts usage` accepts an optional JSON object containing `scope`, with the same scopes and default as the
catalogue. JSON and RPC send one `pi-artefacts:published-content-usage` custom message with `triggerTurn: false`. On
success, `details` and JSON `content` specify `schemaVersion: 1`, `ok: true`, `action: "published-content-usage"` and
`value`. The value includes `label: "Artefact content usage"`, `scope`, the caller’s
`origin: { sessionId, workspaceId }` and the following measurements.

| Fields                                   | Measurement and attribution                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `draftCount`, `checkedDraftPayloadBytes` | Installed editable drafts and current file sizes by original draft owner, including detached drafts and drafts created on attachment.                |
| `versionCount`, `declaredPayloadBytes`   | All committed versions, including history, and the sum of their declared file sizes by artefact origin. Copies count separately.                     |
| `checkedLibraryBundleBytes`              | File sizes of distinct referenced bundles, once per report. One bundle can contribute to multiple scope totals.                                      |
| `checkedOperationJournalBytes`           | Encoded operation records, including reservations. Session scope uses the operation session. Workspace scope uses the artefact’s original workspace. |
| `unassignedOperationJournalBytes`        | In global scope, operation bytes without an established artefact origin, such as a reservation before creation. Zero in other scopes.                |
| `checkedAppDataStateBytes`               | Canonical JSON size of current application documents and receipts, including removal records, by artefact origin. Backups are excluded.              |

A later publication from another workspace still counts towards the original workspace. Cleanup uses the destination of
a draft copy or the artefact selected for publication. The report excludes temporary files, trash, caches, exports,
reviews and other metadata. It measures logical content, without exposing document values or granting access.

The scan reads published metadata and operation records under the operations lock. It then checks application data in
pages of 128 artefacts, each matching draft under its own lock and one sealed library bundle at a time. Totals can
reflect changes between phases.

The scan checks every installed draft record to determine its owner. Two passes compare each matching tree’s membership,
file identities and sizes without reading file contents. The scan checks recorded publication and copy owners against
the original creation, copy, checkout or reference attachment records and any installed draft metadata. A missing draft
alone is allowed. Contradictory evidence, unreadable records or a detected edit during the tree scan fail the report.
Cancellation discards the result.

## Storage and recovery

### Filesystems

The store accepts local APFS or HFS on macOS and ext4, XFS, btrfs or tmpfs on Linux. macOS uses Koffi to read the
filesystem type and local mount flag. Linux compares Node’s filesystem query with mount information to distinguish ext4
from ext2 and ext3. A failed native call or validation prevents access. The store uses `fs-native-extensions` for kernel
locks. Both dependencies provide prebuilt binaries. Installation disables Koffi’s build hook.

Private notes also depend on the filesystem that contains the Pi session file. On macOS, use local APFS. Linux requires
glibc with `statx`, readable mount information in procfs and a filesystem that reports file creation times and mount
IDs.

### Drafts

`Drafts` in `src/storage/drafts.ts` creates, reopens, clones and collects HTML drafts. Pass the existing store scope and
an owner with the artefact, binding, binding generation, session and workspace IDs. `create` accepts a format and
`cloneVersion` accepts a published reference. Both accept a reserved ID. `reopen` and `collect` take `{ id, owner }` and
check every owner field. A detached `DraftSnapshot` gives the absolute editable directory and `index.html`.

Each `drafts/<id>/` contains private `metadata.json` beside the editable `files/` tree. An empty draft has no source
version. Clones use verified publication bytes and retain the source version and bundle. Ordinary creation preserves
unknown and partial installations. Only a matching durable operation reservation permits reuse of a complete generation.
A draft ID alone cannot authorise a retry.

Acquire the reference lock before a draft lock if both are needed. Clone operations retain the source and allocate or
check the destination under the appropriate locks. They release the reference lock before bulk file writes. Creation,
reopening, inspection and collection use only `locks/draft-<id>.lock`. Do not re-enter `StoreRoot.run` or acquire the
reference lock while using the draft lock.

`collect` compares directory inventories, device, inode, type, size, timestamps and hashes from two reads. It returns
detached `OwnedFiles`. External editors do not participate in the lock, so the checks detect changes without
guaranteeing a snapshot across arbitrary concurrent writers. Private parent directories can contain ordinary editor
files with mode `0644` and directories with mode `0755`. Collection rejects symbolic links, hard links, non-regular
files, invalid UTF-8, unsafe or duplicate paths and detected replacements. It preserves native Unicode spelling.
`FileTreeDestination` creates each file exclusively on the actual destination filesystem.

The default limits are 200 files and 16 MiB per publication. Draft collection also allows 4,096 entries including empty
directories and 32 levels of nesting. `DraftsOptions.directoryLimits` configures the latter limits. The collector reads
serially with at most one source descriptor at a time. It accepts code assets including `.php`, `.asp`, `.aspx`, `.jsp`
and `.shtml` but rejects alternative browser document formats `.xhtml`, `.xht`, `.mhtml`, `.mht` and `.hta`. Draft
creation syncs new files and directories. This does not guarantee whole-store durability after power loss.

### Publication

`Publications` in `src/storage/publications.ts` reserves a version number in SQLite before capture. The reservation
records the original request, `base_version` and allocated result. For drafts, the service checks the binding’s
associated draft and records the owner and selector before collection. The publisher installs sealed content, then
checks the expected latest version and binding generation at commit. SQLite commits the version and successor binding in
one transaction. Readers see only committed versions. An interrupted reservation can leave gaps in version numbers.

Use the existing `StoreRoot` to inspect publication outcomes or request recovery.

```ts
const scope = { sessionId, consumerId };
const operation = await root.run((admission) => publications.operation(scope, operationId, admission));
const page = await root.run((admission) => publications.operations(scope, { limit: 50 }, admission));
const reconciled = await root.run((admission) => publications.reconcile(scope, operationId, admission));
```

Inspection uses storage identity, original session and consumer. It can recover committed results for inactive branches
without the original files, capture or latest publication. `PublicationOperation` exposes the committed result before
any registry attempt. A `PublicationReceipt` also needs a validated registry outcome. The caller keeps that outcome if
SQLite fails to save it. Later inspection uses the stored outcome.

`PublicationGate.record` checks the original ancestry, session and complete successor binding, including feedback
routing, immediately before synchronous recording. The Pi adapter uses `PiPublicationRegistryAppend`. A recorded
association means Pi accepted the entry. It does not guarantee a session-file flush. Recover missing associations
through reconciliation without publishing again.

- **Failed.** A conflicting latest version produces `conflict`. Missing, corrupt or mismatched content after capture
  produces `source_changed`. A retry of an interrupted draft without a completed capture also fails with
  `source_changed`. Recollection might publish different edits. The first failure preserves the typed error and cause.
  Replaying a stored failure throws `PublicationFailedError`. A failed attempt to store the outcome retains both errors.
- **Pending.** Transient I/O, cancellation, ineligible branches or exhausted capacity can leave an operation pending.
  Recovery verifies the recorded capture and bundle, retains dependencies and completes installation under the original
  preconditions. It can resume a recognised partial installation. It preserves unknown partial directories. A missing
  library or an unstarted capture of a complete file set can leave the operation pending.
- **Committed.** A committed receipt takes precedence over cancellation or a lost acknowledgement. Replaying the request
  returns the original result. Removing staging files preserves both the result and retained references.

`locks/operations.lock` serialises admission and record replacement. The first collector obtains the draft publication’s
operation lock while using the namespace lock. Existing operations release the namespace lock before waiting for their
own lock. Collection and staging run outside the namespace lock. Admission rejects occupied paths and preserves
unrelated entries. Operation count has no lifetime limit. Publication pages contain up to 100 results. Cursors include
the store, session, consumer, status filter and listing generation.

### Reference attachments

`ReferenceAttachments` in `src/storage/reference-attachments.ts` creates an independent draft and a binding to an exact
published version. Pass the store scope and
`{ operationId, origin, workspaceId, request: { mode: "reference", ref, feedback } }`. The original artefact retains its
identity and origin. The receiving session and workspace own the new draft. Feedback goes to the receiving session and,
where applicable, its designated consumer.

A single `attach` record reserves the request, origin, workspace, binding, generation and draft IDs. A repeated request
restores that record without replacing subsequent edits. Different requests or workspaces conflict, as do IDs already
used for other operations. For an approved copy of unpublished changes, the record also includes the original draft
digest.

The operation and draft retain the exact published source and library bundle in SQLite. `Drafts.cloneVersionReserved`
accepts only a complete clone with matching owner and source. Other attempts use exclusive staging. An unknown partial
directory blocks reuse. The source reader verifies bytes and pins the version during the read.

`ReferenceAttachmentGate.validate` rechecks the original session, ancestry and runtime immediately before commit.
Committing the reservation establishes the binding. Cancellation, lock errors or a failed notification after commit
cannot undo it. The caller records the association in Pi separately. `CopyAttachments` and `BindingCheckouts` implement
copying and checkout.

### Library bundles

`LibraryBundles` in `src/storage/library-bundles.ts` accepts complete file inputs or `OwnedFiles`. Use the store’s
existing scope.

```ts
const bundles = new LibraryBundles(root);
const bundle = await root.run((admission) => bundles.ensure(files, admission));
const info = libraryBundleInfo(bundle);
const reopened = await root.run((admission) => bundles.open(info.id, admission));
```

Bundle installation and verification use a separate native lock per bundle. Complete both before acquiring any global,
binding or artefact commit lock. The store copies inputs synchronously and returns detached metadata. Defaults allow 200
files, 16 MiB of payload, a 1 MiB descriptor and eight concurrent preparations per instance.

The bundle ID is the inventory digest. Only the process that creates `libraries/<digest>/` writes the `files/` tree and
adjacent `sealed.json`. An existing directory requires full verification. A crash before a valid seal can block that
digest. A valid seal allows reuse after a lost response. The store never overwrites or automatically repairs a partial
bundle and does not guarantee durability after power loss.

Verification describes the bytes at return. A verified result alone cannot prevent later deletion or modification. The
store does not delete bundles. Any future deletion must account for retained versions, pending publications and active
readers.

### Version retention

`RetainedReferences.run(admission, callback)` acquires `locks/references.lock`. Acquire operation, reference, binding
and artefact locks in that order, omitting unused locks. Within a callback, use the reference methods sequentially.
Registered work completes before release. Do not re-enter the store or reacquire a lock from the callback.

SQLite stores each durable reference with its owner, exact version and library bundle. History, drafts, operations,
review compositions, feedback and successful viewer promotions can retain versions. A draft reference protects the
publication from which the draft was created. It does not protect the editable files. Reusing a reference ID with
different evidence fails. If history becomes unavailable, the reference still applies and inspection reports unknown
coverage.

- `retainPublished({ id, owner, ref })` checks the committed version, installed metadata and library seal. It derives
  the bundle from the selected version. Callers still verify payload bytes outside the lock.
- `retainPendingPublication({ id, operation, ref, inventoryDigest, libraryBundleId })` checks the SQLite reservation.
  The reference protects dependencies before installation and persists after failure or restart.
- `tombstoneUnretained(ref)` permanently rejects future retention of an unused version. Publications, durable records,
  temporary pins, pending publication protection or missing metadata prevent this operation. It does not delete files.

References and tombstones have independent revision numbers. SQLite indexes references by ID and both tables by artefact
and version. A single transaction checks the version and writes the record. Neither table has a lifetime limit.
`inspect` returns up to 128 entries from each table. Pass `next` under the same lock to continue.

### Active readers

`ActiveUses` in `src/storage/active-uses.ts` protects a published version and its library bundle for the lifetime of a
read, render or export. Register all I/O under the supplied scope.

```ts
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const active = new ActiveUses(root);
const result = await root.run((admission) =>
  active.use(admission, ref, (pin, scope) =>
    scope.track(() => readFile(join(root.versionPath(pin.ref), "files", "index.html"))),
  ),
);
```

Each SQLite pin identifies its store, version, owner and original runtime lease. Acquisition compares the lease path
with the device and inode captured from the descriptor that acquired the kernel lock. A custom lock provider needs
`ownedFileIdentity` to support pinning. Decimal strings preserve native integer precision.

`use` and `fenced` verify scope ownership before registration. A copied scope, another runtime or another store cannot
authorise the operation. Tracked child scopes inherit the original lifetime. Acquisition checks the publication receipt
and bundle metadata under the reference lock. The callback runs after releasing that lock. The pin remains until the
callback and child work finish, even after cancellation. Release completes before the runtime lease can close. An
uncommitted release leaves the pin in place.

For lower-level use, `prepare(ref)` returns a private capability for this runtime and store.
`fenced(admission, callback)` exposes `acquire`, `release`, `inspect`, `reap` and `assertUnpinned`. Keep the scope
active until release. Repeating an acquisition or release leaves the revision unchanged. An inspection record cannot
replace the original capability. Deletion checks apply only during the current acquisition of the reference lock.

When Pi opens a store, it checks for abandoned pins if `probeExisting` is available and the reference lock is free.
`probeExistingRuntimeLease` opens the original lease independently, verifies the device and inode and tries to acquire
its kernel lock. Path checks before and after the probe detect replacements. Missing, copied, conflicting or corrupt
records cannot authorise removal. Probe and close failures preserve the original causes. Paused processes keep their
locks. No PID, age, heartbeat or timeout establishes owner death.

`inspect(after, limit)` and `reap(after, limit)` read up to 128 pins in acquisition order. Omit both arguments to start.
Pass `next` as `after` under the same lock to continue. Reaping checks for conflicting lease identities across all pages
and removes each page of abandoned pins in one transaction. It never changes durable history or deletes lock files. Each
new runtime uses a fresh nonce.

### Cleanup

Cleanup needs creation times for the store root and every selected entry. Linux requires glibc’s `libc.so.6` with
`statx` and a filesystem that supplies `STATX_BTIME`. macOS needs the creation-time attribute. Even if a store opens
successfully, cleanup can fail with `CaptureCleanupBirthTimeUnavailableError`. If the worker already committed the
intent, it returns the receipt with the error.

The pending and completed receipts must each fit `operationLimits.recordBytes`, 1 MiB by default. Use the same setting
for publishers and inspectors. A custom publication limit can admit content whose cleanup receipt would exceed the
record limit.

After confirmation, the worker checks the original operation and commits a pending receipt in SQLite. A unique index
prevents duplicate cleanup. The receipt identifies the store, target and approved entries. Cleanup rechecks entry
identities during moves and deletion. A second transaction marks completion.

A failure before the first commit requires fresh confirmation. After commit, retrying the same target resumes the
approved deletion. Pi checks for an existing receipt even after cancellation during the locked read. It returns any
matching receipt with the cancellation error. Recovery rechecks branch access.

## Select a binding for advanced commands

The terminal offers a picker for application data and the separate review form. For an explicit selection, use the
`bindings` action of `artefact` to get the current binding. Copy `id` into `bindingId`, `generation` into
`expectedBindingGeneration` and `selectedVersion` into `ref`. Replace all the example values and paste the object on the
same line as the command.

```text
/artefacts data {"bindingId":"binding_…","expectedBindingGeneration":"generation_…","ref":{"artefactId":"artefact_…","version":1}}
```

If you change branches or publish a revision, check the binding again. The generation identifies the particular
selection that you approved.

## Application data and review

### Local documents

The `artefact` tool’s `publish` action accepts `app_data: true`. Omission preserves the preceding publication’s setting
and defaults to off for a new artefact. Disabling access preserves the documents. The [guide][guide] explains separate
approval for a page and the agent.

A page can load `../libraries/pi-data.js` and call `piData.get`, `list`, `create`, `update` or `delete`. Each call takes
an object and returns a promise. Supply `key` for a single document, `value` for a creation or update, and an
`operationId` from `piData.newOperationId()` for each mutation. Reuse the ID for an exact retry. Before creating a
document, call `get` or `list`. If the database exists, include the returned `incarnation` in `create`. Omit it for the
first document in a new database. Updates and deletions require both the database `incarnation` and the document
`revision`. Values allow 16 KiB of encoded JSON, 12 levels of nesting, 1,024 nodes and 8 KiB of string data.

The agent’s `artefact_data` tool supports `get` and `list` with the approved `selection`. Both the agent and the page
use `limit` from 1 to 16 for listing. The optional case-sensitive `keyPrefix` follows the same rules as a key, with 1 to
64 ASCII letters, digits, underscores or hyphens and a letter or digit first. Results use key order. A page may return
fewer items to fit 32 KiB of compact JSON. Tool formatting adds bytes. Pass `nextCursor` as `cursor` with the original
prefix. The cursor limit is 256 bytes. Restart without a cursor after a prefix or database change.

SQLite stores current documents separately from operation receipts. Each write checks the revision and records the
result and receipt together. Removal deletes live documents and records a receipt. Recreating the database starts a new
sequence of revisions. Retained receipts prevent an old operation from changing new data.

Backups use mode `0600` inside `app-data/backups/` with mode `0700`. Files include the store, selection, incarnation,
revision and current documents. They exclude conversation contents and live operation receipts. The extension streams
pages without a total size limit and discards a partial copy if the revision changes. The final `contentSha256` covers
the preceding bytes through the last newline, including that newline. A native atomic rename installs each backup
without replacing an existing file. Only an installed backup reserves its ID for that selection.

### Private review

A private draft belongs to a saved conversation point, binding and version. The extension does not append a Pi entry to
save it. A duplicate ID on another branch can change which point Pi reopens, so each fresh observation reads the
complete session file. For an unchanged branch and file digest, the extension reuses the parsed entries. A branch change
or new message requires a new parse. There is no session size or entry count limit.

The separate `/artefacts-review` form never loads authored content. The desktop opens a local URL without a capability.
Only the tab with the code that Pi confirms can pair. The browser submits credentials in form bodies. Draft text stays
out of the Pi transcript, terminal output, diagnostics and exports.

The viewer keeps an unconfirmed submission in memory and, when available, session storage. The record contains the
original text and target without pairing credentials. It remains until confirmation or a new submission. Pi can recover
a committed result from the review journal after in-memory retry state expires. Adding a comment and removing its
corresponding draft occur in one transaction. Only explicit sending shares comments with Pi.

## Libraries and rendering

### Offline library catalogue

`LibraryBundles.ensure` installs the catalogue. `LibraryBundles.open` retrieves the exact bundle for a historical
publication. Use storage modules and the catalogue from the same build because the source and compiled modules use
distinct private `OwnedFiles` brands.

The pinned resources include Mermaid 11.17.2, Chart.js 4.6.1, D3 7.9.2, highlight.js and CDN assets 11.11.2, and KaTeX
0.16.47. The bundles include the common-language highlight.js build, light and dark GitHub styles, KaTeX CSS and all 60
referenced fonts. No runtime download or CDN fallback occurs.

`NOTICES.txt` includes licence notices for the built code, its production dependencies, code embedded upstream and the
fonts, including SIL OFL 1.1. `resources/offline-libraries/embedded-NOTICES.txt` records embedded versions and their
sources independently of the installed package versions. The repository also keeps the OFL source under
`resources/offline-libraries/`. The current bundle contains 69 files, about 5.76 MB.

`loadOfflineLibraries({ directory?, limits? })` can use an explicit build directory and stricter budgets. Missing or
malformed assets produce `OfflineLibraryAssetError` with the path and cause. Limit failures preserve `InputLimitError`.
The loader validates local font references and bytes. It cannot authenticate a modified package. The store verifies its
own inventory and digest.

### HTML rendering

`renderDocument` in `src/render/document.ts` validates `RenderInput` and returns a promise of `RenderResult`. Supply a
string or well-formed UTF-8 `Uint8Array` as `source` and a partial `RendererResourceUrls` map as `resources`. The
renderer rejects accessors without invoking them and preserves descriptor inspection errors. It does not read storage or
run a browser.

```ts
const rendered = await renderDocument(
  {
    format: "html",
    source,
    title,
    resources,
    limits: { sourceBytes: 16 * 1024 * 1024, outputBytes: 32 * 1024 * 1024 },
  },
  signal,
);
```

The renderer accepts HTML only. It preserves authored titles, styles, scripts and handlers. Parsing follows HTML tree
construction, including inline SVG, foreign objects and templates. It rewrites only marked start tags using parse5
locations and attributes. The renderer preserves intervening text, leading newlines and doctypes. It uses start-tag
tokens for self-closing SVG syntax so a slash inside an unquoted attribute remains data.

For bundled resources use `data-artefact-library="key"` on a script or stylesheet link. Valid keys are `mermaid`,
`chartjs`, `d3`, `highlight`, `highlightLightCss`, `highlightDarkCss`, `katex` and `katexCss`. The renderer replaces the
location with the corresponding local URL, uses `href` for SVG scripts and removes stale integrity and cross-origin
attributes. Invalid placements and missing or unknown resources produce typed `RenderError` failures. Authored code must
initialise each library and request any necessary CSS, including KaTeX CSS for Mermaid’s legacy maths mode.

`RenderResult` contains transformed HTML, required resources, diagnostics and the omitted message count. Default
`RenderLimits` in `src/render/bounds.ts` are 1 MiB of source, 4 KiB of title, 20,000 AST nodes, 128 levels, 8 MiB of
output and 50 diagnostics of 1 KiB each. Longer messages show truncation. `limits` accepts positive safe integers for
`sourceBytes`, `titleBytes`, `astNodes`, `astDepth`, `outputBytes`, `diagnostics` and `diagnosticBytes`. The example
admits a 16 MiB entry file while preserving the tree limits. Cancellation cannot interrupt synchronous parsing.

For **Run**, the viewer maps markers to version-specific URLs. Authored image references and links can still contain
remote URLs. Browser policy enforces network restrictions. The viewer adjusts fragment links in published HTML and SVG.
In scripts, use `link.href = new URL("#details", location.href).href`. Assigning `"#details"` alone resolves against the
outer page and can discard the run.

### Interactive HTML export

The interactive file embeds local scripts, stylesheets and images referenced directly in the HTML, including pinned
libraries and KaTeX fonts. It also bundles preloads for scripts, modules, stylesheets, images and fonts. The download
rejects other preload types, conflicting link types and scripts or stylesheets loaded from data URLs. In a browser with
import map support, module scripts can use relative static imports and re-exports of published JavaScript files. The
download rejects authored import maps, SVG module scripts, bare module specifiers, imports outside the publication,
query strings and imports of other file types. Bundling changes the contents of external modules and the KaTeX
stylesheet. The download stops if either resource has an integrity check. Relative URLs in authored CSS, dynamic imports
and requests from scripts can fail. The download rejects image sets (`srcset`), references to the Pi data API and
missing or incompatible assets. Repeated references can copy the same asset into the file many times. Pi limits the
source and embedded URLs to 64 MiB before encoding the document.

### Automated checks

`{ "action": "check", "ref": { "artefactId": "...", "version": 1 } }` accepts an optional non-negative integer `scroll`
offset in CSS pixels. It runs the document in fresh headless Chromium contexts at 1280×800 and 390×844 in both light and
dark modes.

The report includes screenshot paths, byte counts, SHA-256 digests and the greater document height at each width.
Diagnostics report overflow, failed loads, console warnings and errors, up to 50 messages of 1,024 UTF-8 bytes each. The
report counts omissions and gives source positions without copying arbitrary console text. An incomplete check returns
any available measurements and screenshots. Pi receives a reason if launch fails or the check exceeds two minutes.

## Viewer lifecycle and isolation

### Open and close

The `artefact` tool’s `open` action takes `viewer: "static"` and a `binding`, `version` or `gallery` target. A binding
selects its published version, which can differ from both the latest publication and the working draft. The runtime
captures the current session, branch and generation and checks them again after startup. Opening adds no operation or
registry record. The result reports whether Pi requested a browser launch and whether the viewer offers comment
controls. The tool keeps local URLs and viewer identifiers out of the conversation. A launch request cannot confirm that
the page loaded. If the user needs to try again, the result includes a command to open a viewer from Pi.

The runtime pins the opening publication and bundle before reading them. Client disposal, branch replacement or runtime
shutdown revokes the viewer. Cancellation during startup closes a late listener without returning its URL. Once the
caller accepts the viewer, cancellation of that call cannot revoke it. Closing waits for startup, listener and
outstanding reads to finish and destroys incomplete and keep-alive sockets. Only then can the runtime release the pin
and store lease.

### Gallery

```json
{ "action": "open", "viewer": "static", "target": { "kind": "gallery", "scope": "workspace" } }
```

Gallery requests require a scope. Only `launch: true` requests a desktop handoff. The tool reports the outcome and
supplies a terminal command if the launch did not succeed. It never returns the URL. The terminal command starts its own
gallery. A pending handoff must still belong to the same runtime, session, leaf and run at acceptance. The extension
closes a gallery listener if handoff fails or Pi revokes the request. Internal callers receive the private URL directly.

Each navigation reads the current catalogue. The summary and version history use the same inventory. Empty titles
display as **Untitled artefact**. Version details show the publication time and total file size. The gallery never
displays authored HTML or executes authored scripts. Text search temporarily pins the latest version and bundle to
verify the files. No pin persists between requests. Ordinary conversation entries and compaction preserve the URL.
Revocation discards pending reads.

### Desktop handoff

The package uses `/usr/bin/open -u` on macOS or `gio open` on Linux. Linux searches the Pi host’s absolute `PATH`
entries, excluding empty entries, relative directories, workspace paths and symbolic links into the workspace. It
invokes the first eligible `gio` by absolute path and passes the verified directories up to that match. macOS uses a
fixed system `PATH`. Both helpers start in `/` with only `PATH` and selected desktop session variables. There is no
shell or `xdg-open` fallback.

The package passes the private URL to its launcher through a pipe. The launcher passes it as an argument to the helper.
Local process inspection or system auditing may expose the argument. The package refuses to launch when Node’s
`child_process` debug logging is active. A successful exit reports `opened` but cannot confirm that the browser loaded
the page. Startup cancellation or a five-second deadline ends the wait without signalling the helper or browser. A
failed preview launch can still return an available local URL.

The internal adapter has no default opener. Supply `composition.staticPreview.prepareLaunch(signal)` to resolve the
helper, then return a function that submits the URL synchronously. For `/artefacts open`, Pi checks the binding under
the publication lock and releases the lock before waiting for completion.

```ts
async function prepareLaunch(signal) {
  const helper = await findHelper(signal);
  return (url, requireCurrent) => {
    requireCurrent();
    return { completion: helper.send(url, signal) };
  };
}
```

If setup can change the session, call `requireCurrent()` immediately before sending and propagate failures. The
`completion` promise resolves on successful handoff and rejects on failure.

### Published source

`startNodeInertPreview` accepts an exact `VersionRef` and a published reader. The caller owns the pin and listener
lifetime. For **Run** the caller must also provide `readLibraries` and `startInteractivePreview`. To enable comparison,
pass a predecessor and its entry reader. The preview cannot substitute the latest version, a draft or an arbitrary file
path.

The `PublishedReads` adapter verifies the opening version and bundle at startup. The consumer checks the receipt,
version, file membership, byte lengths and digests. A missing or duplicate file, truncation, mismatched version or
shared buffer prevents startup. The viewer detaches the bytes before transforming the same snapshot. Selecting another
file in the opening version requires no storage read.

A native open by exact reference can show the preceding publication’s `index.html`. The runtime chooses the greatest
committed version number below the opening version. It skips reservations. The on-demand read checks the active branch,
pins the earlier publication, verifies the snapshot and returns escaped source. A failed read never substitutes a
different version. A binding view does not offer this comparison.

### Source navigation

Inline comparison preserves the URL, history, selected file and preview. Back, Forward or a new file selection
supersedes a pending read. If an inline comparison fails, the viewer retains the displayed source and offers ordinary
links to unresolved files. A successful retry clears only the matching link. After failed history navigation, comparison
remains unavailable while the URL disagrees with the displayed selection. The review viewer preserves comment state on a
failed file load.

The source view highlights basic tokens in HTML, SVG, CSS, JavaScript and JSON by media type. Embedded languages receive
no separate highlighting. Template strings count as single tokens. Markdown and plain text stay uncoloured. Per-file and
per-publication budgets limit scanning, token spans and extra markup. Over-budget files still show complete escaped
text. The DOM preserves the BOM, CRLF, lone CR and literal entities. A native clipboard can convert line endings.

A single source region remembers the latest reading position per file, including the optional earlier entry, until the
viewer document closes. The controller enhances ordinary links and preserves keyboard focus. Reselecting or retrying the
file at the current URL adds no history. Modified clicks and browsers without JavaScript use ordinary navigation.

Source is unwrapped by default. The viewer records the character at a vertical pixel offset and the horizontal scroll.
If it cannot restore the same offset, it restores the saved proportion of vertical scroll. Both axes stay within their
available range. Switching between source and preview preserves the original preview frame. **Follow** can restore a
matching passage across versions, even in a collapsed section.

### Loopback routes and frame isolation

The viewer binds an ephemeral IPv4 loopback listener. A fresh random 256-bit capability covers the opening version and
at most one earlier entry source for the listener's lifetime. A binding URL also gives access to the limited rendition
of each version selected on the opening branch while the viewer is open. Every request must use the exact numeric Host.
The listener serves the viewer, escaped source and inert rendition on exact GET targets. File selection admits only
precomputed `?file=N` targets for the opening version. The optional earlier-source route serves only the admitted
predecessor's entry. Filenames never become request paths. The listener rejects other queries, encoded aliases and
absolute request targets. A page contains only its selected file. The listener retains escaped fragments once per file
and assembles pages on demand. Selecting files requires no storage reads or browser-side corpus cache.

An eligible binding viewer also accepts bounded, same-origin form POSTs on its capability-scoped comments route. The
trusted controls use that route for pairing, local submissions, reads and review closure. The route returns JSON. The
viewer URL grants access to the published files and, when available, the interactive preview URL. Opening the viewer
does not start authored scripts. Pi confirms the browser's pairing code before the tab can read or submit comments. Keep
both URLs private. The viewer listener uses no cookie, CORS API or execution activation parameter.

All application responses use `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
`X-Content-Type-Options: nosniff`. Source, viewer and rendition GETs return UTF-8 HTML. Their error bodies use fixed
UTF-8 plain text without authored data. The viewer CSP is `default-src 'none'` with exact SHA-256 hashes for the fixed
build-owned controller and stylesheet, `connect-src 'self'`, `base-uri 'none'`, `form-action 'none'` and
`frame-ancestors 'none'`. Its `frame-src` admits the exact rendition route and, when available, the interactive preview
entry. The source controller validates the fixed wrapper and token grammar before attaching any escaped fragment. The
source region never renders authored markup. Fragment and error policies retain
`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox`, so direct fragment
navigation is opaque and script-free.

The dedicated rendition route serves bounded static transform output. The titled iframe uses a no-referrer policy, and
its response independently applies `default-src 'none'`, permits inline styles and data images, and uses
`base-uri 'none'` and `form-action 'none'`. Frame ancestors are restricted to the exact viewer origin. The viewer itself
cannot be framed. Static HTML exports contain no scripts. A read-only preview of a fixed version normally uses empty
iframe and CSP sandboxes. When PNG or PDF export is available and the page contains collapsible sections, both sandboxes
allow the fixed bridge to report which sections are open. **Follow** uses a separate fixed script to read and restore
the scroll position and to report Escape from the opaque frame. CSP permits only the exact script hash. Authored scripts
stay disabled in every preview.

The reviewable rendition admits only one fixed build-owned bridge by exact CSP SHA-256 hash. Its iframe and CSP
sandboxes allow scripts but not same-origin access, so the frame remains opaque. The bridge is inactive on direct
navigation. In the frame it exchanges selection and geometry messages with the trusted shell. It has no host API,
pairing credentials or comment submission authority. Authored scripts, network, forms, popups and navigation remain
unavailable in the reviewable rendition.

When the viewer prepares **Run**, a second loopback listener serves the rendered document, published non-HTML assets and
requested libraries under a separate random URL. The interactive frame has no review controls. For **Run with data**,
the viewer sends document requests on behalf of the approved frame and keeps the grant token in the viewer. Closing the
interactive preview removes the frame. Use `/artefacts close` to revoke the URLs. Pi cannot close pages that are already
loaded in your browser.
