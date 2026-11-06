# pi-artefacts

A Pi extension for local HTML artefacts.

The project currently contains its development scaffold. Artefact tools and browser features are not implemented yet.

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

## Licence

[MIT][licence].

[licence]: ./LICENSE
