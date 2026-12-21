import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import { prepareDesktopPreview } from "../../src/pi/desktop-url-handoff.ts";
import { nativeViewerStart } from "../../src/pi/native-viewer-review.ts";
import { nativeReviewCommands } from "../../src/pi/private-review-commands.ts";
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
	let storageId: string | undefined = void 0;
	const lifecycle = registerPiAuthoringLifecycle(pi, {
		workspaceId: standaloneWorkspaceId,
		createOptions: { loadLibraries: loadFixtureLibraries },
		openStore: async () => {
			const root = await StoreRoot.open(join(agentDir, "artefacts"));
			({ storageId } = root.identity);
			return root;
		},
		onDiagnostic: (error) => {
			writeDiagnostic(error.message);
		},
		composition: {
			nativeReview: { pointIo: nodePiSavedPointIo },
			staticPreview: {
				viewerId: randomUUID,
				prepareLaunch: (signal) => prepareDesktopPreview(signal, handoff, context?.cwd),
				start: nativeViewerStart(
					() => context,
					() => lifecycle.current(),
					{
						monotonicNow: () => performance.now(),
						scheduleExpiry: (expire, delayMs) => {
							const timer = setTimeout(expire, delayMs);
							const expireReview = (message: unknown) => {
								if (typeof message === "object" && message !== null && "expireReview" in message) {
									expire();
									process.send?.({ kind: "expired", value: true });
								}
							};
							process.on("message", expireReview);
							return () => {
								process.off("message", expireReview);
								clearTimeout(timer);
							};
						},
					},
				),
			},
		},
	});
	const answer = async (message: unknown) => {
		if (
			typeof message !== "object" ||
			message === null ||
			!("answer" in message) ||
			typeof message.answer !== "string" ||
			!("selection" in message)
		) {
			return;
		}
		const runtime = lifecycle.current();
		if (!context || !runtime || storageId === undefined) {
			throw new Error("No active review");
		}
		const operation = {
			storageId,
			sessionId: context.sessionManager.getSessionId(),
			consumerId: "browser-review-test",
			operationId: newOperationId(),
		};
		const review = await nativeReviewCommands(runtime).admit(context, message.selection);
		const { items } = await review.documentAnnotations(
			{},
			{
				signal: review.signal,
				requireCurrent: () => {
					review.requireRecipient();
				},
			},
		);
		const [row] = items;
		if (row?.feedback?.status !== "sent") {
			throw new Error("Expected a sent question");
		}
		const { text } = await review.answer(operation, {
			annotationId: row.id,
			batchId: row.feedback.batchId,
			text: message.answer,
		});
		process.send?.({ kind: "answered", value: text });
	};
	process.on("message", (message: unknown) => {
		void answer(message);
	});
	return lifecycle;
});
