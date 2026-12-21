# pi-artefacts

A Pi extension for local HTML artefacts.

The Pi package resource `src/extension.ts` registers the `artefact` authoring tool and `/artefacts` command through Pi
1.10.0. Browse local publications in the read-only gallery or use `/artefacts open` to [view a published
version][viewer] in your usual browser. Authored scripts stay off until you choose **Run** and the browser passes the
compatibility checks.

[viewer]: #exact-version-preview

## Install from a checkout

Use Pi 1.10.0 and pnpm 12.11.2 with Node 24.15 or later in the 24.x series, or Node 26 or newer. From the root of the
checkout, run

```sh
pnpm install --frozen-lockfile
pnpm build
pi install "$PWD"
```

Pi records the directory in your personal package settings. Keep the checkout in place. Start Pi or run `/reload` in an
existing session, then type `/artefacts config` to check the storage location. To update, repeat the first two commands
after pulling changes and reload Pi. To unregister the extension, run `pi remove "$PWD"` from the same directory.

The viewer opens in your usual browser. For screenshots, PNG and PDF, also run
`pnpm exec playwright-core install chromium` in the checkout. These operations use a separate headless browser.

## Pi package authoring

The build generates the SQLite worker, browser scripts, stylesheets and offline assets. The packed package already
includes those files. The extension uses the host's public SDK and the package's production dependencies.
`/artefacts config` displays storage settings in TUI, JSON or RPC mode; plain print mode is not supported by that
command.

The explicit package skill [`artefacts-authoring`](resources/skills/artefacts-authoring/SKILL.md) covers HTML draft
creation, local file editing, publication, inspection and recovery with the `artefact` tool. Load it with
`/skill:artefacts-authoring` in Pi. It adds guidance, not preview, export or other runtime capabilities.

Standalone workspace provenance is the lexically normalised absolute working directory supplied by Pi for the current
session. It uses the existing bounded scope rules, with no Git lookup, filesystem canonicalisation, ambient working
directory fallback or workspace setting. Embedded hosts can still supply `registerNativePiAuthoring` with an explicit
`workspaceId`, which is retained unchanged. Session shutdown drains authoring work and releases the store lease.

## Native catalogue command

Both the installed package and embedded hosts that call `registerNativePiAuthoring` provide `/artefacts list`.
`/artefacts` and `/artefacts config` display configuration. Use `/artefacts config storageRoot <absolute path>` to save
agent settings for the next reload. Saving does not switch or migrate the active store.

Use `/artefacts list` to browse checked catalogue metadata. In TUI mode, Pi's native dialogues let users search, change
scope, page through results, refresh to the first page and inspect details. Escape cancels the current dialogue.
Cancelling the catalogue selector closes the catalogue. Selecting an artefact displays its metadata above a Back/Close
prompt. Use Page Up and Page Down to scroll the fullscreen transcript. Back returns to the same page without rereading
it. Close or Escape exits. Details show the title, description, artefact ID, format, origin session and workspace,
version count and published catalogue head reference. If the artefact has no published version, the details say so. For
published artefacts, **Version history** pages through immutable metadata. Each version's details show its exact
artefact ID and version number, publication title and description, UTC timestamp, declared file count and logical
payload bytes. This inventory does not verify payload contents. If a continuation becomes stale, Pi warns and restarts
history from its first page. Back returns from version details to the same history page, or from history to the artefact
details. Browsing does not change a binding's selected version, attach an artefact or create a draft.

The default **session** scope means artefacts originating in this session. **Workspace** means artefacts originating in
the workspace identity supplied by the native host; **global** means all origins in the active store. These are
provenance filters, not current branch bindings or access-control scopes. A reference attachment keeps its source
provenance and therefore need not appear in the receiving session's list; a copy has the copying session's provenance.
The catalogue head is not necessarily a binding's selected historical version.

An optional JSON object selects the initial scope and search without ambiguous quoting of multiword queries:

```text
/artefacts list {"scope":"workspace","query":"release notes"}
```

Only `scope`, `query` and `cursor` are accepted. Search matches a substring of the title, artefact description or
checked static body text from the current published catalogue head's exact `index.html`. Case is lowered and whitespace
runs are collapsed, with leading/trailing whitespace removed. Text nodes are separated by spaces and HTML entities are
decoded. Scripts, styles, templates, head content, comments, `noscript` and subtrees with a `hidden` attribute are
excluded, including in SVG. Attributes, form values, private feedback and version descriptions are not searched.
`aria-hidden` and CSS (including inline `display:none`) do not establish visibility for this static policy. Search does
not execute scripts or compute CSS visibility, and cannot find script-generated text. Historical versions, binding
selections, drafts and supporting files are not searched. Queries are limited to 1024 UTF-8 bytes. Each read returns at
most 20 artefacts; there are no new public settings for catalogue defaults or page size.

Empty or whitespace-only queries search metadata only. A text search reads the catalogue in batches of 100 and checks
each published head in the selected scope, even if the metadata matches. The extension checks the files and shared
libraries for each head before using cached text. A missing or corrupt file fails the search. Publishing or creating an
artefact during the search invalidates the result. Cache eviction leaves the cursor valid.

Search keeps one batch of metadata and the requested results in memory. The number of artefacts, published heads and
bytes across the catalogue do not limit a search. Each HTML input can contain up to 256 KiB, with up to 10,000 parser
allocations, 128 levels of nesting and 256 KiB of extracted text. A page of results can contain up to 4 MiB. If a single
input exceeds a limit, narrow the scope or clear the query. Cancellation takes effect between reads and before and after
parsing. The text cache retains up to 64 entries and 2 MiB of UTF-8 keys and text.

JSON and RPC modes do not prompt: each invocation sends one `pi-artefacts:catalogue` custom message with
`triggerTurn: false`. Its `details` (also serialised in `content`) contain `schemaVersion: 1`, `ok`, `action: "list"`,
`selection: { scope, query }` and `value: { items, nextCursor? }` on success. For another page, pass the returned
`value.nextCursor` as the JSON object's `cursor`, with the same scope and exact query. The complete selection object is
limited to 8192 UTF-8 bytes and the decoded cursor to 1024 UTF-8 bytes. A changed inventory or invalid cursor returns
`ok: false` with `error.code: "stale_cursor"`; refresh by omitting the cursor. In TUI mode Pi shows a warning and
restarts from the first page.

Empty origin scopes and no search matches are labelled separately in TUI; machine results retain the selection with an
empty `items` array. Unavailable or invalid catalogue evidence is an error, never an empty success. Only one catalogue
invocation may be open at once. When the runtime revokes the catalogue client, the command dismisses native dialogues
and discards late results. Run the command again to use the current session context. The command disposes its client
when it exits. JSON and RPC results appear as Pi custom messages. The command does not append authoring registry entries
or start a model turn.

Plain print mode remains deliberately unsupported for `/artefacts`; use the implemented `artefact` tool's `list` action
for machine-readable print workflows. No direct stdout presentation is used.

The command returns catalogue metadata, including for text matches. It does not expose indexed text, browse checks or
reviews, report full storage usage or delete content.

## Artefact content usage

Use `/artefacts usage` to report editable draft payload, published declared payload, checked shared library bytes,
canonical operation journal bytes and canonical application data bytes separately. The optional JSON object accepts
`scope` and defaults to `session`:

```text
/artefacts usage {"scope":"workspace"}
```

`draftCount` counts installed editable drafts by the session or workspace of each draft record's birth owner, including
unselected or detached drafts. `checkedDraftPayloadBytes` sums the logical sizes of current files in those drafts, not
historical captures. Attachments and selection do not change existing attribution. An editable draft installed for an
attachment counts for its own birth owner, not for its source.

`versionCount` counts every committed version in the selected creation scope, including historical versions.
`declaredPayloadBytes` sums the file sizes from the checked version records. Published copies count separately even when
their hashes match. Reference attachments do not change the source artefact's provenance. Unpublished artefacts
contribute no published versions or published payload bytes.

`checkedLibraryBundleBytes` sums the file bytes in distinct sealed library bundles referenced by those versions. Each
bundle counts once per report, regardless of the number of versions or artefacts that reference it. Unreferenced bundles
are not measured. Shared bundles can contribute to multiple scope totals; do not add those totals together.

`checkedOperationJournalBytes` sums the encoded sizes of checked operation records, including reservations. It does not
count captures, temporary siblings or other metadata. Session scope uses each record's original operation session.
Workspace scope uses the linked artefact's checked birth workspace, from the committed publication or creation record.
For example, a later publication made from workspace B on an artefact born in workspace A counts for A, not B. A capture
cleanup counts towards the birth workspace of the destination artefact for a draft copy or the artefact selected for
publication. Each cleanup receipt identifies the store root and the original operation. A unique index prevents a second
cleanup for the same target. Global scope reports `unassignedOperationJournalBytes` for records without checked artefact
provenance, such as a creation reservation before the artefact exists. The unassigned field is zero outside global
scope. Unreadable, corrupt or contradictory evidence fails the report; it is not treated as unassigned.

`checkedAppDataStateBytes` sums the exact logical bytes of checked canonical application data JSON, including operation
receipts even after the last document is deleted. It counts each artefact's state once using the session and workspace
from its publication history. Backups and their stages do not contribute to this total. The command reports only the
aggregate; it neither exposes application data nor grants access to it.

TUI mode shows the totals and exclusions. JSON and RPC modes send one `pi-artefacts:published-content-usage` custom
message with `triggerTurn: false`. On success, its `details` and JSON `content` specify `schemaVersion: 1`, `ok: true`,
`action: "published-content-usage"` and `value`. The value includes `label: "Artefact content usage"`, `scope`,
`origin: { sessionId, workspaceId }` and the measurements above. `origin` identifies the caller's context. Global scope
includes all origins in the active store. Plain print mode is unsupported.

The scan checks every installed draft record, even for a narrower scope, because the record identifies the draft's
owner. It checks the file tree of each matching draft under a separate lock. Each tree can contain up to 4,096 entries
and 32 directory levels. Two passes check file membership, identity and sizes without reading draft file contents. The
scan compares PUBLISH and captured draft COPY source owners with committed CREATE, COPY, CHECKOUT or reference ATTACH
evidence and with installed draft metadata for the exact draft ID. An absent draft alone is not a contradiction. Draft
evidence does not assign journal bytes. Outside editors do not take draft locks, and detected changes fail the report.

The command reads the published inventory and canonical journal bytes together under the operations fence. It reads
SQLite receipts in pages and checks each cleanup record against the configured byte limit (1 MiB by default). The usage
scan looks up artefacts with application data in pages of 128. It checks the current documents and the receipts for
writes and removals against the artefact's publication history. The scan reads application data, drafts and library
bundles after releasing the operations lock, so the totals can reflect changes between phases. The scan checks one
sealed library bundle at a time. Each bundle can contain up to 200 files and 16 MiB of file bytes, plus a descriptor of
up to 1 MiB. Missing, corrupt or over-budget evidence fails the whole report. Cancellation discards the result. The
command does not write usage data or start a model turn.

This is not disk usage, published payload verification or a deletion estimate. Reviews, caches, exports, metadata
outside the canonical operation journals and application data states, temporary files and trash are not measured.

## Development

Use Node 24.15 or later in the 24.x series, or Node 26 or newer, and the pinned pnpm version. `.node-version` specifies
the development version of Node.

```sh
corepack pnpm install
pnpm setup:hooks
pnpm check
```

`pnpm setup:hooks` sets the repository's Git hooks directory to `.githooks` for all worktrees. If you use custom hooks,
call `.githooks/pre-commit` from your existing hook. Run `pnpm check:staged` to check the index before committing. The
hook checks a temporary copy of the staged files. It installs the staged dependencies offline from the shared pnpm store
with a frozen lockfile. Run `pnpm install` in each worktree first.

The hook checks formatting and Markdown. For code changes it also builds the project, checks types, runs the linter and
selects tests. Changes to the shared database worker run the SQLite suites. Storage and domain modules use matching test
files when available. The Pi runtime, authoring service and shared reference modules also run the suites for their
direct callers. The hook selects preview and review tests for HTML renderer changes. Vitest follows imports when no more
specific rule applies. The hook runs changed tests and selects browser, native and package checks by path. Deletions,
renames and unrecognised inputs run all suites.

When a shared viewer change selects the review form, the hook runs its `@smoke` cases. These exercise picking, focus,
drafts, history and layout. Changing a spec runs the whole file. A fixture change runs all the specs that use that
fixture. Keep workflow-specific examples separate from the shared terminal setup. Update the mappings in
`scripts/staged-checks.ts` when a new spec starts using an existing fixture. Run the full review suite with
`pnpm test:browser private-review-` when integrating viewer changes.

At feature completion run `pnpm check` for all unit and integration tests and static checks. Exercise the affected
browser workflows with `pnpm test:browser` and check changes to the installed extension or its build outputs with
`pnpm test:package`. Install Chromium before running browser tests. Use `pnpm format` to format the project.

These checks run locally. The test harness gives Pi and Chromium temporary profiles and excludes personal settings and
credentials from the test environment. Chromium uses a mock Keychain on macOS. The browser tests use full Chromium in
headless mode because the headless shell keeps the background tab focused when a test switches tabs. Reserve isolated
Linux environments for explicit offline and distribution checks.

Vitest uses one shared 120-second test timeout. Individual tests use controlled clocks and readiness barriers, with no
elapsed-time assertions or timeout overrides. Child-process fixtures register cleanup with Vitest so the harness
terminates and drains owned processes when a test finishes. Native interface tests also require a C11 compiler (`CC`, or
`cc`) and platform headers. macOS tests additionally require `nm` (`NM` overrides the executable) for the compile-only
x64 ABI and symbol check. The x64 object is not executed.

The extension targets [Pi 1.10.0][pi].

[pi]: https://pi.dev

### Offline export check

Run `pnpm test:integration:offline` on Linux with only the loopback interface present. Chromium downloads static and
interactive HTML from the viewer. After the viewer stops, the tests open each file in a fresh offline browser context.
They check images, scripts, fonts, offline libraries, activation and network requests.

With Docker, use the Playwright image that matches the locked version. The first container needs registry access to
install pnpm and the locked dependencies. The second container runs the test without external networking. Both use a
temporary volume. Run these commands from the repository root to test the committed revision at `HEAD`.

```sh
(
  set -e
  image=mcr.microsoft.com/playwright:v1.65.0-noble
  volume=$(docker volume create)
  trap 'docker volume rm "$volume"' EXIT
  git archive HEAD package.json pnpm-lock.yaml pnpm-workspace.yaml |
    docker run --rm -i -v "$volume:/work" -w /work/repo -e HOME=/work/home "$image" sh -ec '
      tar xf -
      npm install --prefix /work/tools --ignore-scripts --no-audit --no-fund pnpm@12.11.2
      /work/tools/node_modules/.bin/pnpm install --frozen-lockfile --ignore-scripts
    '
  git archive HEAD |
    docker run --rm -i --pull never --network none -v "$volume:/work" -w /work/repo -e HOME=/work/home "$image" sh -ec '
      tar xf -
      export PATH=/work/tools/node_modules/.bin:$PATH
      pnpm install --offline --frozen-lockfile
      pnpm test:integration:offline
    '
)
```

### Nix

The flake supplies Node and pnpm from pinned inputs, plus the C compiler and binary tools for native-interface tests.
The Node version must match `.node-version`; pnpm must match `package.json`. Enter the development shell with:

```sh
nix develop
pnpm install --frozen-lockfile
pnpm check
```

`.envrc` uses the flake through [direnv][direnv]. Review the file and decide whether to trust it locally; the project
does not grant direnv permission automatically. The development shell does not sandbox commands.

Run the sandboxed packed-package check for the current platform with:

```sh
nix flake check --option sandbox true --print-build-logs
```

Nix fetches locked dependencies in a separate hash-verified derivation. The check builds and packs the package, installs
production dependencies offline in an unrelated temporary directory, and verifies actual storage, local libraries and
rendering. Dependency build hooks remain disabled. Ordinary Vitest tests use a prepared package store without networked
consumer preparation.

CI runs the sandboxed package check on macOS arm64 and Linux arm64/x64. Build isolation does not establish filesystem
admission or browser confinement: storage still requires an admitted local profile, and authored browser scripts need a
separate enforcement gate.

[direnv]: https://direnv.net/

## Local filesystem admission

Storage admits APFS/HFS on macOS and ext4/XFS/btrfs/tmpfs on Linux. macOS admission uses Koffi 3.3.7 to read the native
filesystem name and local-mount flag; Linux uses Node's filesystem query and mount information. Native loading, syscall
and validation failures prevent admission. There is no OS utility fallback. Kernel locks continue to use
`fs-native-extensions` 1.5.3.

Keep optional platform dependencies enabled. The native packages provide prebuilt binaries, and Koffi's dependency build
hook is explicitly disabled.

## Local library bundle storage

`LibraryBundles` in `src/storage/library-bundles.ts` ensures and opens verified, files-only bundles. Supply complete
file inputs or `OwnedFiles`, and the store's **existing** lifetime admission:

```ts
const bundles = new LibraryBundles(root);
const bundle = await root.run((admission) => bundles.ensure(files, admission));
const info = libraryBundleInfo(bundle);
const reopened = await root.run((admission) => bundles.open(info.id, admission));
```

Resolve bundle ensure/open **before** entering global, binding or artefact commit locks. Installation and verification
use only a native per-bundle lock. Inputs are copied synchronously; metadata snapshots are detached. Defaults are 200
files, 16 MiB of payload, a 1 MiB descriptor and eight concurrent preparations per instance; all are explicitly
configurable. These limits have not been sized against future renderer assets.

The ID is the deterministic capture inventory digest, distinct from request and rendered-document digests. Storage uses
`libraries/<digest>/files/` and an outside-payload `sealed.json`. Only the exclusive envelope creator writes; existing
envelopes are read and fully verified, never repaired or overwritten. A crash before a complete valid seal leaves
preserved partial evidence that blocks that digest. A matching valid seal can be reopened after response loss. There is
no automatic partial recovery, fsync or power-loss guarantee.

A verified capability records verification at return, not a lifetime pin against later mutation or deletion. Bundle
deletion is not implemented. Before enabling it, retained-reference protection must cover **every retained version**,
pending publications and active uses, not only current heads. The native viewer reads the bundle recorded for the
selected version.

## Durable retained references

`RetainedReferences` in `src/storage/retained-references.ts` takes the store's existing lifetime admission. Its
`run(admission, callback)` owns the stable native `locks/references.lock` fence. Acquire operation, reference fence,
binding and artefact locks in that order, omitting unused locks. Fence methods are sequential and callback-scoped;
callback and registered I/O drain before release. Do not re-enter lifetime admission or reacquire an already-acquired
fence or artefact lock.

SQLite stores each durable reference with its owner, exact version and library bundle. History, drafts, operations,
review compositions, feedback and the last successful viewer promotion can retain versions. A draft reference protects
the published source of the draft. It does not protect the editable directory.

The same ID and evidence return the original reference at the current revision. Reusing an ID with different evidence
fails. A reference remains in force if the history becomes unavailable. Inspection reports history coverage as unknown.

`retainPublished({ id, owner, ref })` checks the committed version in SQLite, the installed envelope metadata and the
local bundle seal. It derives the library bundle from the selected version, including historical versions. The caller
still needs to verify the payload outside the lock before using the content.

`retainPendingPublication({ id, operation, ref, inventoryDigest, libraryBundleId })` checks the version reservation in
SQLite. A publisher retains the dependencies of the captured version before installing its bundle or content. The
reference continues to protect those dependencies after failure or restart. Only a committed publication makes the
version available to readers.

`tombstoneUnretained(ref)` installs permanent version-only tombstones under the same fence. Committed publications,
durable records, active-use pins and pending publication protection block it. Tombstones reject later retention. Unknown
target metadata fails closed. There is no physical deletion, library tombstone, force bypass, cleanup confirmation or
operation retirement here.

References and tombstones have independent revision numbers. The database indexes references by ID and both tables by
artefact and version. A write checks the exact version and commits in a single transaction. Neither table has a
configured lifetime limit. Inspection returns a page of up to 128 entries from each table. Pass the returned `next`
value to `inspect` under the same lock to read another page.

## Lease-owned active uses

`ActiveUses` in `src/storage/active-uses.ts` protects an exact published version and its recorded library bundle
dependency, including non-head versions. SQLite indexes temporary pins by ID, version and owner. Each record includes
the checked storage identity, a stable unique pin ID and the raw runtime process-instance nonce. It also records the
original lease device/inode as checked decimal strings, preserving native integer precision. Native acquisition captures
that identity from the descriptor that actually acquired the lock; RuntimeLease retains a detached immutable copy. Pin
acquisition compares the current pathname with that original evidence and rejects replacement, including replacement
before the first pin. Custom lock providers must supply the native `ownedFileIdentity` capability for pins; absent
evidence never falls back to pathname inspection. Legacy providers remain usable for generic root admissions.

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

Both `use` and `fenced` validate the actual supplied scope's private root/runtime provenance before registration or pin
I/O. Foreign-runtime, cross-store and forwarding scope copies are rejected, including when ambient asynchronous context
belongs to the requested root. Native operation scopes and tracked child scopes inherit provenance and join their
complete work to the originating lifetime, including detached descendants. An independently entered runtime establishes
its own scope ownership.

`use` registers the whole acquire/use/release lifecycle once with the incoming admission. Acquisition checks the
publication receipt, installed envelope and bundle metadata under the same native `references.lock` fence as tombstones.
It releases that fence before calling the bulk read/render/export callback. Metadata admission does not hash payloads or
implement a reader, renderer or exporter. The callback promise and any registered child work drain before pin removal;
removal also drains before the runtime lease can close. Cancellation does not skip removal. Uncommitted cleanup failure
preserves pin evidence; failures preserve actual error causes.

For storage protocol integration, `prepare(ref)` creates a private-branded runtime/store-bound capability, and
`fenced(admission, callback)` exposes sequential scoped `acquire`, `release`, `inspect`, `reap` and `assertUnpinned`
methods. Repeating an acquisition or release leaves the revision unchanged. Capabilities cannot be reconstructed from
detached inspection records; release checks the entire original record and removes only that pin. Low-level callers must
keep their lifetime admission active through use and release. Do not reacquire the fence or enter lifetime admission
from a closing callback. Deletion guards authorise only the remainder of that same native fence acquisition, never later
deletion. The unretained-tombstone path checks this guard in addition to its existing publication and durable-reference
protection; referenced cleanup remains unimplemented.

When Pi opens an existing store it checks for abandoned version pins. Custom lock providers must implement
`probeExisting` for this check. Without it Pi leaves every pin in place. If another process is changing references, Pi
defers the check until the next session.

Reaping removes only ephemeral records whose existing owner lock is acquired through an independently opened descriptor
using `probeExistingRuntimeLease`. A missing lease is not free evidence. The native probe checks the recorded
device/inode against its actual independently opened descriptor before attempting the lock. Pathname checks before and
after the probe supply additional conservative evidence. Copied files, replacement descriptors and conflicting inode
evidence for one nonce cannot authorise reaping; a mismatch accompanied by a close failure still reports the actual
failure. Missing, unknown, copied or corrupt evidence is preserved; probe and close failures fail closed. Strict free
evidence is point-in-time, not permanent ownership: inspection, probes and atomic removal share the reference fence, and
every new runtime uses a fresh nonce. No PID, age, heartbeat or timeout establishes owner death. Paused processes retain
their native locks. Production never unlinks or replaces native lock files, and reaping never mutates durable history.

Both `inspect(after, limit)` and `reap(after, limit)` read up to 128 pins in acquisition order. Omit both arguments to
start at the first pin. Pass `next` as `after` under the same fence until the result omits `next`. Reaping checks for
conflicting lease identities across all pages and removes each page of abandoned pins in a single transaction. A
deletion check sees the release only after that transaction commits.

## Publication operation inspection

`Publications` in `src/storage/publications.ts` reserves a version number in SQLite before capturing files or an
associated draft. The publisher installs the sealed content before committing the operation. The SQLite transaction
checks the expected head and binding generation, then records the published version and its successor binding together.
Readers can only select committed versions. An interrupted reservation can leave a gap in the version numbers.

The operation record includes the original request, the explicit `base_version` assertion and the allocated result. Pi
can record the successor binding after the transaction commits. The same operation record then stores the registry
outcome.

Supply an existing `StoreRoot` admission to the internal inspection methods:

```ts
const scope = { sessionId, consumerId };
const operation = await root.run((admission) => publications.operation(scope, operationId, admission));
const page = await root.run((admission) => publications.operations(scope, { limit: 50 }, admission));
const reconciled = await root.run((admission) => publications.reconcile(scope, operationId, admission));
```

Inspection is scoped by storage identity, originating session and consumer, including inactive branch origins. It
recovers actual committed content without caller files, captures or the current head. Internal `PublicationOperation`
exposes that committed core even before a registry attempt exists; its optional public `PublicationReceipt` is
constructed only from a validated registry outcome. The current invocation retains that outcome if the database update
fails. Later inspection reads the stored outcome. Normal publish replays keep the original core. Explicit reconciliation
can complete interrupted records and advance registry outcomes through an optional synchronous `PublicationGate.record`
protocol. That protocol must freshly check the original ancestry/session and complete expected successor binding,
including feedback routing, immediately before recording; inspection alone grants no branch authority. The opt-in
`PiPublicationRegistryAppend` provides a Pi append adapter, not automatic lifecycle or wiring; lifecycle ownership,
authority projection and production wiring remain the caller's responsibility. Recorded means checked session-managed
recording, not session-file flush.

Admitted publications durably fail on head-CAS conflict (`conflict`) or irrecoverably missing, corrupt or mismatching
captures after the capture checkpoint (`source_changed`). The same operation record stores the serialised failure
result. Initial calls preserve their actual typed errors and causes; later publish replays throw
`PublicationFailedError` containing the stored failure DTO. Inspection and `status: "failed"` listing return that same
outcome without caller input or current branch authority. A committed receipt takes precedence over cancellation or an
interrupted acknowledgement. A failed outcome write preserves primary/secondary errors and does not claim durability.

Transient I/O, cancellation, temporary branch/runtime/generation ineligibility and configurable capacity leave admitted
operations pending. Capture inspection preserves actual typed errors and causes; wrapped I/O remains transient, and
secondary close failures do not replace primary semantics. Reconciliation reopens the recorded capture and verified
local bundle, retains their dependencies and resumes envelope installation and the same final CAS/synchronous binding
gate used by publish. Installed envelopes are verified and reused; recognised incomplete installations resume, while
unknown partial roots remain preserved and fail closed. The original stored global base assertion is independent of
historical branch selection. No original caller files are needed for this sealed-work recovery, including after restart.
Unstarted complete-file captures and genuinely unavailable library payload remain pending. Interrupted uncaptured draft
retries fail with `source_changed`; they never recollect editable content. Library reconstruction is not implemented.
The store keeps the original pending references after publication finishes. Removing staging files leaves those
references and the original result intact.

The native `locks/operations.lock` fence serialises admission and record replacement. For a fresh draft reservation, the
first collector acquires the operation lock under that fence. Existing operations wait for their lock only after
releasing the fence. Collection and staging run outside the namespace fence. Missing queries check for a record before
acquiring a per-ID lock. Admission rejects occupied paths for the requested operation and preserves unrelated entries.
The number of existing operations does not limit admission. Cooperating publishers and inspectors should use the same
`operationLimits.recordBytes` for cleanup records (1 MiB by default). Publication pages return up to 100 results.
Cursors bind the storage ID, session, consumer, status filter and current listing generation.

## Recoverable reference attachments

`ReferenceAttachments` in `src/storage/reference-attachments.ts` implements internal reference-mode attachment. Supply
an existing store admission and `{ operationId, origin, workspaceId, request: { mode: "reference", ref, feedback } }`.
The result contains a fresh binding and independent draft, with `selectedVersion` and `sourceVersion` fixed to the exact
published reference, not the current head. The artefact lineage and published provenance remain unchanged. Draft
ownership uses the new binding's generation and the bound current session/workspace; feedback is fixed to that session
and, for consumer routing, that consumer. A version reference transfers no old feedback ownership.

One schema-version-1 `attach` record in the existing operation namespace reserves the canonical request, original
origin, new workspace and fresh binding/generation/draft IDs before materialisation. It is also the committed binding
record; there is no secondary binding index or receipt store. Identical scoped requests replay that record without
recopying edited committed drafts. Changed semantics or workspace, and operation IDs already used by create or publish,
conflict. Cooperating callers share the native fences. Publication inspection remains publication-only.

The operation and reserved clone retain the exact published source and its library bundle in SQLite.
`Drafts.cloneVersionReserved` requires a reserved ID, resumes only a complete owner/source-matching clone, and installs
new clones through exclusive staging outside final commit locks. Unknown final partials remain preserved and rejected;
abandoned temporary generations are not adopted. Source reads use the existing verified, lease-pinned reader. Bulk
materialisation runs after releasing the reference fence.

The atomic replacement of the reserved record with its committed state is the attachment commit point. A synchronous
`ReferenceAttachmentGate.validate` must freshly check the original session, ancestry and runtime lifetime immediately
before installation, with no intervening await. Confirmed commits win over cancellation, lock errors or failed
consumption. Consumption is idempotent notification, not Pi recording; this surface invents no registry status. Public
tool/API wiring, branch reconstruction and registry recording are separate integration work. Copy mode and checkout are
not implemented here.

## Editable draft generations

`Drafts` in `src/storage/drafts.ts` provides internal `create`, `reopen`, `cloneVersion` and `collect` methods. Supply
the existing store admission and an explicit owner containing artefact, binding, binding generation, session and
workspace identities. Create takes `format` and an optional reserved `id`; clone takes a published `ref` and an optional
reserved `id`. Reopen and collect take `{ id, owner }`, never a caller-supplied directory. Every owner field is checked
on reopening. Returned `DraftSnapshot` values are detached and contain an absolute editable directory and `index.html`.
Formats other than `html`, including Markdown requests and persisted Markdown metadata, are rejected without conversion.

Each exclusive `drafts/<id>/` generation contains private `metadata.json` outside its editable `files/` namespace. Empty
drafts have no source version. Version clones read actual verified `PublishedReads` bytes, retain the source version and
its bundle under the reference fence before installing metadata, and leave old drafts unchanged. Ordinary create/clone
calls preserve existing generations, unknown entries and failed partial installations, never adopting, repairing or
overwriting them. The explicit reservation-only helpers may resume a complete matching generation under their caller's
durable operation reservation. Caller-reserved IDs alone are allocations, not operation retry identities; reopen a
completed generation rather than retrying creation over it. Failed clone installations can conservatively retain their
source dependency.

Call these methods before binding/artefact commit locks. Standalone `cloneVersion` reads immutable bytes before taking
the reference fence and then the per-draft native `locks/draft-<id>.lock` to allocate an exclusive root and retain its
source. It releases both locks before reacquiring only the draft lock to materialise files into that same checked root.
Reserved clones retain their source first, then release the reference fence before scanning drafts or reading payloads.
Bulk I/O runs without the reference fence. Create, reopen, inspect and collect take only the draft lock. Future
lifecycle cleanup must acquire the reference fence, if needed, **before** the draft lock; it must share that draft lock
before removing a generation. No method re-enters `StoreRoot.run` or changes Pi's ordinary file tools.

`collect` returns `OwnedFiles`, with bounded before/after directory inventories, device/inode/type/size/timestamp checks
and hashes of both reads. Returned bytes match the checked digests and are detached before downstream queuing. Authored
files may use ordinary editor modes such as 0644, with nested directories at 0755; managed ancestors and the editable
envelope remain private. Collection rejects symlinks, hard-linked/nonregular files, invalid native UTF-8 names, unsafe
or duplicate paths, detected replacements and detected concurrent writes/renames. It preserves observed native spelling,
including filesystem-native Unicode decomposition, without universal case-folding or Unicode normalisation.
Materialisation uses `FileTreeDestination` and exclusive creation against the actual destination filesystem.

File, byte and relative-path bounds reuse the store's existing limits. Additional collection defaults are 4096 total
entries, including empty directories, and 32 nested directory levels, configurable with `DraftsOptions.directoryLimits`.
Source enumeration and reads are serial, retaining at most one source descriptor at a time. HTML entry files, SVG/images
and code assets, including `.php`, `.asp`, `.aspx`, `.jsp` and `.shtml` source files, are supported; alternate browser
document forms `.xhtml`, `.xht`, `.mhtml`, `.mht` and `.hta` are explicitly rejected rather than silently discarded.

External editors do not participate in the native draft lock: this detects changes, not a transactional snapshot of
arbitrary writers or a privileged-tamper sandbox. Complete-byte input guarantees remain separate. The complete-file
publisher accepts collected bytes. Internal `Publications.publishDraft` checks the current binding's draft association,
records the selector, version reservation and checked birth owner before collection, and reuses sealed bytes on retry.
Interrupted uncaptured draft retries fail closed without recollection. The public draft-source service/adapter and
branch mutation orchestration remain pending. Draft creation syncs its new files and directories. The store provides no
whole-store power-loss guarantee. Drafts do not invoke document rendering or select a pinned library catalogue.

## Remove publication staging files

Run `/artefacts cleanup publications` while Pi is idle. The list shows up to four publication attempts per page in the
current session. You can remove temporary files after a successful publication. Pi also lists failed attempts if another
publication changed the latest version and Pi recorded that file collection finished. Pi keeps files from attempts that
could still resume or lack a record of completed collection.

Check the title, version and outcome before choosing **Delete capture**. **Keep capture** is selected by default.
Removal keeps the working draft, version history, shared libraries and publication receipts. If Pi stops during removal,
run `/artefacts cleanup publications` again in the same session and choose **Resume removal** for the approved attempt.
The original size includes any files already removed.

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

## Remove temporary draft copies

When Pi inherits an unpublished draft, it saves a temporary copy of the files to create an independent working draft.
Run `/artefacts cleanup` while Pi is idle to choose a temporary copy from the current session. The list shows up to five
copies per page. Each row shows the title, the original size in bytes and the end of the artefact ID. You can move
between pages or press Escape to cancel.

Review the selection before confirming. Removal keeps the working draft, published versions, shared libraries, comments
and application data. **Resume removal** continues a deletion that you already approved. Some of those files may have
been removed, so the original size can exceed the space you will recover.

If you already have the operation ID, you can open the same review directly.

```text
/artefacts cleanup capture {"copyOperationId":"operation_00000000-0000-4000-8000-000000000001"}
```

Replace the example ID with `operation.operationId` from the COPY's `pi-artefacts.binding-mutation-reference` custom
entry in the originating Pi session file. The command accepts only a retired draft COPY from unpublished inheritance in
the active store and originating session. **Keep capture** is selected by default. Review the store, COPY operation ID,
payload bytes and plan digest before selecting **Delete capture**. On a small terminal, use the arrow keys to page
through the evidence. If the terminal input does not identify a fresh Select press, Pi shows **Confirm deletion**. Once
that prompt is visible, enter both keys shown there in order (for example, Enter then `d`). Repeating either key alone
cannot confirm deletion. Use the displayed Keep key to cancel. If deletion is interrupted, run the same command with the
same COPY operation ID from the originating session to resume the committed cleanup without confirming again, even if no
receipt was shown. A pending receipt includes the retry command. Cleanup does not remove the copied draft or append to
the conversation.

## Cleanup requirements and recovery

Cleanup requires filesystem-reported birth times for the store root and every checked entry. On Linux, the current
backend requires glibc's `libc.so.6` with the `statx` symbol, and `statx` must report `STATX_BTIME`. On macOS, the
filesystem must return the creation-time attribute. A supported store profile does not guarantee these prerequisites. If
the backend is unavailable or cannot prove a required birth time, cleanup fails with
`CaptureCleanupBirthTimeUnavailableError`. The error includes the original cause when the native backend fails. If
intent has already committed, the failure accompanies the receipt. Store admission does not establish that cleanup is
available.

The pending and completed receipts must each fit the configured operation record byte limit. An operation with larger
custom file or path budgets can succeed even if the cleanup proof would exceed that limit.

After confirmation, the worker checks the original operation and commits a pending receipt in SQLite. The receipt
includes the identities of the files and directories that the user approved for removal. Cleanup checks those identities
as it moves and deletes the payload. A second transaction marks the receipt complete.

If Pi stops before the first transaction commits, the next attempt requires fresh confirmation. After that commit,
retrying the same target resumes the approved deletion. When applying a confirmed plan, Pi checks for an existing
receipt even if cancellation arrives during the locked target read. Pi returns any matching receipt with the
cancellation error. Recovery rechecks branch access before returning a receipt.

## Private review drafts

Use `/artefacts-review` in the idle Pi terminal UI to open a private draft in your local browser. Pass a JSON object
with `bindingId`, `expectedBindingGeneration` and an exact `ref` containing `artefactId` and `version`. The binding must
be available at the current conversation point. Save or discard the draft in the browser. Use
`/artefacts-review discard` with the same selection to open the discard confirmation directly.

Reopen from the same point in the original persisted Pi conversation and use the same binding and version. Restart opens
at the last persisted entry, regardless of the previous tree selection. In Pi's tree, use the `all` filter for
selectable bookkeeping entries and choose **No summary** if prompted. The command requires a point that Pi can select
directly after leaving it. Pi selects the parent of a user message or custom message, and hides some bookkeeping and
assistant entries even in the `all` filter.

The form opens only the draft at the selected conversation point. The viewer can also find an earlier draft on the same
branch. Siblings, forks and copied or replaced session files cannot recover the draft. The extension does not add a
conversation entry to save a draft. The form cannot open until Pi persists the point. There is no limit on the session
size or entry count. Each fresh observation reads the entire file because a duplicate entry ID on another branch can
change the point that Pi reopens. If the selected branch and the file are unchanged, the extension verifies the SHA-256
digest of the file and reuses the parsed entries. Changing branches or appending a message requires a fresh parse.

The form is separate from the artefact viewer and has no access to authored content. Enter the eight-character code from
the browser in Pi, press Enter, then choose **Continue to private review** in the browser. Pi pairs only the tab with
that code. The code alone cannot open a draft. The desktop opens a local URL without a capability, and the browser
submits its private credentials only in form bodies. The form runs no scripts. Draft text stays out of Pi's terminal
output, transcript and diagnostics. The command does not send it to the model or include it in exports. Use Close in the
browser or press Escape in Pi to end the form session. The form expires after two minutes. If the browser loses the Save
response, resubmit the original request before the form expires. A newer revision makes the original request conflict.
The session file must be on APFS on macOS or a supported local Linux filesystem that reports both file creation time and
mount identity. On Linux, private review requires x64 or arm64, glibc with `statx` support and readable procfs mount
information. Open the session at its canonical path without symbolic link components.

## Whole-document annotations

Use `/artefacts-review annotate` with the same JSON selection to open the submitted annotations for the binding's exact
selected version. Pair the tab in Pi as for a private draft. This script-free form only adds whole-artefact comments.
Enter a comment and choose **Add annotation** to add it to the local review record. This action does not read or change
a private draft, send feedback or start a model turn.

The list distinguishes whole-artefact comments, selected passages and element pins. It shows the original text of each
passage and any available context for each pin. Open the exact version in Preview to locate a pin.

Reopen annotations after continuing the conversation with the same original session file, workspace, binding and
selected version. The original binding must still be available on the active branch. Select **Older annotations** when
the list has another page. The live form closes when its original conversation point or binding authority changes.

## Private application data

Use `/artefacts data` in the native TUI to inspect metadata for an originating binding. Pass a JSON object with
`bindingId`, `expectedBindingGeneration` and an exact `ref` containing `artefactId` and `version`. The command displays
metadata only. It does not append to the conversation or grant access to the page or agent.

Set `app_data: true` when publishing with `artefact` to opt in. Omitting `app_data` preserves the checked previous
head's setting and defaults to off on the first publication. Explicit `false` disables access without deleting records.
Publication does not grant access.

### Let a page use its documents

Use a saved Pi session. The viewer omits **Run with data** in `--no-session` mode. Open the current version from its
original binding with `/artefacts open`. While Pi is idle, choose **Run with data** and check the artefact ID and
version in Pi before approving. The page can read, create, update and delete its local documents. Changes persist across
runs. **Close** ends access for that run. A new run needs fresh approval. **Run** and automated screenshots never
receive access.

This approval is independent of the agent's read permission. For example, a notebook can save an entry locally even when
the agent cannot read it. To inspect a saved value with Pi, approve the agent separately.

### Let the agent read documents

Use `/artefacts data-grant` with the same JSON selection from the idle native TUI. The selection must be the originating
binding at the exact current published head with application data enabled. Pi opens a separate trusted local review page
that shows the selection and warns that values read by the agent can enter the model context and Pi transcript. The page
contains no document keys or values. Approve only in the browser; the terminal can only cancel. The review expires after
two minutes.

Once approved, the `artefact_data` tool can `get` one document by key or `list` a bounded page with that exact
`selection`. For `list`, supply a `limit` from 1 to 16 and optionally a literal, case-sensitive `keyPrefix`. A prefix
uses the document key rules: 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.
Results are in key order. A page can contain fewer items to keep its compact JSON within 32 KiB. The tool adds metadata
and formatting to this page. Pass `nextCursor` as `cursor` with the same prefix (or still omit the prefix for an
unfiltered list). Restart without the cursor if the prefix or database changes.

The agent can only read documents. Only one agent grant is active at a time. The grant remains in memory and applies
only to the original session, branch, binding generation and enabled published head. A new head, changed binding
generation, branch navigation or reload requires fresh consent. An already admitted read can still finish after a later
publication, but only for its original Pi run, after storage work has drained.

If you reopen a user or custom message while its parent is current, Pi can leave the same branch selected even when the
editor opens. The extension revokes the grant and existing clients when you start that navigation. If another extension
cancels the navigation, reopen the viewer and grant access again as needed.

Use `/artefacts data-backup` with the same JSON selection to save a consistent point-in-time copy when the originating
binding is active and idle. The command does not change or publish the artefact or write to its live database. It saves
an empty database if one exists; a missing database produces no file. The extension reads documents in pages. If an edit
changes the revision before the last page is read, the extension discards the partial backup. Retry to save the new
revision.

Backups are private JSON files (mode `0600`) in the store's `app-data/backups/` directory (mode `0700`). Each file
contains the storage and selection identity, the database incarnation and revision, and the document keys, revisions and
values. It excludes live operation receipts and conversation contents. Treat the files as sensitive. The native TUI
shows only the local path and receipt metadata; it does not send a conversation message. Backups are not exports and do
not grant access to live data.

By default each invocation has a new operation ID. To retry, include the same `operationId` in the JSON object, using
the `operation_` identifier shown in the receipt or one you supplied before the first attempt. The exact checked
selection must still be authorised. An installed backup reserves its ID for its exact selection: retrying that selection
returns the original receipt without rereading the database, while using that ID for a different selection fails. An
attempt that does not install a backup does not reserve the ID. The extension streams the JSON file without a limit on
the total backup size. The final `contentSha256` field checks all bytes through the last newline, including that
newline. The extension never evicts earlier backups. Installation requires a native atomic rename that cannot replace an
existing file. There is no guarantee of durability after power loss. There is no restore command.

Use `/artefacts data-remove` with the same JSON selection to remove the entire live application database for an
artefact. A fresh removal works only in the local native TUI while Pi is idle, from the originating binding for the
exact current published version. It does not delete the publication, its assets or any backups. Removal retains
operation metadata for safe retries; it is not a secure erase.

Pi needs a desktop browser opener to launch the short-lived review. Check the artefact, version and binding before
choosing **Remove application data** there. There is no terminal approval. Choose **Cancel** in the browser or **Cancel
removal** in Pi to keep the data. After browser approval, Pi can still cancel the removal until the database worker asks
Pi for its final check and Pi approves the transaction. After that point, retry with the same operation ID to check the
outcome. Closing the browser tab leaves the request open until the two-minute review expires. If the review expires, Pi
reports the cancellation in the original terminal if the session is still current. If the data or the checked selection
changes while you review, the old approval cannot remove the new state. Read the outcome in the same Pi TUI, not in the
browser acknowledgement. The review does not expose document keys or values, and the extension does not write the
approval URL to the terminal or conversation.

The review shows the retry operation ID. To check an uncertain result, rerun the exact selection with that
`operationId`, or with the ID you supplied on the first attempt. A committed removal shows the same operation ID,
incarnation, revision and document count in Pi. The same session and originating binding can receive or retry that
receipt while the original selection is still current in the binding, even if another publication has advanced the head.
The receipt does not show keys or values, grant live access, or affect recreated data. If no receipt matches, removal
still requires the exact current published version and fresh browser approval for any live data.

SQLite stores the current documents and the receipts for changes and removals separately. A write checks the document
revision and records the new revision and receipt in the same transaction. A removal deletes the documents and records a
receipt. Recreating the database starts a new sequence of document revisions. The extension keeps the earlier receipts
so a repeated operation cannot change the new data.

## Offline library catalogue

`pnpm build` creates ignored browser resources in `dist/offline-libraries/` and ordinary Node ESM/declarations in
`dist/node/`. Tests and packing build first. The packed allowlist includes both outputs; catalogue loading needs neither
development dependencies nor Pi. Build scripts are checked alongside application TypeScript.

The extension installs the catalogue through `LibraryBundles.ensure` and reopens historical bundles with
`LibraryBundles.open`. The source and compiled modules have distinct private `OwnedFiles` brands. Load the catalogue and
the storage modules from the same build. Entry points are bundle-relative paths with keys `mermaid`, `chartjs`, `d3`,
`highlight`, `highlightLightCss`, `highlightDarkCss`, `katex` and `katexCss`. The serving caller converts them to
version-scoped URLs. This catalogue does not authorise script execution or enforce browser network policy.

The pinned resources are Mermaid 11.17.2, Chart.js 4.6.1, D3 7.9.2, highlight.js/CDN assets 11.11.2 and KaTeX 0.16.47.
Mermaid, Chart.js and D3 are bundled without module imports; highlight.js includes its upstream common-language browser
build and light/dark GitHub styles. KaTeX includes local CSS and all 60 referenced TTF/WOFF/WOFF2 fonts. No runtime CDN,
download or fallback is used.

`NOTICES.txt` travels inside the immutable bundle: it contains upstream licence/notice text for the built code and its
installed production dependency closure, plus exact-version notices for code already embedded by upstream builds.
`resources/offline-libraries/embedded-NOTICES.txt` retains those audited notices and their official release/source URLs;
installed package versions do not stand in for embedded versions. Every font family's embedded copyright, reserved-name
and licence notices and the full SIL OFL 1.1 are also included. The OFL source is retained under
`resources/offline-libraries/`. Generated assets are not committed. The current set is 69 files and approximately 5.76
MB, within the unchanged 200-file/16 MiB bundle and 1 MiB descriptor defaults.

`loadOfflineLibraries({ directory?, limits? })` can read an explicit built-resource directory and enforce stricter
file/byte budgets. Missing or malformed assets fail with `OfflineLibraryAssetError`, its asset path and actual error
cause; limit failures retain `InputLimitError`. It validates local maths font references and bounded owned bytes, not
the authenticity of an externally modified package. The immutable store verifies its own authoritative inventory/digest;
the catalogue maintains no second checksum manifest.

Packed tests use the dependency store from the local installation. Both the extracted package and an independently
installed consumer use frozen `--prod --offline --ignore-scripts` installations, followed by ordinary Node loading,
bundle installation and reopening with an empty Corepack cache. The independent consumer also loads the installed
package directory through the released Pi SDK's resource loader, exercises real authoring and configuration, checks
session workspace provenance and awaits runtime shutdown to verify lease release. The host SDK is supplied through its
public export; it is not installed as an artefact production dependency. Prepare the locked production dependencies
before running verification; Vitest does not fetch or resolve them.

`tests/package/consumer/` is a separate test application's manifest, workspace policy and lockfile, not another copy of
the package's dependency declarations. Its `file:../unpacked/package` dependency installs the actual extracted package
independently, with peer auto-installation disabled. Generate dependency changes with pinned pnpm against the built
package outside Vitest; normal registry access is permitted for this preparation. Review both lockfiles when
dependencies change. The two frozen offline installs use `pnpm_config_trust_lockfile=true` because the temporary home
has no registry metadata. Package integrity verification remains enabled.

## Offline browser functional tests

`pnpm test:browser` builds the catalogue and runs the separate Playwright suite. It requires a Playwright-installed
Chromium, or an explicitly trusted executable:

```sh
ARTEFACTS_TEST_BROWSER_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' pnpm test:browser
```

Run `pnpm test:browser installed-package.spec.ts` to exercise the installed extension in a temporary Pi session. The
test installs the tarball offline outside the checkout, forks an unpublished draft and publishes two versions. It adds a
private comment, checks the saved conversation before and after Send, then restarts Pi. It checks the sent comment,
exports the revision and removes the temporary draft copy and both sets of staging files. It checks the working draft
and opens the saved file offline after Pi exits. A synthetic model drives the tool calls. The test opens the viewer URL
directly in Chromium without using the desktop URL handler.

CI runs `pnpm check` on Linux x64, Linux arm64 and macOS arm64. A separate job runs the installed workflow on Linux and
macOS on both x64 and arm64. The macOS arm64 job runs the full browser suite and Linux x64 also runs the private review
suite. CI installs the matching Chromium revision with `pnpm exec playwright install chromium`. The test command fails
if the browser is missing.

Playwright launches a temporary profile and fresh contexts, never a user's profile. The loopback fixture serves only
fixed test documents, actual `renderDocument` output and an in-memory map of the actual 69-file `OwnedFiles` catalogue,
with asset MIME types. Tests verify received asset bytes against catalogue metadata, local font loading and observable
library rendering. All non-fixture HTTP requests and WebSocket attempts are recorded and aborted; any unexpected
outbound attempt fails the fixture. Negative tests exercise missing assets and the outbound failure assertion.

Nine standalone asset tests remain separate from two renderer-to-browser flows. The renderer flows map all eight
catalogue entrypoints into a fixed version/bundle-scoped test namespace, without creating storage or publication
receipts. Authored HTML exercises parser resource markers, a D3 SVG interaction, tables/tasks, highlighted code/diffs,
KaTeX HTML/MathML and loaded fonts, connected fragment/note targets, Chart.js canvas output and Mermaid SVG rendering.
Library initialisation is authored HTML, not generated conversion metadata. No viewer controls or host capabilities are
injected.

These fixtures check library loading and rendering. Separate browser tests exercise **Run** in the viewer.

## Document rendering

`renderDocument` in `src/render/document.ts` validates `RenderInput` data at entry and returns a promise of
`RenderResult`. Input, resource and limit records must contain enumerable data fields; accessors are rejected without
evaluation. Descriptor-inspection failures retain their actual error causes. The renderer has no store, server or
browser side effects:

```ts
const rendered = await renderDocument(
  {
    format: "html",
    source, // A string or bounded UTF-8 Uint8Array; malformed bytes are rejected.
    title,
    resources, // Partial<RendererResourceUrls>, supplied by the caller.
    limits: { sourceBytes: 16 * 1024 * 1024, outputBytes: 32 * 1024 * 1024 },
  },
  signal,
);
```

Source strings and bytes remain unchanged. HTML retains its authored title, styles, scripts and handlers. Other formats
are rejected; no Markdown conversion is provided. HTML parsing follows browser tree construction, including inline SVG
namespaces, foreign objects and template contents. Only marked start tags are rewritten using parser source locations
and serialised attributes; all other authored text, leading newlines and compatibility-significant doctypes remain
unchanged. Self-closing SVG syntax is retained from parse5 start-tag tokens, so slashes within unquoted attributes
remain data. It is not an XML parser. Recovery produces bounded diagnostics.

HTML can use the bundled Mermaid, Chart.js, D3, highlight.js and KaTeX resources with authored initialisation scripts.
The renderer does not generate highlighted code, maths or diagrams. Its result contains transformed HTML, required
resources, diagnostics and the omitted-diagnostic count. No runtime execution or browser readiness is reported by this
renderer.

The resource keys are exactly `mermaid`, `chartjs`, `d3`, `highlight`, `highlightLightCss`, `highlightDarkCss`, `katex`
and `katexCss`. Only requested resources are required. Explicit HTML can mark a script or stylesheet link with
`data-artefact-library="name"`; the parser replaces its location with the injected URL, removing stale
integrity/cross-origin attributes. SVG scripts use `href`. A marker grants no nonce, execution permission or host
capability. Missing/unknown resources and invalid placements produce typed `RenderError`s, with no CDN fallback.
Authored HTML selects its own libraries and stylesheets, including KaTeX CSS/fonts when using Mermaid's legacy maths
mode.

Default limits in `src/render/bounds.ts` are 1 MiB source, 4 KiB title, 20,000 AST nodes, 128 AST levels, 8 MiB output
and 50 diagnostics. `RenderInput.limits` accepts validated positive-safe-integer overrides for all fields of
`RenderLimits`: `sourceBytes`, `titleBytes`, `astNodes`, `astDepth`, `outputBytes`, `diagnostics` and `diagnosticBytes`.
Unknown/invalid limits are rejected. Configure cooperating storage and render limits together: for a store admitting 16
MiB versions, the example above admits a full-size entry file and a separately bounded 32 MiB transformed document.
Other AST bounds remain explicit; raising the byte budget never silently truncates source or relaxes the AST bounds.
Diagnostic messages have a 1 KiB default bound with visible truncation; `omittedDiagnostics` counts omitted messages.
Cancellation is checked before work and after the asynchronous completion boundary; it cannot interrupt synchronous HTML
parsing. No non-enforceable timer deadline is offered.

For **Run**, the native viewer maps library markers to local URLs for the selected publication. The renderer leaves
authored links and image references in the document, including remote URLs. The browser enforces network restrictions.
The viewer keeps its controls outside the document and uses a separate static transform for **Preview**.

## Browser gallery

In the Pi terminal UI, type `/artefacts gallery` and press Enter to request a browser handoff for the read-only gallery.
Use `/artefacts gallery workspace` or `/artefacts gallery global` to change the initial scope from `session`. The
gallery's search form can also change it. These are the same creation-provenance filters as
[`/artefacts list`](#native-catalogue-command), not current branch bindings or access controls. The command reports
whether the handoff succeeded, failed or had no configured opener. It does not check whether a browser loaded the page.
The standalone package uses the same [desktop handoff][viewer] as an exact-version preview.

The Pi `artefact` tool also accepts a gallery target:

```json
{ "action": "open", "viewer": "static", "target": { "kind": "gallery", "scope": "workspace" } }
```

The target requires a scope. Only an explicit `launch: true` requests a handoff. If the tool does not launch the
gallery, it reports the outcome and gives the matching TUI command. A pending handoff must still belong to the same
runtime, session, leaf and run when Pi accepts it. A failed or revoked handoff closes its own listener. The TUI command
starts its own gallery; it does not reuse a tool-created URL. Pi does not show the private loopback URL in
notifications, return it in model tool results or write it to the session.

Embedded hosts can supply the same [launcher][viewer] for the native gallery. Trusted callers of the authoring runtime's
`open` still receive the private URL directly, including when the requested launch fails. Treat that URL as private:
possession grants access to the live gallery.

The gallery reads the current checked catalogue on every navigation. Search uses the same title, description and checked
static text matching against current published heads as `/artefacts list`, with the same work limits. It does not
execute authored scripts or display authored HTML. Ordinary links page through results and open the matching artefact's
metadata and published version history. Blank catalogue titles appear as **Untitled artefact** in results and details.
Details show the artefact ID, origin session and workspace, published head and version count. Each version shows its
number, title, description, UTC timestamp, file count, version digest and library bundle digest. The summary and version
page come from the same checked inventory. This metadata does not verify the version payload. Back to results uses the
same scope, query and catalogue page; if a continuation becomes stale, start again from the first page.

Opening and browsing do not create registry entries or change a binding. An open gallery retains no version pin between
requests. Checked text search can temporarily pin a published head and its library bundle while verifying the payload.
Once accepted, the URL belongs to the opening client and branch. Ordinary leaf appends and compaction do not revoke it;
client disposal, branch replacement and runtime shutdown do. Pending reads are discarded on revocation. Reopen the
gallery from the current session context after a transition that revoked the URL.

## Check a published version

Ask Pi to check the exact version after publishing a change. The `artefact` tool accepts
`{ "action": "check", "ref": { "artefactId": "...", "version": 1 } }`. An optional `scroll` sets the vertical offset in
CSS pixels. Use a non-negative integer. The check runs the document in a fresh headless Chromium context for each
combination of light or dark mode and desktop (1280×800) or phone (390×844) layout. Install the matching managed browser
with `pnpm exec playwright-core install chromium` in the package directory. Normal viewing requires no installation.

The report gives Pi local paths to the four screenshots, their sizes and SHA-256 digests, and the greater document
height at each width. Pi can read these files until the session closes. The report includes at most 50 diagnostics of
1024 UTF-8 bytes each and counts omitted messages. It reports overflow, failed loads, console warnings and errors.
Console diagnostics give source positions without copying arbitrary messages into the conversation.

A complete report can still include errors in the document. An incomplete report includes the available measurements and
screenshots. If Chromium cannot launch or the check exceeds two minutes, Pi receives an explanation. No check can use
the private review controls or load comments.

## Exact-version preview

When Pi is idle, type `/artefacts open` in the terminal. Use the arrow keys and Enter to choose a published artefact on
the current branch. Each row shows the title, version and last eight characters of the binding ID. Use **Next page** or
**Previous page** to browse five bindings at a time. Press Escape to cancel. Pi opens the selected version in your usual
browser. The command keeps the viewer URL out of the conversation.

Choose **Follow** to watch the selected artefact as Pi publishes revisions or switches versions. The read-only preview
checks for changes every two seconds while visible. It keeps the passage near the top of the screen in view when the
passage is unique. Otherwise it preserves your relative position. If an update fails, the last working version stays
visible while the viewer retries. Scripts stay off. Press Escape or choose **Return to version** to go back to the
original page. Comments and drafts stay with that version. Follow is available when you open a branch selection.

**Preview** and **Exact source** leave authored scripts off. Choose **Run** to open **Interactive preview**. Each run
starts afresh from the published `index.html`, even if you are reading another file or comparing earlier source. The
viewer uses the local assets and offline libraries from that version. To run a later publication, open the new version
in Pi. Choose **Close** to discard the interactive state and return to the viewer. When **Close** has focus, Enter or
Escape closes the preview. Inside the artefact, scripts can handle keystrokes, including Escape. Use Shift+Tab to move
back through the controls to **Close**. Use the limited preview for annotations. For an artefact with [local
documents][local-documents], **Run with data** requests separate approval in Pi.

The viewer adjusts fragment links in the published HTML and SVG to scroll within the running document. If a script
creates a link, use `link.href = new URL("#details", location.href).href`. Assigning `"#details"` directly resolves the
link against the outer page and can discard the current run.

**Run** needs JavaScript and a browser that enforces [Connection-Allowlist] and reports the active rules to the page. We
tested Chromium 158. The viewer checks the report before loading the artefact. If you see **Scripts remain off**, close
the interactive preview to inspect the source or use **Preview** when available.

Expand **Run unavailable** to see why the viewer could not prepare the document, for example if a library marker is
invalid. **HTML diagnostics** lists up to 50 parser messages for `index.html`, with line and column numbers when
available and a count of omitted messages. These messages do not cover JavaScript errors at runtime.

[local-documents]: #private-application-data
[Connection-Allowlist]: https://developer.chrome.com/blog/connection-allowlist-announcement

When the limited preview is available, choose **Whole artefact** to comment on the version. If the preview has
selectable elements, choose **Pick element** to pin a comment to a point. Open disclosures before picking and scroll the
preview to reach offscreen targets. Click or tap an element, or use Tab to move and Enter to select. Escape cancels
picking without discarding comment text. The composer shows the published title, version and selected target. Add is
unavailable while picking; choosing a target keeps any text already entered. Switching modes or reloading the preview
frame clears an unsubmitted element pin but keeps the comment text. Choose **Pick element** again before adding that
comment.

To quote a passage, select text in the preview and choose **Comment on selection**. The selection can span paragraphs
and formatting changes. Open collapsed sections before selecting across them. Check the quotation above the editor
before adding your comment. The quotation stays selected if you switch to source or reload the preview frame. Choose
**Locate text** in **Comments** to reopen any collapsed sections and highlight the passage in the original version.

Expand **Comments** to read local comments. Each pin on the selected version has its own **Locate** button, which brings
the saved point into view and focuses its marker when visible. Overlapping markers form one marker showing the number of
comments in that group. Activate a marker to open its comment or show the corresponding group in **Comments**. Grouping
does not change saved points.

To change an unsent comment on the selected version, choose **Edit comment** and then **Save changes**. The target stays
the same. Choose **Delete comment** to review the text before confirming deletion. Press Escape to cancel before saving
or deleting. Neither action changes the separate draft in the composer.

If the viewer cannot confirm a change, choose **Retry save** or **Retry deletion** to check the same request. **Stop
waiting** interrupts the request in this tab. The change may already have been saved. You can still retry the same
request. If you choose **Close review**, copy any text you need first, then pair again to check **Comments**. If another
tab changed the list, copy your edit before choosing **Refresh comments**.

To share feedback, select comments on the current page and choose **Send selected**. Check the version and the list of
comments, then choose **Send**. Pi adds the comments and their targets to the paired conversation. Sending ends the
pairing and does not start a model turn. Your draft and unselected comments stay private.

Pair again to see which comments Pi saved. You can no longer edit or delete comments marked **Sent**. If the browser
could not confirm delivery, choose **Check delivery**. If Pi confirms that the message is missing from the conversation
and the saved session, the comments become private and editable again. Select them again to send them. If Pi cannot
verify the result, the comments stay pending. Pi never sends a comment automatically during a delivery check.

To read an answer, choose **Replies** beside a sent comment. The viewer shows the newest replies first. Choose **Older
replies** to continue or **Newest replies** to refresh. Press Escape to return to the comment. Pi can answer using the
`answer` action of the `artefact` tool on the branch that received the comment. If you want both a reply and a revision,
ask Pi to reply first. Publishing or checking out another version prevents further replies to that batch.

In the limited preview, expand **Earlier comments** inside **Comments** to read comments on earlier versions of this
artefact. Choose **View original** to open a read-only preview. The preview highlights the original element or quoted
passage and opens any enclosing disclosures. For a whole-artefact comment, the viewer shows the source of `index.html`
if it cannot render the original. If the file contains binary data or invalid UTF-8, the viewer explains why it cannot
show the source. Choose **Return to version** to resume the current preview with your draft and reading position intact.

For a quoted passage, **Locate text** highlights the matching passage in the current version. If several passages match,
choose **Review matches**. Use **Previous match** and **Next match** or the left and right arrow keys to compare the
highlighted passages. Choose **Confirm placement** to save the selection or press Escape to cancel.

If the text is missing or the suggestions are wrong, choose **Choose passage**. Select text in the preview, choose **Use
selection** and check the highlighted passage before confirming. The change applies only to the displayed version.
**View original** still shows the original quotation.

When a single element matches the original evidence, the preview shows a marker and **Locate** takes you to that
element. If several elements match or the evidence conflicts, choose **Review matches**. The viewer dims the rest of the
page and numbers the candidates. Click a candidate or use the left and right arrow keys to compare matches. Choose
**Confirm placement** to save the selection or press Escape to cancel.

Choose **Place pin** if the original element has gone, **Move pin** to adjust a marker, or **Pick another element** if
the suggestions are wrong. Pick the element and confirm. The new position applies only to the displayed version. The
original pin and any unfinished comment stay unchanged. If the viewer cannot verify a save, choose **Newest earlier
comments** to check the saved position before trying again.

Collapsing **Earlier comments** removes only the earlier markers. **More earlier comments** continues to the next part,
even if this part is empty. At the end, the same button becomes **Newest earlier comments**. The selected version's
composer remains independent. **Earlier comments** is not available in exact source. If the rendition is unavailable,
**Comment** still opens the whole-artefact composer in exact source. An open by version reference alone is read-only
because it does not select a binding.

On first use, enter the browser's pairing code in Pi and continue in the same tab. The viewer saves your draft,
including the selected text or element, as you type. Wait for **Draft saved privately** before reloading. Reopen the
same binding and version at the original conversation point and pair again to resume. Clearing the editor leaves the
saved draft intact. Choose **Discard draft** to remove it.

If the conversation has moved on, open **Whole artefact** and choose **Find earlier draft**. The viewer checks the
current branch for the most recent draft of that version and binding. Choose **Copy draft here** to save a copy at the
current point or **Dismiss earlier draft** to leave both points unchanged. The viewer offers this search only before you
save, discard or add a draft at the current point. A discard or an Add that used the draft also ends the search at that
point on the branch.

Pi hides some entries in its conversation tree. When Pi cannot reopen the current point, the viewer warns you that draft
text stays in the tab. Reloading loses unsaved text. You can still choose **Add comment** to keep a local comment.

If another tab changes the draft, compare the saved version with your edits. Choose **Use saved draft** to replace the
editor contents or **Keep my edits** to save the text and target in this tab. If Pi cannot confirm a save, choose
**Retry draft** to check the same change. If you select a passage before pairing and the saved draft refers to another
target, choose **Use selected text** to move the draft or **Use saved draft** to keep the original target.

**Add comment** saves the comment locally and removes the corresponding draft in the same transaction. No feedback goes
to the model. **Close review** ends the paired review and leaves the preview open.

The viewer keeps each pending Add in memory without allowing its text or target to change. When session storage is
available, it also keeps the attempt there until Pi confirms the result or the user chooses a new submission. The record
includes no pairing credentials. Without session storage, saving and exact retry still work in the open tab. If a save
is unverified, the viewer warns when a reload would lose the attempt. After a reload with a retained attempt, choose
**Whole artefact** (or **Comment** if there is no rendition) to reopen the original composer, pair again and retry the
same Add. Pi can recover a committed result from the checked journal after in-memory retry state expires. If Pi cannot
verify the original attempt, check **Comments** before choosing **Use a new submission**.

The Pi package and embedded hosts using `registerNativePiAuthoring` expose the `artefact` tool action `open` with
`viewer: "static"` and a `binding` or exact `version` target. A binding selects its checked published version, not the
global head or a dirty draft. Admission captures the current session, branch and runtime generation synchronously and
rechecks after startup; a changed binding generation cannot receive the earlier selection's URL. Opening creates no
operation ID or registry entry. The tool does not expose locked Chromium viewers, arbitrary paths or last-good
selection. Unlike gallery opens, exact-version opens still return the preview URL in tool results, which Pi can pass to
the model and persist in the session.

The native runtime retains the exact version and its library bundle with an `ActiveUses` pin from before the checked
read until listener closure drains. Client disposal, branch replacement and runtime shutdown revoke owned viewers;
shutdown drains startup and listener work before releasing the runtime lease. Caller cancellation affects pending
startup only, not a successfully returned viewer. If a listener starts after cancellation or revocation, the runtime
closes it without returning a URL.

To release a preview or gallery, run `/artefacts close` in the Pi TUI. Match the port in the browser address bar to the
entry in the list. Pi shows ten viewers per page. Choose **Close viewer** to revoke the URL for every tab that uses it.
Save or copy unfinished comments first. **Keep open** cancels the request. Closing a browser tab or choosing **Close
review** leaves the viewer available for other tabs.

Omitting `launch` or setting it to `false` does not invoke an opener. With `launch: true`, the standalone Pi package
uses `/usr/bin/open -u` on macOS or `gio open` on Linux with GIO and a working desktop URL handler. On Linux, absolute
`PATH` directories supplied by the Pi host outside the workspace are trusted. Lookup ignores empty and relative entries,
workspace paths and symlink aliases into the workspace. It invokes the first eligible `gio` by absolute path and passes
only the verified `PATH` directories up to that match. On macOS, the helper gets a fixed system `PATH`. Both helpers
start in `/` and receive only `PATH` and selected desktop session variables. There is no shell, `xdg-open` fallback or
opener setting. `opened` means the helper exited successfully, not that a browser is ready or has loaded the page. The
package does not own the desktop browser.

Embedded hosts using `registerNativePiAuthoring` have no default opener. Supply
`composition.staticPreview.prepareLaunch(signal)` to use the native viewers with your own opener. Resolve the desktop
helper during preparation and return a function that sends the URL synchronously. Preparation can return a promise. Pi
checks admission before calling the function. For `/artefacts open`, Pi also checks the selected binding under the
publication lock and releases the lock before waiting for `completion`.

```ts
async function prepareLaunch(signal) {
  const helper = await findHelper(signal);
  return (url, requireCurrent) => {
    requireCurrent();
    return { completion: helper.send(url, signal) };
  };
}
```

If setup can change the session synchronously, call `requireCurrent()` again immediately before sending the URL. If the
check throws, propagate the error. The `completion` promise resolves when the opener succeeds and rejects on failure.

The package sends the private URL to its launch bootstrap through a pipe, not through Node's spawn arguments or
environment. The bootstrap directly executes the selected helper with the URL as a command-line argument, which may be
visible to local process inspection or system auditing. Omit `launch` to avoid passing the URL to the helper.

Startup cancellation or a five-second handoff deadline stops the runtime waiting for the opener, even if an embedded
callback ignores the abort signal. The standalone package stops observing its helper without signalling it or the
browser. When Node's `child_process` debug logging is enabled, the standalone package does not pass the private URL to a
helper. This refusal, unsupported systems, unavailable helpers, failed handoffs and timeouts report `failed` and leave
the original inert URL usable. Startup cancellation still drains owned viewer work without returning a receipt.

`startNodeInertPreview` in `src/server/node-inert-preview.ts` remains the lower-level starter. It takes an exact
`VersionRef` and a narrow checked published reader. Earlier source is not exposed unless the caller also supplies a
predecessor from the publication history and an admitted reader for its entry file. The following adapter checks each
read but does not itself retain the version after startup; direct callers must own the pin and listener lifetime as the
native runtime does:

```ts
import { startNodeInertPreview } from "./src/server/node-inert-preview.ts";
import { PublishedReads } from "./src/storage/published-reads.ts";

const preview = await startNodeInertPreview(ref, {
  readPublished: (input) => root.run((scope) => new PublishedReads(root).read(input, scope)),
});
// Present preview.url privately to the caller. No browser is launched automatically.
// Close the preview when its owner shuts down.
await preview.close();
```

The reader must verify the publication receipt and snapshot bytes. Drafts, selected-head substitution and arbitrary file
reads are not valid adapters. The consumer requests one complete snapshot with an explicit 16 MiB byte limit, checking
the complete immutable version metadata under the existing 200-file/16 MiB limits. Each member must match its exact
metadata, byte length and digest. A different version, invalid metadata, truncation, missing or duplicate members and
shared byte buffers fail closed before listening. The concrete `PublishedReads` adapter verifies the entire opening
version and library bundle during startup, including unsupported members. The consumer detaches and checks all bytes
before transforming the same snapshot. File selection within that version requires no further storage reads.

The default URL still shows `index.html`. A labelled file navigation list uses ordinary keyboard-accessible links and
marks the current file. Text HTML, CSS, JavaScript, Markdown, plain text, JSON and SVG members display only escaped
source, including literal entities and carriage returns. Unsupported media types and binary/invalid UTF-8 text have an
explicit unavailable message. The source view never executes published code. The example above provides only
`readPublished`. The native viewer also supplies `readLibraries` and `startInteractivePreview` to enable **Run**.

Choose **Exact source** to inspect a file or **Preview** to see a limited rendition of `index.html`. Expand **Scripts
off** to read about the limitations. The preview uses the static HTML export transform on the checked snapshot. It
retains supported semantic content, inline styles and re-encoded local PNGs. It omits authored scripts, forms, form
controls, active links and external resources. The read-only rendition lists individual warnings. The review preview
shows the general limitations. If the transform refuses the document, the viewer explains why and still offers exact
source and file selection. Corrupt reads fail before the viewer opens. The viewer never substitutes an earlier version.

Choose **Export** and then **Download static HTML** to save a self-contained copy of the version that opened the viewer.
The link shows the version number. The download uses the published `index.html`, even when you are inspecting another
file. It excludes review comments, application data and changes made during a run. Charts that depend on scripts may be
missing. The viewer prepares the download from the same checked files as the preview. If it cannot create the static
document, **Export** explains why.

**Download PNG** and **Download PDF** use the same static document. Both options open folded sections and wrap long
lines of code. Pi runs a separate headless Chromium process with scripts and network access disabled. If Chromium is
unavailable, you can still download static HTML.

The PNG includes the full page in light mode at a viewport of 1280 × 800. Pi limits the image to 33,554,432 pixels
because the uncompressed pixels alone require 128 MiB at that size. Choose PDF for longer documents. The PDF uses A4
pages. If the content exceeds the printable width, use PNG or static HTML.

**Download interactive HTML** saves a separate file with the published scripts. Open the file directly in a browser. The
file asks you to choose **Run** each time. **Close** stops the scripts and discards their changes. The file has weaker
isolation than the Pi viewer because a local file cannot enforce the same network policy. Run only scripts that you
trust, preferably offline. The file excludes comments and app data.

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

For native opens by exact `version`, the runtime selects the greatest published version number below the opening version
from the checked publication history. The lookup skips uncommitted reservations. The earlier-source control is absent if
no predecessor exists or the viewer was opened by `binding`. With JavaScript, a button reads earlier source inline.
Without JavaScript, an ordinary link opens the earlier entry as escaped source on a separate page with no rendition.
Both controls request only the earlier `index.html` on demand. The read checks current branch admission, pins the
earlier publication during the read and verifies its snapshot before returning escaped source. A failed read reports
that the source is unavailable without substituting another version.

Inline comparison uses the same source region and does not change the URL, history, selected file link or rendition.
Returning to the opening version restores its selected file and reading position. File navigation, including Back and
Forward, supersedes earlier-source reads. If an opening-version file cannot be loaded inline, including when returning
from earlier source, the comparison viewer keeps the displayed source and offers an ordinary link for each unresolved
file. A successful inline retry clears only its own recovery link. After a failed Back or Forward, comparison is
unavailable while the URL selects a different file from the viewer's retained selection. Returning to the displayed file
dismisses only the failed selection. A reviewable viewer keeps its current page on an inline file-load failure. If Back
or Forward fails, **Retry source selection** fetches the file at the current URL without discarding comment state. Other
enhanced viewers without an earlier-source control open the requested page automatically when an inline load fails.
Loading earlier source does not switch modes or create or replace the inert frame.

The source view colours basic tokens in HTML, SVG, CSS, JavaScript and JSON. It uses the file's media type, does not
highlight embedded languages and treats template strings as single tokens. Markdown and plain text remain uncoloured.

Highlighting has per-file and per-publication limits on scanned text, token spans and added markup. Files that exceed
those limits display the complete escaped source without colours. The DOM text preserves the decoded source, including
BOM, CRLF, lone CR and literal entity spellings. A native clipboard may convert newlines.

The single source region remembers each file's vertical and horizontal reading position while this viewer document is
open. A fixed trusted controller progressively enhances the same file links, retaining keyboard focus and using the
canonical URLs for Back/Forward. Re-selecting or retrying the file at the current URL does not add history, even if the
URL has a fragment. Back/Forward restores the latest remembered position for that file, not a separate position per
history entry. Without JavaScript the same links load a complete selected-file page. Modified clicks retain ordinary
browser behaviour. Superseded loads cannot replace the latest selection.

Source is unwrapped by default, with typography sized relative to the browser's root font size. The viewer anchors the
reading position to a character in the immutable source with a vertical pixel offset and remembers the horizontal
scroll. If the anchor cannot be measured or restored at that offset, the viewer restores the saved proportion of
vertical scroll. Both axes are clamped to the available scroll range. Memory is bounded by the opening file inventory
and the optional earlier entry and belongs only to this open document. Switching to the limited preview preserves the
source position; returning to that preview retains the same isolated frame and its browser-owned reading position. File
selection returns to source. **Follow** restores the reading position between selected versions, including inside a
collapsed section when the viewer can identify the passage. Closing **Run** discards its interactive state.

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
`base-uri 'none'` and `form-action 'none'`. Frame ancestors are restricted to the exact viewer origin; the viewer itself
cannot be framed. The read-only preview of a fixed version uses empty iframe and CSP sandboxes and is script-free,
including on direct navigation. Static HTML exports are also script-free. **Follow** allows only a fixed script to read
and restore the scroll position and to report Escape from its opaque frame. The viewer checks the script hash through
CSP.

The reviewable rendition admits only one fixed build-owned bridge by exact CSP SHA-256 hash. Its iframe and CSP
sandboxes allow scripts but not same-origin access, so the frame remains opaque. The bridge is inactive on direct
navigation. In the frame it exchanges selection and geometry messages with the trusted shell; it has no host API,
pairing credentials or comment submission authority. Authored scripts, network, forms, popups and navigation remain
unavailable in the reviewable rendition.

When the viewer prepares **Run**, a second loopback listener serves the rendered document, published non-HTML assets and
requested libraries under a separate random URL. The interactive frame has no review controls. For **Run with data**,
the viewer sends document requests on behalf of the approved frame and keeps the grant token in the viewer. Closing the
interactive preview removes the frame. Use `/artefacts close` to revoke the URLs. Pi cannot close pages that are already
loaded in your browser.

Closing the viewer drains its listeners and destroys incomplete and keep-alive sockets. Startup failure closes any
listener already created. The caller owns teardown, which cancels and drains any outstanding earlier source read. The
opening version's source and rendition do not require continued storage access.

Unit tests use injected readers/listeners, real loopback tests independently exercise route rejection and incomplete
socket teardown, and Playwright checks canonical history, remembered positions, asynchronous selection, keyboard focus,
no-script links, unavailable-file messages, exact escaped source, fixed token structure and listener closure.
Interactive tests cover a local script with pinned D3 and the fallback when the connection policy is absent.

## Licence

[MIT][licence].

[licence]: ./LICENSE
