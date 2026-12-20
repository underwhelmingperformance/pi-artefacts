import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import { handoffDesktopUrl } from "../../src/pi/desktop-url-handoff.ts";
import { nativeViewerStart } from "../../src/pi/native-viewer-review.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { standaloneWorkspaceId } from "../../src/pi/standalone-workspace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { runReviewTerminal } from "./private-review-terminal.ts";

await runReviewTerminal((pi, { handoff, agentDir, writeDiagnostic }) => {
	let context: ReadonlyDeep<ExtensionContext> | undefined = void 0;
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
	});
	const lifecycle = registerPiAuthoringLifecycle(pi, {
		workspaceId: standaloneWorkspaceId,
		createOptions: { loadLibraries: loadFixtureLibraries },
		openStore: () => StoreRoot.open(join(agentDir, "artefacts")),
		onDiagnostic: (error) => {
			writeDiagnostic(error.message);
		},
		composition: {
			nativeReview: { pointIo: nodePiSavedPointIo },
			staticPreview: {
				viewerId: randomUUID,
				launch: (url, signal, requireCurrent) => handoffDesktopUrl(url, signal, handoff, context?.cwd, requireCurrent),
				start: nativeViewerStart(
					() => context,
					() => lifecycle.current(),
					{
						monotonicNow: () => performance.now(),
						scheduleExpiry: (expire, delayMs) => {
							const timer = setTimeout(expire, delayMs);
							return () => {
								clearTimeout(timer);
							};
						},
					},
				),
			},
		},
	});
	return lifecycle;
});
