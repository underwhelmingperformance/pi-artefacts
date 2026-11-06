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

## Licence

[MIT][licence].

[licence]: ./LICENSE
