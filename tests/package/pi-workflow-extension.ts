import assert from "node:assert/strict";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { createStandaloneArtefacts } from "../../src/extension.ts";
import { handoffFixture } from "./workflow-handoff.ts";

function isExtension(
	value: unknown,
): value is { readonly createStandaloneArtefacts: typeof createStandaloneArtefacts } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createStandaloneArtefacts" in value &&
		typeof value.createStandaloneArtefacts === "function"
	);
}

export default async function workflow(pi: Readonly<ExtensionAPI>) {
	const installed = new URL("node_modules/pi-artefacts/src/extension.ts", import.meta.url);
	const extension: unknown = await import(installed.href);
	assert.ok(isExtension(extension));
	const handoff = handoffFixture((url) => {
		process.send?.({ kind: "launched", value: url });
	});
	extension.createStandaloneArtefacts(handoff)(pi);
}
