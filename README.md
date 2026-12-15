# pi-artefacts

A Pi extension for local HTML artefacts.

The project includes typed contracts, local storage, native Pi authoring, bounded HTML rendering, a read-only browser
gallery and private inert source preview. The Pi package resource `src/extension.ts` registers the `artefact` authoring
tool and `/artefacts` command through Pi 1.10.0. The package does not provide active browser preview.

## Pi package authoring

Load the package directory through Pi's package resource loader. When loading from a source checkout, install the locked
dependencies and run `pnpm build` first. That build generates the gallery stylesheet and offline assets. The packed
package already includes those files. The extension uses the host's public SDK and the package's production
dependencies. `/artefacts config` displays storage settings in TUI, JSON or RPC mode; plain print mode is not supported
by that command.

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

Empty or whitespace-only queries remain metadata-only. Nonempty queries check every scope-eligible published head, even
if its metadata matches. A bounded in-memory LRU saves parsing but never replaces a fresh checked published read;
missing or corrupt payloads or library bundles fail the entire search. It creates no persistent index or retention
authority. Search snapshots checked inventory under the common operations fence, releases that fence for sequential
content reads, then rechecks the full authoritative inventory generation before returning. Concurrent persisted changes
invalidate the search; cache eviction does not invalidate a cursor.

This bounded slice is not an incremental large-store search engine. Each request allows 256 eligible artefacts, at most
64 heads, a 4 MiB detached snapshot, 8 MiB total extracted text and a 4 MiB result. It reserves at most 1 GiB for the
heads' declared authored file bytes and 22 MiB per head for the maximum library bundle tree and six reads of its sealed
descriptor at the descriptor byte limit. The effective head count can be lower. This reservation does not cover
namespace scans or other checked storage records. Reads verify whole sealed payload trees, including supporting files.
Each HTML input is limited to 256 KiB, 10,000 parser allocations and depth 128, with at most 256 KiB extracted text.
Parsing is a bounded synchronous section; cancellation is checked around reads/parsing and before return, but cannot
interrupt that section. The cache contains at most 64 entries and 2 MiB (UTF-8 keys/text, excluding runtime object
overhead). Over-budget work fails as unavailable rather than returning a partial page; narrow the origin scope or clear
the query. There is no background rebuild, persistent index, snippet output or cleanup operation.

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

`versionCount` counts every manifest-listed version in the selected creation scope, including historical versions.
`declaredPayloadBytes` sums the logical file sizes declared in checked manifests. Published copies count separately even
when their hashes match. Reference attachments do not change the source artefact's provenance. Unpublished artefacts
contribute no published versions or published payload bytes.

`checkedLibraryBundleBytes` sums the file bytes in distinct sealed library bundles referenced by those versions. Each
bundle counts once per report, regardless of the number of versions or artefacts that reference it. Unreferenced bundles
are not measured. Shared bundles can contribute to multiple scope totals; do not add those totals together.

`checkedOperationJournalBytes` sums the logical on-disk bytes of checked canonical operation JSON records, including
reservations. It does not count captures, temporary siblings or other metadata. Session scope uses each record's
original operation session. Workspace scope uses the linked artefact's checked birth workspace, from its published
manifest or committed creation record. For example, a later publication made from workspace B on an artefact born in
workspace A counts for A, not B. A capture cleanup intent uses the birth workspace of its checked committed draft-source
COPY destination, not that of the source draft. This does not infer the operation's original workspace. Usage requires
cleanup journals to specify the exact active store root and allows only one cleanup journal per target, even if the COPY
journal is absent. Global scope counts every checked canonical record and reports `unassignedOperationJournalBytes` as
the subset with no checked artefact provenance (for example, a creation reservation without a committed artefact or a
cleanup intent whose target journal is absent). The unassigned field is zero outside global scope. Unreadable, corrupt
or contradictory evidence fails the report; it is not treated as unassigned.

`checkedAppDataStateBytes` sums the exact logical bytes of checked canonical application data JSON, including operation
receipts even after the last document is deleted. It counts each artefact's state once using the session and workspace
of its checked headed manifest, not a current binding or later publisher. Backups and their stages do not contribute to
this total. The command reports only the aggregate; it neither exposes application data nor grants access to it.

TUI mode shows the totals and exclusions. JSON and RPC modes send one `pi-artefacts:published-content-usage` custom
message with `triggerTurn: false`. On success, its `details` and JSON `content` specify `schemaVersion: 1`, `ok: true`,
`action: "published-content-usage"` and `value`. The value includes `label: "Artefact content usage"`, `scope`,
`origin: { sessionId, workspaceId }` and the measurements above. `origin` identifies the caller's context. Global scope
includes all origins in the active store. Plain print mode is unsupported.

The draft scan checks up to 128 draft records across the store, even for a narrower scope, because unreadable identity
cannot be attributed. It checks matching file trees with up to 4,096 entries and 32 directory levels per draft and up to
8,192 entries across matching drafts. It checks membership, identity and file sizes under one draft lock at a time
without reading draft file contents. The scan compares PUBLISH and captured draft COPY source owners with committed
CREATE, COPY, CHECKOUT or reference ATTACH evidence and with installed draft metadata for the exact draft ID. An absent
draft alone is not a contradiction. Draft evidence does not assign journal bytes. Outside editors do not take draft
locks, and detected changes fail the report.

The command reads the published inventory and canonical journal bytes together under the operations fence. It uses the
existing namespace limits of 4,096 entries and 1 MiB per operation record by default. For artefacts with PUBLISH
journals, it checks permanent allocations once per artefact, using the allocation reader's limits of 4,096 entries and 8
KiB per claim. The report also caps allocation inspection at 4,096 entries across artefacts (or the operation entry
limit when lower), including claims without journals and temporary staging files, even for narrower scopes. Application
data discovery admits up to 4,096 directory entries, including scratch and unrelated names, and up to 128 canonical
states across all origins. Each state is at most 256 KiB, plus up to 234 bytes for a first retirement with no live
incarnation. Each discovered state needs a checked headed manifest and an existing application data lock, including
outside a narrower scope. Only canonical state contributes bytes. The scan creates no state or locks and leaves scratch
untouched. Discovery checks the directory pathname before and after enumeration. Supported writers do not replace the
app-data directory, and the scan does not authenticate the enumeration handle. State reads, draft scans and bundle scans
run after releasing the operations fence, so the report is not an atomic snapshot across phases. Each request checks up
to 32 distinct sealed library bundles with up to 200 files and 16 MiB of file bytes per bundle, plus their bounded
descriptors. Missing, corrupt or over-budget evidence fails the whole report. Cancellation discards the result. The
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

The hook checks formatting and Markdown for documentation changes. Code changes also run the build, both type checks,
lint and relevant tests. Vitest follows static imports. Explicit rules select browser, native and package tests for
changes to generated assets, platform code and distribution files. Deletions, renames and unrecognised inputs run all
suites. Install Chromium before making changes that require browser tests.

`pnpm check` runs typechecking, type-aware linting, Markdown linting, formatting checks, unit tests and integration
tests. Run `pnpm test:package` to check the installed package and `pnpm test:browser` for the full browser suite.
`pnpm format` formats project files.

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
pending publications and active uses, not only current heads. Renderer and browser wiring remain separate work. No
renderer assets, library versions or resource catalogue are supplied by this primitive.

## Durable retained references

`RetainedReferences` in `src/storage/retained-references.ts` takes the store's existing lifetime admission. Its
`run(admission, callback)` owns the stable native `locks/references.lock` fence. Acquire operation, reference fence,
binding and artefact locks in that order, omitting unused locks. Fence methods are sequential and callback-scoped;
callback and registered I/O drain before release. Do not re-enter lifetime admission or reacquire an already-acquired
fence or artefact lock.

The checked `references/ledger.json` snapshot is additive: `history`, `draft`, `operation`, `feedback` and `last-good`
owners retain version and bundle dependencies. Draft records protect published source versions, not draft directories.
Last-good owners identify a stable viewer promotion; a binding ID is optional for direct-version viewers. Identical
record evidence replays; conflicting identity reuse fails. There is no expiry, general release or inferred loss of
protection when histories are unavailable. Inspection reports history coverage as unknown. Receipts report the current
snapshot revision and contain detached data.

`retainPublished({ id, owner, ref })` checks the actual manifest member, publication operation, permanent claim,
installed envelope metadata and local bundle seal. It derives the bundle from that member, including non-head versions.
These bounded metadata checks use the existing default manifest, file and bundle budgets; they do not verify payload
content or grant a published-read capability. Full content verification stays outside common commit locks.

`retainPendingPublication({ id, operation, ref, inventoryDigest, libraryBundleId })` checks the actual permanent claim
without relocking it. Call it inside a fence-owned allocator callback, before bundle ensure or version installation.
Release the fence and artefact locks before those content operations. Pending evidence protects uninstalled content
conservatively after failure or restart; it never establishes publication.

`tombstoneUnretained(ref)` installs permanent version-only tombstones under the same fence. Manifest membership, durable
records, active-use pins and pending publication protection block it. Tombstones reject later retention. Unknown target
metadata fails closed. There is no physical deletion, library tombstone, force bypass, cleanup confirmation or operation
retirement here.

Defaults per snapshot are 4096 records, 8 MiB of UTF-8 JSON and 64 namespace entries, configurable through the
constructor. Replacements reserve a sibling temporary-file slot even for existing snapshots. An empty namespace needs
one entry for its first snapshot; replacing an existing snapshot needs two simultaneous entries. Recognised leftovers
are preserved, while unknown entries and partial snapshots block mutation. Atomic rename commits a snapshot;
cancellation after rename does not conceal it. No fsync, power-loss or privileged-tamper guarantee is claimed.

## Lease-owned active uses

`ActiveUses` in `src/storage/active-uses.ts` protects an exact published version and its manifest-derived bundle
dependency, including non-head versions. It uses a separate private `active-uses/pins.json` snapshot, not a sixth
durable reference kind. Each record includes the checked storage identity, a stable unique pin ID and the raw runtime
process-instance nonce, not a public feedback lease ID. It also records the original lease device/inode as checked
decimal strings, preserving native integer precision. Native acquisition captures that identity from the descriptor that
actually acquired the lock; RuntimeLease retains a detached immutable copy. Pin acquisition compares the current
pathname with that original evidence and rejects replacement, including replacement before the first pin. Custom lock
providers must supply the native `ownedFileIdentity` capability for pins; absent evidence never falls back to pathname
inspection. Legacy providers remain usable for generic root admissions.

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

`use` registers the whole acquire/use/release lifecycle once with the incoming admission. Acquisition checks manifest
membership, publication operation, permanent claim, installed envelope and bundle metadata under the same native
`references.lock` fence as tombstones. It releases that fence before calling the bulk read/render/export callback.
Metadata admission does not hash payloads or implement a reader, renderer or exporter. The callback promise and any
registered child work drain before pin removal; removal also drains before the runtime lease can close. Cancellation
does not skip removal. Uncommitted cleanup failure preserves pin evidence; failures preserve actual error causes.

For storage protocol integration, `prepare(ref)` creates a private-branded runtime/store-bound capability, and
`fenced(admission, callback)` exposes sequential scoped `acquire`, `release`, `inspect`, `reap` and `assertUnpinned`
methods. Exact acquisition and release replay without consuming capacity. Capabilities cannot be reconstructed from
detached inspection records; release checks the entire original record and removes only that pin. Low-level callers must
keep their lifetime admission active through use and release. Do not reacquire the fence or enter lifetime admission
from a closing callback. Deletion guards authorise only the remainder of that same native fence acquisition, never later
deletion. The unretained-tombstone path checks this guard in addition to its existing publication and durable-reference
protection; referenced cleanup remains unimplemented.

Reaping removes only ephemeral records whose existing owner lock is acquired through an independently opened descriptor
using `probeExistingRuntimeLease`. A missing lease is not free evidence. The native probe checks the recorded
device/inode against its actual independently opened descriptor before attempting the lock. Pathname checks before and
after the probe supply additional conservative evidence. Copied files, replacement descriptors and conflicting inode
evidence for one nonce cannot authorise reaping; a mismatch accompanied by a close failure still reports the actual
failure. Missing, unknown, copied or corrupt evidence is preserved; probe and close failures fail closed. Strict free
evidence is point-in-time, not permanent ownership: inspection, probes and atomic removal share the reference fence, and
every new runtime uses a fresh nonce. No PID, age, heartbeat or timeout establishes owner death. Paused processes retain
their native locks. Production never unlinks or replaces native lock files, and reaping never mutates durable history.

Pin snapshot defaults are 4096 records, 8 MiB of UTF-8 JSON and 64 namespace entries, configurable with
`ActiveUseOptions.limits`. Cooperating readers also have explicit budgets: `ActiveUseOptions.tombstoneLimits` applies to
permanent tombstone inspection, and the fourth RetainedReferences constructor argument accepts `activeUseLimits` for pin
inspection. Configure producer and reader budgets together; no reader infers larger bounds from disk. Defaults and
earlier constructor calls remain supported.

```ts
const pins = { records: 4097, snapshotBytes: 9_437_184, namespaceEntries: 66 };
const durable = { ...pins };
const active = new ActiveUses(root, { limits: pins, tombstoneLimits: durable });
const references = new RetainedReferences(root, durable, undefined, { activeUseLimits: pins });
```

Exceeding an explicitly configured cooperating budget still fails closed. The same conservative namespace and
one-sibling-temp rules apply as for durable snapshots. Overflow never prunes pins. Reaping must commit its atomic
replacement before deletion inspection can observe an unpinned version. These primitives provide process-crash
consistency, not power-loss durability or protection against privileged local tampering.

## Publication operation inspection

`Publications` in `src/storage/publications.ts` commits complete-file and associated-draft publications with a native
operation lock, a permanent version allocation, sealed content, head CAS and a pending successor binding. The manifest
replacement is the content commit point. One operation record retains the original admission, explicit `base_version`
assertion, allocated result and optional checked registry outcome; manifests retain content facts and the scoped
operation/digest/ref. No second receipt store is used.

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
constructed only from a validated registry outcome. The current invocation retains that outcome if journal replacement
fails; later inspection reads the stored journal state. Normal publish replays keep the original core. Explicit
reconciliation can complete interrupted records and advance registry outcomes through an optional synchronous
`PublicationGate.record` protocol. That protocol must freshly check the original ancestry/session and complete expected
successor binding, including feedback routing, immediately before recording; inspection alone grants no branch
authority. The opt-in `PiPublicationRegistryAppend` provides a Pi append adapter, not automatic lifecycle or wiring;
lifecycle ownership, authority projection and production wiring remain the caller's responsibility. Recorded means
checked session-managed recording, not session-file flush.

Admitted publications durably fail on head-CAS conflict (`conflict`) or irrecoverably missing, corrupt or mismatching
captures after the capture checkpoint (`source_changed`). The same operation record stores the serialised failure
result. Initial calls preserve their actual typed errors and causes; later publish replays throw
`PublicationFailedError` containing the stored failure DTO. Inspection and `status: "failed"` listing return that same
outcome without caller input or current branch authority. Manifest membership is checked first: an actual commit always
wins over failure, cancellation or completion interruption. A failed outcome write preserves primary/secondary errors
and does not claim durability.

Transient I/O, cancellation, temporary branch/runtime/generation ineligibility and configurable capacity leave admitted
operations pending. Capture inspection preserves actual typed errors and causes; wrapped I/O remains transient, and
secondary close failures do not replace primary semantics. Reconciliation reopens the recorded capture and verified
local bundle, retains their dependencies and resumes envelope installation and the same final CAS/synchronous binding
gate used by publish. Installed envelopes are verified and reused; recognised incomplete installations resume, while
unknown partial roots remain preserved and fail closed. The original stored global base assertion is independent of
historical branch selection. No original caller files are needed for this sealed-work recovery, including after restart.
Unstarted complete-file captures and genuinely unavailable library payload remain pending. Interrupted uncaptured draft
retries fail with `source_changed`; they never recollect editable content. Library reconstruction is not implemented.
Original pending references remain conservatively retained even after a result; retirement and cleanup are not
implemented.

The common native `locks/operations.lock` fence serialises namespace admission and record replacement, not content
capture. It reserves the authoritative record before any per-ID operation lock is created. A new draft reservation
acquires its first collector's operation lock under that fence; existing operations wait for their lock only after
releasing the fence. Collection and staging run outside the namespace fence. Missing queries also precheck under the
common fence before per-ID acquisition. Schema, pre-admission authority and namespace-capacity rejection do not
accumulate per-ID locks. Defaults are 4096 namespace entries and 1 MiB per record. Every operation reserves
record/capture slots plus one shared atomic temporary-file slot; unknown entries and partial roots consume capacity and
are preserved, never adopted. Exact committed or failed replay needs no new slot. Configure cooperating publishers and
inspectors with the same `operationLimits`. Directory inspection is streaming and bounded; pages retain at most 101
matching results and return at most 100. Cursors bind storage/session/consumer, status filter and the current listing
generation. There is no persistent secondary index or implicit expiry.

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
conflict. Cooperating callers share the existing namespace limits and native fences. Publication inspection remains
publication-only.

The operation and reserved clone retain the exact published source and its library bundle in the existing reference
ledger. `Drafts.cloneVersionReserved` requires a reserved ID, resumes only a complete owner/source-matching clone, and
installs new clones through exclusive staging outside final commit locks. Unknown final partials remain preserved and
rejected; abandoned temporary generations are not adopted. Source reads use the existing verified, lease-pinned reader.
Bulk materialisation runs after releasing the reference fence.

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
journals the selector and allocation before collection with the checked birth owner, and reuses sealed bytes on retry.
Interrupted uncaptured draft retries fail closed without recollection. The public draft-source service/adapter and
branch mutation orchestration remain pending. Draft creation syncs its new files/directories, but the retained-reference
ledger's existing process-crash consistency does not provide a whole-store power-loss guarantee. Drafts do not invoke
document rendering or select a pinned library catalogue.

## Retired draft-copy capture cleanup

Run the cleanup command in the native Pi TUI while Pi is idle:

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

A fresh cleanup needs two operation slots (the record and its completion reserve) in addition to the shared staging
slot. If the configured slot limit leaves no room, ask the host operator to increase it. An uncommitted attempt,
including one with a staged intent, still requires fresh approval. A committed cleanup reuses its reserved slots and can
resume when the namespace is at capacity.

`CaptureCleanup` in `src/storage/capture-cleanup.ts` retires the retained payload of a committed draft-source COPY.
Cleanup requires filesystem-reported birth times for the store root and every checked entry. On Linux, the current
backend requires glibc's `libc.so.6` with the `statx` symbol, and `statx` must report `STATX_BTIME`. On macOS, the
filesystem must return the creation-time attribute. A supported store profile does not guarantee these prerequisites. If
the backend is unavailable or cannot prove a required birth time, cleanup fails with
`CaptureCleanupBirthTimeUnavailableError`. This error can be reported directly or preserved in the cause chain of a
storage failure such as `AtomicFileError`. When the native backend itself fails, its error is the birth-time error's
cause. If intent has already committed, the failure accompanies the receipt. Store admission does not establish that
cleanup is available.

The pending cleanup record, including its physical identities, must fit the configured operation record byte limit. With
larger custom file or path budgets, a COPY can succeed but cleanup planning can reject its proof as too large.

Every pending cleanup record binds an empty private completion reserve named `<operation digest>.cleanup` before any
payload removal. The reserve occupies the operation's second namespace slot even before intent is written, but is not a
journal and does not affect publication cursors. Replay verifies the binding on the opened file and reconstructs the
completion record after verifying payload removal. An interrupted write to the bound file can be retried without
confirmation. These checks coordinate cooperating store writers; they do not isolate the store from privileged or
non-cooperating writers.

Before the pending record is committed, an exact initial stage still needs fresh approval. A reserve without an intent
stage, or an incomplete or unrelated stage, is preserved and blocks that operation without removing any payload or
returning a committed receipt.

If cancellation arrives during apply's locked target read, apply still checks its own record for an exact replay before
stopping. A matching pending or complete receipt is returned with the cancellation error; cancellation does not start an
unrelated journal scan or further mutation.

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

Later conversation points, siblings, forks and copied or replaced session files cannot recover the draft. The extension
does not add a conversation entry to save a draft. The form cannot open until Pi persists the point. The extension
checks the whole session file, including other branches. If the file grows beyond 16 MiB or 32,768 entries, the draft
cannot be reopened even at its original point.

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

The list distinguishes whole-artefact comments from element pins and shows available original context for each pin. Open
the exact version in Preview to locate a pin, including when the form has no original context to show.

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

Use `/artefacts data-grant` with the same JSON selection from the idle native TUI. The selection must be the originating
binding at the exact current published head with application data enabled. Pi opens a separate trusted local review page
that shows the selection and warns that values read by the agent can enter the model context and Pi transcript. The page
contains no document keys or values. Approve only in the browser; the terminal can only cancel. The review expires after
two minutes.

Once approved, the `artefact_data` tool can `get` one document by key or `list` a bounded page with that exact
`selection`. For `list`, supply a `limit` from 1 to 16 and optionally a literal, case-sensitive `keyPrefix`. A prefix
uses the document key rules: 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.
Results are in key order. Pass `nextCursor` as `cursor` with the same prefix (or still omit the prefix for an unfiltered
list). Restart without the cursor if the prefix or database changes.

There is no agent write access, and authored pages do not gain any database capability. Only one grant is active at a
time. The grant remains in memory and applies only to the original session, branch, binding generation and enabled
published head. A new head, changed binding generation, branch navigation or reload requires fresh consent. An already
admitted read can still finish after a later publication, but only for its original Pi run, after storage work has
drained.

If you reopen a user or custom message while its parent is current, Pi can leave the same branch selected even when the
editor opens. The extension revokes the grant and existing clients when you start that navigation. If another extension
cancels the navigation, reopen the viewer and grant access again as needed.

Use `/artefacts data-backup` with the same JSON selection to save a consistent point-in-time copy when the originating
binding is active and idle. The command does not change or publish the artefact or write to its live database. It saves
an empty database if one exists; a missing database produces no file. A concurrent database write does not change the
captured revision.

Backups are private JSON files (mode `0600`) in the store's `app-data/backups/` directory (mode `0700`). Each file
contains the storage and selection identity, the database incarnation and revision, and the document keys, revisions and
values. It excludes live operation receipts and conversation contents. Treat the files as sensitive. The native TUI
shows only the local path and receipt metadata; it does not send a conversation message. Backups are not exports and do
not grant access to live data.

By default each invocation has a new operation ID. To retry, include the same `operationId` in the JSON object, using
the `operation_` identifier shown in the receipt or one you supplied before the first attempt. The exact checked
selection must still be authorised. An installed backup reserves its ID for its exact selection: retrying that selection
returns the original receipt without rereading the database, while using that ID for a different selection fails. An
attempt that does not install a backup does not reserve the ID. There are at most 32 entries, including any stranded
stages, with no eviction. Installation requires a native atomic no-replace rename on the admitted local filesystem. It
does not promise power-loss durability. There is no restore command.

Use `/artefacts data-remove` with the same JSON selection to remove the entire live application database for an
artefact. A fresh removal works only in the local native TUI while Pi is idle, from the originating binding for the
exact current published version. It does not delete the publication, its assets or any backups. Removal retains
operation metadata for safe retries; it is not a secure erase.

Pi needs a desktop browser opener to launch the short-lived review. Check the artefact, version and binding before
choosing **Remove application data** there. There is no terminal approval. Choose **Cancel** in the browser or **Cancel
removal** in Pi to keep the data. After browser approval, you can still cancel in Pi until the final rename that
replaces the database file. Cancellation cannot undo a committed removal. Closing the browser tab without a decision
does not cancel the request immediately; the review expires after two minutes. If the review expires, Pi reports that
nothing was removed in the originating TUI if it is still current. If the data or the checked selection changes while
you review, the old approval cannot remove the new state. Read the outcome in the same Pi TUI, not in the browser
acknowledgement. The review does not expose document keys or values, and the extension does not write the approval URL
to the terminal or conversation.

The review shows the retry operation ID. To check an uncertain result, rerun the exact selection with that
`operationId`, or with the ID you supplied on the first attempt. A committed removal shows the same operation ID,
incarnation, revision and document count in Pi. The same session and originating binding can receive or retry that
receipt while the original selection is still current in the binding, even if another publication has advanced the head.
The receipt does not show keys or values, grant live access, or affect recreated data. If no receipt matches, removal
still requires the exact current published version and fresh browser approval for any live data.

The live state and its retained receipts must fit within 256 KiB. After recreation, a write must also leave the next
retirement within that bound. That size includes the new removal receipt and excludes the discarded documents. Only the
first retirement may exceed 256 KiB, by up to 234 bytes. The store does not evict receipts to make room.

The store creates an `app-data/` directory when it opens, even if no artefact uses the database. Earlier builds reject
this directory as an unknown entry and cannot reopen the same root. Use a separate root if you need to run an earlier
build. The extension does not migrate existing data between roots.

## Node contract

Import types and discovery helpers from `pi-artefacts/contract` in Node or TypeScript. This import does not require Pi,
open storage or start a runtime. The packaged Pi extension registers native tools and commands, not a v1 offer. The
example below needs a host that supplies a v1 offer on the shared event bus (for example, `pi.events` in Pi 1.10.0).
`discover` returns a promise, but only accepts offers made synchronously during the `DISCOVER` event. It checks offer
compatibility, not provider identity.

Pass a chosen writable binding for an artefact with no published head. The example omits `base_version` to assert that
condition. For a later publication, set `base_version` to the expected catalogue head version, not the binding's
selected version. Supply a `save` callback that persists the exact request, operation ID, session ID and consumer ID
before publication. Record the host's backing store and use the host's branch information to identify the originating
branch for recovery.

```ts
import type { BindingId, EventBusLike, OperationId, PublishInput, Result } from "pi-artefacts/contract";
import { discover, newOperationId } from "pi-artefacts/contract";

interface SavedPublication {
  readonly request: PublishInput;
  readonly operationId: OperationId;
  readonly sessionId: string;
  readonly consumerId: string;
}

function checked<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`, { cause: result.error });
  return result.value;
}

export async function publishFirstVersion(
  bus: EventBusLike,
  bindingId: BindingId,
  save: (publication: SavedPublication) => Promise<void>,
) {
  const offer = checked(await discover(bus));
  const client = checked(offer.connect({ consumerId: "example-publisher" }));
  try {
    const limit = 20;
    let cursor: string | undefined;
    do {
      const page = checked(await client.bindings({ limit, ...(cursor === undefined ? {} : { cursor }) }));
      cursor = page.nextCursor;
      const binding = page.items.find((item) => item.id === bindingId);
      if (binding === undefined) continue;

      const request: PublishInput = {
        bindingId: binding.id,
        expectedBindingGeneration: binding.generation,
        versionDescription: "First publication",
        source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Hello</h1>" } }] },
      };
      const operationId = newOperationId();
      const { sessionId, consumerId } = client.context;
      await save({ request, operationId, sessionId, consumerId });
      const receipt = checked(await client.publish(request, { operationId }));
      console.log("Committed version", receipt.version.ref);
      if (receipt.registry.status === "pending") {
        console.warn("Pi registry pending", receipt.registry.reason, receipt.registry.recordId);
      }
      return receipt;
    } while (cursor !== undefined);
    throw new Error("The binding is not available on this branch.");
  } finally {
    client.dispose();
  }
}
```

`publish` success returns the committed publication receipt even when the Pi registry is pending. For `transition`, wait
until Pi is idle. For `stale-branch`, return to the originating branch. For `append-failed`, consult the provider's
diagnostics if available. `unrecorded` means inspection did not observe a matching registry record. None of these
reasons calls for publishing a new version.

If the outcome is uncertain, reconnect to the same backing store, session and consumer. Inspect
`client.operation(operationId)` and use the receipt if the publication committed. Before retrying `publish` or calling
`client.reconcile(operationId)`, verify that the originating branch is active. If the first call never reserved the
operation ID, a retry can start a new publication on the active branch. For an exact retry, reuse the saved request and
operation ID. Do not rerun the example to generate a new ID.

Dispose the client on exit. If a longer-lived client's signal aborts or a call returns `stale_runtime`, dispose it and
rediscover before doing more work. Start paging again without the old cursor when the client or binding snapshot
changes.

## Offline library catalogue

`pnpm build` creates ignored browser resources in `dist/offline-libraries/` and ordinary Node ESM/declarations in
`dist/node/`. Tests and packing build first. The packed allowlist includes both outputs; catalogue loading needs neither
development dependencies nor Pi. Build scripts are checked alongside application TypeScript.

```ts
import { loadOfflineLibraries } from "pi-artefacts/offline-libraries";

const packageJson = import.meta.resolve("pi-artefacts/package.json");
const { StoreRoot } = await import(new URL("dist/node/storage/store-root.js", packageJson).href);
const { LibraryBundles, libraryBundleInfo } = await import(
  new URL("dist/node/storage/library-bundles.js", packageJson).href
);
const { files, entrypoints } = await loadOfflineLibraries();
const root = await StoreRoot.open(storageDirectory); // An absolute supported local-filesystem path.
try {
  await root.run(async (admission) => {
    const bundles = new LibraryBundles(root);
    const installed = libraryBundleInfo(await bundles.ensure(files, admission));
    await bundles.open(installed.id, admission);
  });
} finally {
  await root.close();
}
```

Source hosts use `src/offline-libraries/catalogue.ts` with source storage modules. Ordinary Node consumers resolve the
matching built `StoreRoot` and `LibraryBundles` through the two package-relative URLs above, using the exported
`pi-artefacts/package.json` as the base. This narrow route is supported without broad storage subpath exports;
package-specifier imports of `pi-artefacts/dist/node/...` are not exported. Do not mix source and built module graphs:
their private `OwnedFiles` brands differ. `files` is an `OwnedFiles` snapshot, directly accepted by
`LibraryBundles.ensure`; reopen historical bundles with `LibraryBundles.open`, not the current catalogue. Entry points
are bundle-relative paths with keys `mermaid`, `chartjs`, `d3`, `highlight`, `highlightLightCss`, `highlightDarkCss`,
`katex` and `katexCss`. The serving caller converts them to version-scoped URLs. This catalogue does not authorise
script execution or enforce browser network policy.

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

CI runs `pnpm check` on Linux x64 and macOS arm64, and runs the browser suite on macOS arm64. The browser step uses
Chromium from `pnpm exec playwright install chromium`, which selects the revision for the pinned Playwright version. The
test command never downloads a browser and fails if the browser is missing. Ordinary `pnpm check` and unit tests do not
launch or require Chromium.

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

This is offline **functional routing evidence**, not a browser network boundary, enforcement preflight or protection
against privileged tampering. It does not exercise production serving, trusted UI or M5 execution authorisation.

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

Resource metadata is separate from document-controlled links. The serving layer must map library locations to immutable
version-scoped local URLs and apply real execution authorisation, inert-mode transformations and network confinement.
HTML transformation is **not** an outbound network boundary: authored links/images can still refer to remote
destinations. Trusted link proposals and activation belong outside the document. The renderer injects no trusted UI
controls or host capabilities. The separate browser suite checks renderer output against the actual offline catalogue;
active production serving and execution authorisation remain later integration work. The inert preview below does not
serve renderer output.

## Browser gallery

In the Pi terminal UI, type `/artefacts gallery` and press Enter to request a browser handoff for the read-only gallery.
Use `/artefacts gallery workspace` or `/artefacts gallery global` to change the initial scope from `session`. The
gallery's search form can also change it. These are the same creation-provenance filters as
[`/artefacts list`](#native-catalogue-command), not current branch bindings or access controls. The command reports
whether the handoff succeeded, failed or had no configured opener. It does not check whether a browser loaded the page.
The standalone package uses the same [desktop handoff](#inert-exact-version-preview) as an exact-version preview.

The Pi `artefact` tool also accepts a gallery target:

```json
{ "action": "open", "viewer": "static", "target": { "kind": "gallery", "scope": "workspace" } }
```

The target requires a scope. Only an explicit `launch: true` requests a handoff. If the tool does not launch the
gallery, it reports the outcome and gives the matching TUI command. A pending handoff must still belong to the same
runtime, session, leaf and run when Pi accepts it. A failed or revoked handoff closes its own listener. The TUI command
starts its own gallery; it does not reuse a tool-created URL. Pi does not show the private loopback URL in
notifications, return it in model tool results or write it to the session.

Embedded hosts can supply the same [launcher](#inert-exact-version-preview) for the native gallery. Trusted callers of
the authoring runtime's `open` still receive the private URL directly, including when the requested launch fails. Treat
that URL as private: possession grants access to the live gallery.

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

## Inert exact-version preview

In interactive Pi, open the static viewer for a binding to see its selected published version. When the limited preview
is available, choose **Whole artefact** to comment on the version. If the preview has selectable elements, choose **Pick
element** to pin a comment to a point. Open disclosures before picking and scroll the preview to reach offscreen
targets. Click or tap an element, or use Tab to move and Enter to select. Escape cancels picking without discarding
comment text. The composer shows the published title, version and selected target. Add is unavailable while picking;
choosing a target keeps any text already entered. Switching modes or reloading the preview frame clears an unsubmitted
target but keeps the text. Choose **Pick element** again before adding that comment.

Expand **Comments** to read local comments. Each pin on the selected version has its own **Locate** button, which brings
the saved point into view and focuses its marker when visible. Overlapping markers form one marker showing the number of
comments in that group. Activate a marker to open its comment or show the corresponding group in **Comments**. Grouping
does not change saved points.

In the limited preview, expand **Earlier pins** inside **Comments** to read submitted element-pin comments from the
binding's checked history. Each shows its original version and text, without a marker or **Locate** button. **More
earlier pins** continues to the next part, even if this part is empty. At the end, the same button becomes **Newest
earlier pins**. The selected version's composer remains independent. **Earlier pins** is not available in exact source.
If the rendition is unavailable, **Comment** still opens the whole-artefact composer in exact source. An open by version
reference alone is read-only because it does not select a binding.

On first use, enter the browser's pairing code in Pi and continue in the same tab. **Add comment** saves locally. It
does not send feedback, change a private draft or start a model turn. **Close review** ends the paired review and leaves
the preview open.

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

Omitting `launch` or setting it to `false` does not invoke an opener. With `launch: true`, the standalone Pi package
uses `/usr/bin/open -u` on macOS or `gio open` on Linux with GIO and a working desktop URL handler. On Linux, absolute
`PATH` directories supplied by the Pi host outside the workspace are trusted. Lookup ignores empty and relative entries,
workspace paths and symlink aliases into the workspace. It invokes the first eligible `gio` by absolute path and passes
only the verified `PATH` directories up to that match. On macOS, the helper gets a fixed system `PATH`. Both helpers
start in `/` and receive only `PATH` and selected desktop session variables. There is no shell, `xdg-open` fallback or
opener setting. `opened` means the helper exited successfully, not that a browser is ready or has loaded the page. The
package does not own the desktop browser. Embedded hosts using `registerNativePiAuthoring` still have no default opener
and may supply `composition.staticPreview.launch(url, signal, requireCurrent)` without replacing the native viewers. A
launcher that defers transfer must check the abort signal and call `requireCurrent()` synchronously immediately before
transferring the URL. Admission can become stale without aborting the signal. If the check throws, reject the launch
with that error without sending the URL.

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
predecessor from the checked manifest and an admitted reader for its entry file. The following adapter checks each read
but does not itself retain the version after startup; direct callers must own the pin and listener lifetime as the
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

The reader must verify actual published manifest membership and snapshot bytes; drafts, selected-head substitution and
arbitrary file reads are not valid adapters. The consumer requests one complete snapshot with an explicit 16 MiB byte
limit, checking the complete immutable version metadata under the existing 200-file/16 MiB limits. Each member must
match its exact metadata, byte length and digest. A different version, invalid metadata, truncation, missing or
duplicate members and shared byte buffers fail closed before listening. The concrete `PublishedReads` adapter verifies
the entire opening version and library bundle during startup, including unsupported members. The consumer detaches and
checks all bytes before transforming the same snapshot. Only detached metadata, bounded escaped supported text and the
static rendition are retained for the opening version. File selection within that version requires no further storage
reads.

The default URL still shows `index.html`. A labelled file navigation list uses ordinary keyboard-accessible links and
marks the current file. Text HTML, CSS, JavaScript, Markdown, plain text, JSON and SVG members display only escaped
source, including literal entities and carriage returns. Unsupported media types and binary/invalid UTF-8 text have an
explicit unavailable message. The published source is never rewritten or executed. There are no raw-file, filesystem,
publication-asset or library routes.

Trusted mode buttons distinguish **Exact source** from a **Limited source-derived preview** of `index.html`. The preview
uses the bounded static HTML export transform on the exact checked snapshot, not the active renderer. It retains
supported semantic content, inline styles and re-encoded local PNGs; scripts, forms, controls, active links and external
resources are omitted. The read-only rendition shows itemised source-derived warnings. The review preview shows only a
general limitations notice. A transform refusal is labelled and leaves exact source and file selection available;
corrupt checked reads still fail before listening. No last-good substitute is shown.

For native opens by exact `version`, the runtime selects the greatest published version number below the opening version
from the same checked manifest evidence used to acquire the opening pin. An allocation gap is not a publication. The
earlier-source control is absent if no predecessor exists or the viewer was opened by `binding`. With JavaScript, a
button reads earlier source inline. Without JavaScript, an ordinary link opens the earlier entry as escaped source on a
separate page with no rendition. Both controls request only the earlier `index.html` on demand. The read checks current
branch admission, pins the earlier publication during the read and verifies its snapshot before returning escaped
source. A failed read reports that the source is unavailable without substituting another version.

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
selection returns to source. Cross-version semantic relocation, active preview, delayed authored layout and persisted
last-good rendering remain separate work.

Each preview binds one ephemeral IPv4 loopback listener. A fresh random 256-bit capability covers the opening version
and at most one earlier entry source for the listener's lifetime. Every request must use the exact numeric Host. The
listener serves the viewer, escaped source and inert rendition on exact GET targets. File selection admits only
precomputed `?file=N` targets for the opening version. The optional earlier-source route serves only the admitted
predecessor's entry. Filenames never become request paths. The listener rejects other queries, encoded aliases and
absolute request targets. A page contains only its selected file. The listener retains escaped fragments once per file
and assembles pages on demand. Selecting files requires no storage reads or browser-side corpus cache.

An eligible binding viewer also accepts bounded, same-origin form POSTs on its capability-scoped comments route. The
trusted controls use that route for pairing, local submissions, reads and review closure. The route returns JSON. The
viewer URL authorises reading **inert source and its limited rendition**. It does not grant review or execution
authority. Pi confirms the browser's pairing code before the tab can read or submit comments. Keep the viewer URL
private. The listener uses no cookie, CORS API or execution activation parameter.

All application responses use `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
`X-Content-Type-Options: nosniff`. Source, viewer and rendition GETs return UTF-8 HTML. Their error bodies use fixed
UTF-8 plain text without authored data. The viewer CSP is `default-src 'none'` with exact SHA-256 hashes for the fixed
build-owned controller and stylesheet, `connect-src 'self'`, `base-uri 'none'`, `form-action 'none'` and
`frame-ancestors 'none'`. Its `frame-src` admits only the exact rendition route. The source controller validates the
fixed wrapper and token grammar before attaching any escaped fragment. The source region never renders authored markup.
Fragment and error policies retain
`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox`, so direct fragment
navigation is opaque and script-free.

The dedicated rendition route serves bounded static transform output. The titled iframe uses a no-referrer policy, and
its response independently applies `default-src 'none'`, permits inline styles and data images, and uses
`base-uri 'none'` and `form-action 'none'`. Frame ancestors are restricted to the exact viewer origin; the viewer itself
cannot be framed. Read-only renditions use empty iframe and CSP sandboxes and are script-free, including on direct
navigation. Static HTML exports are also script-free.

The reviewable rendition admits only one fixed build-owned bridge by exact CSP SHA-256 hash. Its iframe and CSP
sandboxes allow scripts but not same-origin access, so the frame remains opaque. The bridge is inactive on direct
navigation. In the frame it exchanges selection and geometry messages with the trusted shell; it has no host API,
pairing credentials or comment submission authority. Authored scripts, network, forms, popups and navigation remain
unavailable. This is not new execution admission or an ordinary-browser enforcement profile.

Closing revokes all routes immediately and drains the listener, destroying incomplete/keep-alive sockets. Startup
failure closes any listener already created. The caller owns teardown, which cancels and drains any outstanding earlier
source read. The opening version's source and rendition do not require continued storage access.

Unit tests use injected readers/listeners, real loopback tests independently exercise route rejection and incomplete
socket teardown, and Playwright checks canonical history, remembered positions, asynchronous selection, keyboard focus,
no-script links, unavailable-file messages, exact escaped source, fixed token structure and listener closure. These
tests verify inert serving only. Active browser preview requires separate verification of browser policy enforcement,
preflight in the content frame and network restrictions for locked browser profiles.

## Licence

[MIT][licence].

[licence]: ./LICENSE
