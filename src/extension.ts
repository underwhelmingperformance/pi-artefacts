import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerNativePiAuthoring } from "./pi/native-authoring.ts";

export default function artefacts(pi: Readonly<ExtensionAPI>): void {
	registerNativePiAuthoring(pi);
}
