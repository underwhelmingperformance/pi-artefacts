import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { env, execPath, platform, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import { debuglog } from "node:util";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { DesktopHandoffError, handoffDesktopUrl, handoffPrivateReviewUrl } from "./pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "./pi/desktop-url-handoff.ts";
import { registerNativePiAuthoring, ViewerCleanupError } from "./pi/native-authoring.ts";
import { bindPrivateReviewPresenter } from "./pi/private-review-commands.ts";
import type { LocalApprovalHost } from "./server/local-approval.ts";
import { createNodeAppDataGrantApprovalPresenter } from "./server/node-app-data-grant-approval.ts";
import { createNodePrivateReviewFormPresenter } from "./server/node-private-review-form.ts";
import { createNodeRemovalApprovalPresenter } from "./server/node-removal-approval.ts";
import type { StoreRootOptions } from "./storage/store-root.ts";

interface StandaloneArtefactOptions {
	readonly storeOptions?: StoreRootOptions;
	readonly writeDiagnostic?: (message: string) => void;
}

function writeLocalDiagnostic(message: string): void {
	stderr.write(`pi-artefacts: ${message}\n`);
}

export function createStandaloneArtefacts(
	handoff: DesktopHandoffDependencies,
	getAgentDir?: () => string,
	{ storeOptions, writeDiagnostic = writeLocalDiagnostic }: StandaloneArtefactOptions = {},
) {
	return (pi: Readonly<ExtensionAPI>) => {
		let workspace: string | undefined = void 0;
		pi.on("session_start", (_event, ctx) => {
			workspace = ctx.cwd;
		});
		const open: LocalApprovalHost["open"] = (url, signal, requireCurrent) =>
			handoffDesktopUrl(url, signal, handoff, workspace, requireCurrent);
		const approvalHost: LocalApprovalHost = {
			open: (url, signal, requireCurrent) =>
				handoffDesktopUrl(url, signal, handoff, workspace, requireCurrent, () => {
					const reason: unknown = signal.reason;
					return Error.isError(reason) ? reason : new DesktopHandoffError("cancelled");
				}),
			monotonicNow: () => performance.now(),
			scheduleExpiry: (expire, delayMs) => {
				const timer = setTimeout(expire, delayMs);
				return () => {
					clearTimeout(timer);
				};
			},
		};
		const presentGrant = createNodeAppDataGrantApprovalPresenter(approvalHost);
		bindPrivateReviewPresenter(
			pi,
			createNodePrivateReviewFormPresenter({
				...approvalHost,
				open: (url, signal, requireCurrent) => handoffPrivateReviewUrl(url, signal, handoff, workspace, requireCurrent),
			}),
		);
		return registerNativePiAuthoring(pi, {
			onDiagnostic: (error) => {
				if (error instanceof ViewerCleanupError) {
					writeDiagnostic(error.message);
				}
			},
			...(getAgentDir === undefined ? {} : { getAgentDir }),
			...(storeOptions === undefined ? {} : { storeOptions }),
			composition: {
				staticPreview: { launch: open },
				appDataRemoval: {
					onDiagnostic: () => {
						writeDiagnostic("Application data removal reported an internal diagnostic.");
					},
				},
			},
			viewerCommentTiming: { monotonicNow: approvalHost.monotonicNow, scheduleExpiry: approvalHost.scheduleExpiry },
			presentAppDataRemoval: createNodeRemovalApprovalPresenter(approvalHost),
			presentAppDataGrant: (request) =>
				presentGrant({
					...request,
					diagnose: () => {
						writeDiagnostic("Application data grant review reported an internal diagnostic.");
					},
				}),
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
