import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { env, execPath, platform } from "node:process";
import { fileURLToPath } from "node:url";
import { debuglog } from "node:util";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { handoffDesktopUrl } from "./pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "./pi/desktop-url-handoff.ts";
import { registerNativePiAuthoring } from "./pi/native-authoring.ts";

export function createStandaloneArtefacts(handoff: DesktopHandoffDependencies, getAgentDir?: () => string) {
	return (pi: Readonly<ExtensionAPI>) => {
		let workspace: string | undefined = void 0;
		pi.on("session_start", (_event, ctx) => {
			workspace = ctx.cwd;
		});
		return registerNativePiAuthoring(pi, {
			...(getAgentDir === undefined ? {} : { getAgentDir }),
			composition: {
				staticPreview: {
					launch: (url, signal, requireCurrent) => handoffDesktopUrl(url, signal, handoff, workspace, requireCurrent),
				},
			},
		});
	};
}

const childProcessDebug = debuglog("child_process");
const registerStandaloneArtefacts = createStandaloneArtefacts({
	platform,
	nodeExecutable: execPath,
	bootstrapPath: () =>
		fileURLToPath(new URL("dist/node/pi/desktop-url-exec.js", import.meta.resolve("pi-artefacts/package.json"))),
	spawn: (command, args, options) => spawn(command, args, { ...options, stdio: [...options.stdio] }),
	childProcessDebugEnabled: () => childProcessDebug.enabled,
	environment: () => env,
	realpath,
	isDirectory: async (path) => {
		try {
			const info = await stat(path);
			return info.isDirectory();
		} catch {
			return false;
		}
	},
	isExecutableFile: async (path) => {
		try {
			await access(path, constants.X_OK);
			const info = await stat(path);
			return info.isFile();
		} catch {
			return false;
		}
	},
});

export default function artefacts(pi: Readonly<ExtensionAPI>): void {
	registerStandaloneArtefacts(pi);
}
