import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";

import { CheckUnavailableError } from "../service/preview-checks.ts";
import type { PreviewCheckHost } from "../service/preview-checks.ts";
import { CheckResources, startCheckPreview } from "./check-preview.ts";
import { InteractivePreviewUnavailableError } from "./inert-preview.ts";
import { managedChromium } from "./managed-chromium.ts";
import { saveCheckImages } from "./node-check-images.ts";

export function nodePreviewChecks(
	temporaryRoot: string,
	executablePath?: string,
	environment?: () => Readonly<NodeJS.ProcessEnv>,
): PreviewCheckHost {
	const managed = managedChromium("browser check", executablePath, environment);

	return {
		deadline: managed.deadline,
		async open({ publication, readLibraries }, signal, remaining, retain) {
			signal.throwIfAborted();
			managed.requireHeadlessLocalBrowser();
			await using resources = new CheckResources(retain);
			const preview = await startCheckPreview(publication, readLibraries, undefined, (resource) => {
				resources.add(resource);
			}).catch((error: unknown) => {
				if (error instanceof InteractivePreviewUnavailableError) {
					throw new CheckUnavailableError(error.message, { cause: error });
				}
				throw error;
			});
			const profile = await mkdtempDisposable(join(temporaryRoot, "pi-artefacts-browser-"));
			resources.add({ close: () => profile.remove() });
			managed.requireHeadlessLocalBrowser();
			const { capturePreview } = await import("./capture-preview.ts");
			const browser = await managed.launch(profile.path, signal, remaining);
			const release = resources.transfer();
			let stopped = false;
			return {
				capture: (view, scroll) => capturePreview(browser, preview.url, view, scroll),
				async close() {
					if (!stopped) {
						await browser.close();
						stopped = true;
					}
					await release();
				},
			};
		},
		save: (report, retain) => saveCheckImages(report, temporaryRoot, retain),
	};
}
