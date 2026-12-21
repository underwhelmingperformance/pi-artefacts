import { isDeepStrictEqual } from "node:util";

import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { DraftConflictError } from "../domain/draft.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import { Drafts } from "../storage/drafts.ts";
import type { DraftsOptions } from "../storage/drafts.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import type { PiProjectedBinding } from "./active-branch-binding-projection.ts";
import { previewTitle } from "./artefact-title.ts";
import { cloneParent } from "./clone-parent.ts";

export interface ApprovedDraft {
	readonly files: OwnedFiles;
	readonly warn: () => void;
}

export type ChooseDraft = (
	root: StoreRoot,
	source: PiProjectedBinding,
	signal: Readonly<AbortSignal>,
) => Promise<ApprovedDraft | undefined>;
export type PrepareClone = () => Promise<ChooseDraft | undefined>;

interface DraftPreview {
	readonly title: string;
	readonly version: number;
	readonly files: OwnedFiles;
	readonly count: number;
	readonly blank: boolean;
}

function capture(
	root: StoreRoot,
	source: PiProjectedBinding,
	options: DraftsOptions | undefined,
	signal: Readonly<AbortSignal>,
): Promise<DraftPreview | undefined> | undefined {
	const { binding } = source;
	const { draft, selectedVersion } = binding;
	if (!draft || !selectedVersion) {
		return undefined;
	}
	return root.run(async (scope): Promise<DraftPreview | undefined> => {
		const drafts = new Drafts(root, options);
		const inspected = await drafts.inspect({ id: draft.id }, scope);
		const owner = inspected.birthOwner;
		if (
			!isDeepStrictEqual(inspected.draft, draft) ||
			owner.artefactId !== binding.artefactId ||
			owner.bindingId !== binding.id ||
			owner.sessionId !== binding.feedback.sessionId
		) {
			throw new DraftConflictError(draft.id);
		}
		const version = await root.publications(scope).version(selectedVersion);
		if (!version) {
			return undefined;
		}
		const files = await drafts.collect({ id: draft.id, owner }, scope, inspected.format);
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(files), root.fileLimits);
		if (inventory.digest === version.sha256) {
			return undefined;
		}
		return {
			files,
			title: version.title,
			version: selectedVersion.version,
			count: inventory.files.length,
			blank: inventory.files.length === 1 && inventory.totalBytes === 0,
		};
	}, signal);
}

export function prepareClone(
	event: Readonly<SessionStartEvent>,
	ctx: ReadonlyDeep<ExtensionContext>,
	read: ((path: string) => Promise<string>) | undefined,
	options: DraftsOptions | undefined,
): PrepareClone | undefined {
	if (event.reason !== "fork" || !read || ctx.mode !== "tui" || !ctx.hasUI) {
		return undefined;
	}
	const { ui, sessionManager } = ctx;
	return async (): Promise<ChooseDraft | undefined> => {
		const parent = await cloneParent(event, sessionManager, read);
		if (parent === undefined) {
			return undefined;
		}
		return async (root, source, signal): Promise<ApprovedDraft | undefined> => {
			const current = () =>
				!signal.aborted && ctx.mode === "tui" && ctx.ui === ui && ctx.sessionManager === sessionManager;
			if (
				source.reference.operation.sessionId !== parent ||
				source.binding.feedback.sessionId !== parent ||
				!current()
			) {
				return undefined;
			}
			try {
				const snapshot = await capture(root, source, options, signal);
				if (!snapshot || !current()) {
					return undefined;
				}
				const { count, version, files, title } = snapshot;
				const copy = snapshot.blank
					? "Copy the empty working draft (blank index.html)"
					: `Copy the working draft with unpublished changes (${count} ${count === 1 ? "file" : "files"})`;
				const choice = await ui.select(
					`Clone ${previewTitle(title)} · ${source.binding.id.slice(-8)}`,
					[`Start from version ${version}`, copy],
					{ signal: AbortSignal.any([signal]), blockedKind: "permission" },
				);
				if (choice !== copy || !current()) {
					return undefined;
				}
				return {
					files,
					warn: () => {
						if (current()) {
							ui.notify(
								`Pi could not confirm the draft copy for ${previewTitle(title)}. Check the clone before editing. If you reload now, the clone may use the published version.`,
								"warning",
							);
						}
					},
				};
			} catch {
				if (current()) {
					ui.notify("Could not check the working draft. The clone will use the published version.", "warning");
				}
				return undefined;
			}
		};
	};
}
