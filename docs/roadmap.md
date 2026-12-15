# Delivery plan

The [architecture] describes the target design. Complete the redesign across existing behaviour before resuming product
features. Each milestone can include several independently testable commits.

[architecture]: architecture.md

## Milestones

1. **Development workflow** (in progress). Update contributor rules, preserve the unfinished annotation work and
   coordinate independent streams in separate worktrees. Check the combined feature with fresh reviewers. Integrate
   signed commits and fold corrections into the changes that introduced them.
2. **Pi and verification** (in progress). Upgrade the pinned Pi SDK and TUI, exercise real session navigation,
   cancellation, permission prompts and tool discovery. Select tests from staged files. Test the installed distribution
   separately. Record timings for startup, installation, checks and growing stores.
3. **Domain boundaries and host lifecycle**. Remove public discovery and extension contracts. Split the Pi runtime by
   responsibility. Use Effect for viewer ownership first. Test cancellation during startup, successful transfer, stale
   bindings, failed close and retry. Express actions and results with checked schemas.
4. **Storage, review and browser foundations**. Replace JSON metadata with indexed SQLite operations. Exercise crashes,
   concurrent writers, exact retries and growing histories. Remove full-session scans and arbitrary lifetime limits.
   Model private review and version placement explicitly. Compile browser entry points from TypeScript. Demonstrate a
   local interactive chart, changing DOM, element annotation and automated inspection in an ordinary browser. Verify
   enforceable isolation before enabling authored scripts.
5. **Independent architecture review**. Give fresh reviewers only the product requirements and working code once Pi,
   Effect ownership, SQLite publication and recovery, review and the interactive browser demonstration work together.
   Reconsider technology choices in light of the findings.
6. **Complete the conversion**. Move all existing operations to their owning modules. Remove superseded persistence,
   string scripts and duplicate controls once behaviour matches. Exercise recovery, navigation, publication, search,
   application data and private review through an installed Pi extension.
7. **Use the extension**. Build and revise an architecture diagram, a database visualisation, a progress dashboard and
   an interaction prototype. Check latency and recovery against the baseline. Correct problems before adding features.

8. **Viewer and annotations**. Provide responsive, keyboard-accessible light and dark layouts. Unify private review,
   autosave and conflict handling. Support document, element and cross-node Unicode text selection. Show the original
   version with a return action. Match unique targets with consistent evidence. For ambiguous matches, dim the page
   around numbered candidates and allow keyboard confirmation or manual placement. Keep missing targets recoverable.
9. **Send and reply**. Let users edit and delete unsent comments. Send an immutable selection to the intended Pi branch
   only on request. Recover uncertain deliveries without duplicates. Display replies on shared comments.
10. **Interactive artefacts**. Support offline libraries and live updates. Preserve reading position and the last good
    preview on failure. Report diagnostics and capture light and dark screenshots at 1280×800 and 390×844.
11. **Application documents**. Support local reads, edits, revision conflicts, backup and authorised deletion.
    Demonstrate separate page and agent permissions across navigation and restart.
12. **Library, cleanup and export**. Search and browse by origin, inspect usage and preview removals before
    confirmation. Protect retained and active versions. Default to self-contained static HTML. Require explicit
    activation for interactive HTML and explain the weaker isolation. Support PNG and PDF. Verify offline behaviour on
    an isolated Linux runner.
13. **Distribution**. Install the packed extension outside the checkout. Exercise the full author, revise, annotate,
    send, reopen, export and cleanup workflow on macOS and Linux across x64 and arm64. Document supported environments
    and any remaining limitations.
