# Developing Pi Artefacts

See the [architecture] for module boundaries, the [technical reference][reference] for storage and browser contracts,
and the [roadmap] for the project’s verification history.

[architecture]: architecture.md
[reference]: reference.md
[roadmap]: roadmap.md

## Set up a checkout

Use Node 24.15 or later in the 24.x series, or Node 26 or newer. `.node-version` specifies the development version and
`package.json` pins pnpm. Native tests need a C11 compiler (`CC` or `cc`) and platform headers. Keep optional platform
dependencies enabled for the native libraries.

```sh
pnpm install --frozen-lockfile
nix run .#install-hooks
pnpm check
```

`pnpm build` compiles the SQLite worker, viewer scripts and stylesheets, and generates the [offline library
catalogue][libraries]. It writes Node modules and declarations to `dist/node/` and browser assets to
`dist/offline-libraries/`. The package includes both outputs. Pi supplies the public SDK. Run builds in separate
worktrees if you need to run them concurrently. The build replaces previous output.

[libraries]: reference.md#offline-library-catalogue

## Check changes

`nix run .#install-hooks` sets the repository's Git hooks directory to `.githooks` for all worktrees. If you use custom
hooks, call `.githooks/pre-commit` from your existing hook. Run `pnpm check:staged` to check the index before
committing. The hook checks a temporary copy of the staged files. It installs the staged dependencies offline from the
shared pnpm store with a frozen lockfile. Run `pnpm install` in each worktree first.

The flake runs actionlint and zizmor for GitHub workflow changes. Changes to the flake or the hook run the flake
evaluation and hook tests. The hook checks formatting and Markdown for all changes. For code changes it also builds the
project, checks types, runs the linter and selects tests. Changes to the shared database worker run the SQLite suites.
Storage and domain modules use matching test files when available. The Pi runtime, authoring service and shared
reference modules also run the suites for their direct callers. The hook selects preview and review tests for HTML
renderer changes. Vitest follows imports when no more specific rule applies. The hook runs changed tests and selects
browser, native and package checks by path. Deletions and renames in the application and unrecognised inputs run all
suites.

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

Vitest uses a shared 120-second test timeout. Coordinate tests with controlled clocks and readiness signals. Register
child processes for cleanup so Vitest can stop them and wait for exit.

## Browser tests

Install the matching Chromium revision before running Playwright.

```sh
pnpm exec playwright install chromium
pnpm test:browser
```

To select a trusted local executable explicitly, set `ARTEFACTS_TEST_BROWSER_EXECUTABLE`.

```sh
ARTEFACTS_TEST_BROWSER_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' pnpm test:browser
```

Run `pnpm test:browser installed-package.spec.ts` to exercise the installed extension in a temporary Pi session. The
test installs the tarball offline outside the checkout, forks an unpublished draft and publishes two versions. It adds a
private comment, checks the saved conversation before and after Send, then restarts Pi. It checks the sent comment,
exports the revision and removes the temporary draft copy and both sets of staging files. It checks the working draft
and opens the saved file offline after Pi exits. A synthetic model drives the tool calls. The test opens the viewer URL
directly in Chromium without using the desktop URL handler.

CI runs `pnpm check` and the installed workflow on Linux x64, Linux arm64 and macOS arm64. The macOS arm64 job runs the
full browser suite and Linux x64 also runs the private review suite. CI installs the matching Chromium revision with
`pnpm exec playwright install chromium`. The test command fails if the browser is missing.

The offline library tests serve fixed test documents and `renderDocument` output from a local server. They compare the
response bytes with the catalogue metadata and check fonts, charts, diagrams, highlighting and maths in the browser. The
fixture aborts unexpected HTTP requests and WebSocket connections and fails the test. Separate tests exercise **Run** in
the viewer.

Unit tests inject readers and listeners. Loopback tests check URL handling and socket teardown. Browser tests check file
history, scroll position, keyboard focus, operation without JavaScript, unavailable files, exact source and listener
closure. Interactive tests cover a local script with bundled D3 and a browser without the required connection policy.

## Package tests

`pnpm test:package` checks an offline installation outside the checkout. The tests use the pnpm store from the local
installation and an empty Corepack cache. They pack the built extension, extract it and install production dependencies
with `--frozen-lockfile --prod --offline --ignore-scripts`. A second installation exercises the package as a dependency
of an unrelated application. The tests check Node loading, library installation and reopening, then exercise Pi’s
resource loader, authoring, configuration, workspace identity and release of the store lock during shutdown.

`tests/package/consumer/` contains that application’s manifest, workspace policy and lockfile. Its
`file:../unpacked/package` dependency points to the extracted package. Peer auto-installation is disabled. After
dependency changes, regenerate the consumer lockfile with the pinned pnpm against the built package outside Vitest.
Registry access is permitted during preparation. Check both lockfiles. The two offline installs set
`pnpm_config_trust_lockfile=true` because the temporary home has no registry metadata. Package integrity verification
stays enabled.

## Record the demos

When you stage a recording script or demo page, the focused checks exercise the workflows with `pnpm demos --check`.
Changes to published videos and previews also run the package checks.

Start in a built checkout with Chromium installed as described above. Install FFmpeg with the `libx264` and
`libwebp_anim` encoders. The recordings use a 90-column Pi terminal, a 1280 × 720 browser viewport and a caption strip.

```sh
pnpm demos --check
pnpm demos
```

The first command runs the six examples and checks their outcomes without encoding video. The second replaces the MP4
recordings and animated WebP previews in `docs/demos/`. Review both outputs before publishing. The script fixes the
example, inputs and capture times. Fonts, publication times and temporary browser codes can vary between runs.

The recorder starts Pi in a temporary workspace and home directory. It provides scripted model responses and uses the
extension to publish the example, save a comment, send feedback and open versions. It passes each launch request to a
headless browser in the test environment. The recorder captures the actual terminal output and browser pages, adds
captions and draws a pointer over the control before each click. It reopens the app to check its saved choice and opens
the downloaded file in a fresh offline browser context. The separate desktop check exercises the operating system’s
browser handler.

## Offline export check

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

## Nix

The flake supplies the pinned versions of Node and pnpm and a C compiler.

```sh
nix develop
pnpm install --frozen-lockfile
pnpm check
```

`.envrc` loads the flake through [direnv]. Review the file before granting permission locally. The development shell
does not sandbox commands.

Run the sandboxed package check for the current platform from the checkout.

```sh
nix flake check --option sandbox true --print-build-logs
```

Nix fetches dependencies in a separate derivation and verifies the result against the expected hash. The check builds
and packs the extension, installs production dependencies offline in an unrelated directory and verifies storage,
libraries and rendering. Dependency build hooks stay disabled.

CI runs this check on macOS arm64, Linux arm64 and Linux x64. The build sandbox has no effect on storage or browser
permissions at runtime. The extension still checks the local filesystem and the browser’s connection policy.

[direnv]: https://direnv.net/
