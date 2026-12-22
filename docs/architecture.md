# Architecture

Pi Artefacts is a local extension. Pi owns conversation history and navigation. The extension owns artefact content,
version history, review and application documents. The viewer opens in the user's browser. All exports stay local.

This document describes the target design. The [roadmap] tracks implementation. The [README] covers current behaviour.

[roadmap]: roadmap.md
[README]: ../README.md

## Ownership

- Authoring creates drafts and publishes immutable versions. An artefact has an identity and a latest published version
  (its head). A draft is an editable directory. Publishing captures bytes before validation.
- Conversation associates artefacts with a Pi branch. A binding selects a version and has a generation. Selection can
  lag behind the head. A reference shares immutable versions. A copy has a new identity. Forks have independent editable
  drafts, including unpublished changes.
- Review owns private drafts, annotations and placement. The original target is a document, element or text range in a
  specific version. A separate placement records the result for each subsequent version. Moving a marker never changes
  the original evidence. A quotation uses the browser's selection and the version's text offsets. The viewer rejects
  ranges that include structurally hidden or unrendered words. The reader checks the exact text in the trusted editor.
  Overlapping content and clipping do not change the range. Element picking still uses hit testing.
- Feedback records exactly what the user chose to send and the destination at that moment. Only sent annotations appear
  in the conversation. Check delivery compares the selected batch with the live and saved session. A unique matching
  message under the original parent proves delivery even after the user chooses another child of that parent. Pi can
  only answer from a branch that includes the message.
- Viewer owns browser connections, version retention and the trusted controls. Library owns browsing, search, usage and
  removal. Application data owns document revisions, access grants and backups. Export produces local files from a
  specific version.

Each module exposes operations in those terms. Callers do not query another module's tables. Pure TypeScript types
distinguish identifiers, versions and generations. Discriminated unions specify which data each state needs. Keep
decisions independent of Pi, SQL, the DOM and Effect. Add an interface when a consumer needs a side effect.

## Host and persistence

Use Effect on the host for scoped resources, interruption, concurrent work and typed failures. Keep unexpected defects
distinct from expected errors. A cancelled caller can leave an underlying operation in progress. Release a version only
after the listener and its admitted reads have finished. An accepted viewer belongs to the runtime. A failed close
retains ownership until a later drain succeeds. Report both startup and cleanup failures.

Use one SQLite database per store root. Start with rollback journalling. Keep transactions short and move blocking work
off Pi's event loop. Index version, operation, binding and annotation lookups. Use foreign keys and uniqueness
constraints for relationships and identities. Pi remains authoritative for ancestry. Keep editable files, immutable
payloads, offline libraries and exports on the filesystem. Protect live filesystem operations with kernel locks.

1. Reserve the operation ID, request digest and version number. Reuse the reservation on an exact retry. Never
   reallocate a version number.
2. Capture, validate and install immutable bytes outside the transaction. Verify any existing files before reuse.
3. At commit, check the original authority, binding generation, expected head and operation identity. Commit the
   version, head, binding and receipt in one transaction. Readers can only select committed versions. The worker waits
   for existing readers to finish before requesting final approval from Pi. Navigation or cancellation before approval
   prevents publication. Once Pi approves, the worker finishes the transaction for the original branch even if the
   caller leaves. Approval alone is insufficient evidence of a commit. Recovery checks the receipt.
4. Record the association in Pi. If interrupted, reconcile the association from the committed receipt. Replaying a
   committed operation must never publish again. Cleanup distinguishes abandoned files from live reservations.

There are no deployed stores to migrate. Replace an old representation when its consumers switch. Do not maintain two
sources of truth. Paginate reads and disclose request limits, including the 200 files and 16 MiB per publication, in the
tool schema and guidance.

## Browser and Pi

Compile trusted browser code and the isolated review bridge from TypeScript. Keep controls, drafts and host capabilities
outside the generated document. Decode messages at both ends. Use the user's usual browser for viewing. Reserve managed
headless browsers for automated checks, tests and exports.

The `check` action uses the same isolated interactive preview as **Run**. Only a minimal frame wrapper loads in the
managed browser. Effect closes the browser and its listeners before Pi receives temporary screenshot paths. Session
shutdown cancels active checks and removes the screenshots.

**Follow** reads the current version of the original binding on the opening branch. Pi checks the branch and selection
at dispatch. An unchanged version needs no publication read. The viewer replaces the displayed rendition only after the
new frame restores the reading position and acknowledges the request. Follow has no review or execution controls. The
original viewer keeps its exact version and draft.

The native viewer prepares **Preview** and **Run** separately from the same checked publication. **Preview** strips
authored scripts. **Run** uses a separate loopback origin and a fresh URL for the rendered entry, published assets and
requested libraries from the pinned bundle. The viewer keeps the version and bundle pinned until both listeners close.

Only **Run** loads the interactive frame. The frame must have an opaque origin. Before fetching the document, it checks
the browser's [Connection-Allowlist] enforcement report for its own response. [Chromium queues the report] when the
frame creates a WebRTC peer connection. The viewer specifies no ICE servers, never initiates a call and closes the
connection immediately. The report must identify an enforced policy with exactly the expected local URL patterns. The
viewer declares a reporting group without a network endpoint. Missing or delayed reports leave scripts off.

After the checks pass, the viewer loads the document in a sandboxed `srcdoc` frame without a review bridge. The viewer
relies on the browser to enforce the inherited policy in that frame. If the checks fail, the user can return to the
source and any available static preview.

[Connection-Allowlist]: https://developer.chrome.com/blog/connection-allowlist-announcement
[Chromium queues the report]:
  https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/peerconnection/rtc_peer_connection.cc

The Pi adapter validates each action after hooks run and checks structured results before returning them. It keeps
session lifecycle, branch selection, operation recovery and viewer ownership separate. Navigation invalidates stale
work. Ordinary conversation progress must not discard private drafts. Application data access by a page and by the agent
requires separate grants. No external extension API is planned for this release.
