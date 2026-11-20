import { isAbsolute, resolve } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { InputValidationError } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";

export function standaloneWorkspaceId(ctx: Readonly<Pick<ExtensionContext, "cwd">>): string {
	const cwd = parsePublicationScope({ sessionId: ctx.cwd, consumerId: "artefact-tool" }).sessionId;
	if (!isAbsolute(cwd)) {
		throw new InputValidationError("Standalone workspace requires an absolute Pi session directory.");
	}
	// Absolute input makes lexical resolution independent of process.cwd(), Git and filesystem aliases.
	return resolve(cwd);
}
