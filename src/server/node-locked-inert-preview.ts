import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

import type { CheckedPublishedReader } from "./inert-preview.ts";
import { startLockedInertPreview } from "./locked-inert-preview.ts";
import type { LockedInertPreview } from "./locked-inert-preview.ts";
import { listenNodeLoopback } from "./node-inert-preview.ts";
import { createNodeChromiumProfile, launchNodeLockedChromium } from "./node-locked-chromium.ts";
import { startNodeLockedPreviewProxy } from "./node-locked-preview-proxy.ts";

/** Private composition only; not registered as a tool action or an active-browser admission path. */
export function startNodeLockedInertPreview(
	ref: unknown,
	signal: Readonly<AbortSignal>,
	reader: CheckedPublishedReader,
	executablePath: string,
): Promise<LockedInertPreview> {
	return startLockedInertPreview(ref, signal, {
		readPublished: reader.readPublished,
		listen: listenNodeLoopback,
		capability: () => randomBytes(32).toString("hex"),
		createProfile: () => createNodeChromiumProfile(tmpdir()),
		startProxy: startNodeLockedPreviewProxy,
		launch: (input) => launchNodeLockedChromium(executablePath, input),
	});
}
