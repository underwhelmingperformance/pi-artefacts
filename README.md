# pi-artefacts

A Pi extension for local HTML artefacts.

The project currently contains typed contracts and local storage primitives. Artefact tools and browser features are not
implemented yet.

## Development

Use Node 24.15 or later in the 24.x series, or Node 26 or newer, and the pinned pnpm version. `.node-version` specifies
the development version of Node.

```sh
corepack pnpm install
pnpm check
```

`pnpm check` runs typechecking, type-aware linting, Markdown linting, formatting checks and unit tests. `pnpm format`
formats project files.

Vitest uses one shared 120-second test timeout. Individual tests use controlled clocks and readiness barriers, with no
elapsed-time assertions or timeout overrides. Child-process fixtures register cleanup with Vitest so the harness
terminates and drains owned processes when a test finishes.

The extension targets [Pi 1.5.0][pi].

[pi]: https://pi.dev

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
pending publications and active uses, not only current heads. Publisher, renderer, browser and retained-reference wiring
remain separate work. No renderer assets, library versions or resource catalogue are supplied by this primitive.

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
records and pending publication protection block it. Tombstones reject later retention. Unknown target metadata fails
closed. There is no physical deletion, library tombstone, force bypass, cleanup confirmation, active-use pin or
operation retirement here.

Defaults per snapshot are 4096 records, 8 MiB of UTF-8 JSON and 64 namespace entries, configurable through the
constructor. Replacements reserve a sibling temporary-file slot even for existing snapshots. An empty namespace needs
one entry for its first snapshot; replacing an existing snapshot needs two simultaneous entries. Recognised leftovers
are preserved, while unknown entries and partial snapshots block mutation. Atomic rename commits a snapshot;
cancellation after rename does not conceal it. No fsync, power-loss or privileged-tamper guarantee is claimed.

## Licence

[MIT][licence].

[licence]: ./LICENSE
