import { isAbsolute } from "node:path";

import { CURRENT_SESSION_VERSION, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, SessionEntry, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { BINDING_MUTATION_REFERENCE_TYPE, PUBLICATION_REFERENCE_TYPE } from "./registry-reference.ts";
import { checkedPiAncestry } from "./saved-point.ts";

type Branch = readonly ReadonlyDeep<SessionEntry>[];

function matchesBranch(parent: Branch, child: Branch): boolean {
	// Pi recreates labels at the end and redirects compaction boundaries to the next retained entry.
	const replacements = new Map<string, string>();
	const pending: string[] = [];
	let index = 0;
	for (const entry of parent) {
		if (entry.type === "label") {
			pending.push(entry.id);
			continue;
		}
		for (const id of pending) {
			replacements.set(id, entry.id);
		}
		pending.length = 0;
		const expected = { ...entry, parentId: child[index]?.parentId };
		if (expected.type === "compaction") {
			expected.firstKeptEntryId = replacements.get(expected.firstKeptEntryId) ?? expected.firstKeptEntryId;
		}
		if (JSON.stringify(expected) !== JSON.stringify(child[index])) {
			return false;
		}
		index += 1;
	}
	// Other extensions may already have appended metadata in their session_start handlers.
	return child
		.slice(index)
		.every(
			(entry) =>
				entry.type === "label" ||
				entry.type === "session_info" ||
				entry.type === "model_change" ||
				entry.type === "thinking_level_change" ||
				(entry.type === "custom" &&
					entry.customType !== BINDING_MUTATION_REFERENCE_TYPE &&
					entry.customType !== PUBLICATION_REFERENCE_TYPE),
		);
}

function savedParent(content: string, cwd: string, childId: string, child: Branch): string | undefined {
	const [header, ...entries] = parseSessionEntries(content);
	if (
		header?.type !== "session" ||
		header.version !== CURRENT_SESSION_VERSION ||
		header.cwd !== cwd ||
		typeof header.id !== "string" ||
		header.id.length === 0 ||
		header.id === childId ||
		entries.length + 1 !== content.trim().split("\n").length
	) {
		return undefined;
	}

	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (
			entry.type === "session" ||
			typeof entry.id !== "string" ||
			entry.id.length === 0 ||
			byId.has(entry.id) ||
			(entry.parentId !== null && !byId.has(entry.parentId))
		) {
			return undefined;
		}
		byId.set(entry.id, entry);
	}
	const tip = entries.at(-1);
	if (tip === undefined) {
		return undefined;
	}
	const branch = checkedPiAncestry({ getEntry: (id) => byId.get(id) }, tip.id);
	return matchesBranch(branch, child) ? header.id : undefined;
}

export async function cloneParent(
	event: Readonly<SessionStartEvent>,
	manager: ExtensionContext["sessionManager"],
	read: (path: string) => Promise<string>,
): Promise<string | undefined> {
	const { previousSessionFile } = event;
	if (event.reason !== "fork" || previousSessionFile === undefined || !isAbsolute(previousSessionFile)) {
		return undefined;
	}

	try {
		const file = manager.getSessionFile();
		const header = manager.getHeader();
		if (
			file === undefined ||
			!isAbsolute(file) ||
			file === previousSessionFile ||
			header?.parentSession !== previousSessionFile ||
			header.version !== CURRENT_SESSION_VERSION ||
			header.cwd !== manager.getCwd() ||
			header.id.length === 0 ||
			header.id !== manager.getSessionId()
		) {
			return undefined;
		}

		const content = await read(previousSessionFile);
		const child = checkedPiAncestry(manager, manager.getLeafId());
		if (
			manager.getSessionFile() !== file ||
			manager.getHeader() !== header ||
			child.length !== manager.getEntries().length ||
			!child.some(
				(entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
			)
		) {
			return undefined;
		}
		return savedParent(content, header.cwd, header.id, child);
	} catch {
		return undefined;
	}
}
