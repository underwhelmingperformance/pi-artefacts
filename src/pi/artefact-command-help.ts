import type { AutocompleteItem } from "@earendil-works/pi-tui";

const actions = {
	open: "Open recent work or search this workspace with literal text",
	list: "Browse history in this session",
	gallery: "Browse this session in your browser",
	close: "Revoke a viewer URL for all its tabs",
	config: "Check the storage directory",
	usage: "Show artefact storage usage",
	cleanup: "Review temporary draft copies for removal",
	data: "Inspect application data",
	"data-backup": "Back up application data",
	"data-grant": "Review agent access to application data",
	"data-remove": "Review removal of application data",
	help: "Show commands and explain how to reopen work",
};

const argumentsByAction = {
	"usage session": "Show usage for this session",
	"usage workspace": "Show usage for this workspace",
	"usage global": "Show usage for all workspaces",
	"gallery session": "Browse this session",
	"gallery workspace": "Browse this workspace",
	"gallery global": "Browse all workspaces",
	"config storageRoot": "Set the storage directory for the next reload",
	"cleanup publications": "Review publication staging files for removal",
};

export function completeArtefacts(prefix: string): AutocompleteItem[] {
	const text = prefix.trimStart();
	const candidates = text.includes(" ") ? argumentsByAction : actions;
	return Object.entries(candidates)
		.filter(([value]) => value.startsWith(text))
		.map(([value, description]) => ({ value, label: value, description }));
}

const artefactHelp = [
	"Use /artefacts to reopen recent work or search this workspace.",
	...Object.entries(actions).map(([action, description]) => `/artefacts ${action} · ${description}`),
	`/artefacts cleanup publications · ${argumentsByAction["cleanup publications"]}`,
	"To comment, choose a publication on this branch or Open for review in a search result.",
	"Search this workspace with /artefacts open solar corona or /artefacts list solar corona.",
	"/artefacts open {example} searches for the literal text {example}. Use /artefacts list for JSON options.",
	"Library in browser opens /artefacts gallery workspace. Search results offer review when this branch selects the same version. The browser library opens versions read-only.",
	"Choose a scope with /artefacts gallery or /artefacts usage followed by session, workspace or global.",
	"Browsing leaves the conversation selection unchanged. Ask Pi to select a version, attach a reference or make an editable copy.",
	"/clone creates an independent draft. For published work, choose whether to copy unpublished changes.",
	"Save private comments before cloning, switching branches or reloading. These actions revoke viewer URLs and data permissions.",
	"Reopen the original conversation and version to resume saved private drafts.",
].join("\n");

const machineHelp = [
	"The interactive picker and browser commands require the Pi terminal.",
	"/artefacts list · List artefacts in this session",
	'/artefacts list {"scope":"workspace","query":"solar corona"} · Search this workspace',
	`/artefacts usage · ${actions.usage}`,
	`/artefacts config · ${actions.config}`,
	`/artefacts config storageRoot <absolute path> · ${argumentsByAction["config storageRoot"]}`,
].join("\n");

export function commandHelp(
	text: string,
	interactive: boolean,
): { readonly ok: boolean; readonly message: string } | undefined {
	if (text === "") {
		if (interactive) {
			return void 0;
		}
		return {
			ok: true,
			message: "The interactive picker requires the Pi terminal. Use /artefacts list, config or help in this mode.",
		};
	}
	if (text === "help") {
		return { ok: true, message: interactive ? artefactHelp : machineHelp };
	}
	const [action] = text.split(" ", 1);
	if (action === undefined || action === "help" || !Object.hasOwn(actions, action)) {
		return {
			ok: false,
			message: interactive
				? "Unknown action. Use /artefacts to find work or /artefacts help for commands."
				: "Unknown action. Try /artefacts list, usage, config or help.",
		};
	}
	return void 0;
}
