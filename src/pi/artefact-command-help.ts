import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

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
	help: "Choose a task for instructions and examples",
};

const tasks = [
	{
		topic: "open",
		title: "Open or search for an artefact",
		command: "/artefacts",
		lines: [
			"Choose a title on this branch to open it in your browser.",
			"/artefacts open is a shortcut to recent work.",
			"/artefacts open solar corona searches this workspace.",
			"Use /artefacts list for JSON options.",
			"/artefacts open {example} searches for the literal text {example}.",
			"To comment, choose Open for review when this branch selects that version.",
			"/artefacts close revokes access for every tab using the same viewer URL.",
		],
	},
	{
		topic: "list",
		title: "Browse versions and the library",
		command: "/artefacts list",
		lines: [
			"/artefacts list shows this session. Pick a title to see its versions.",
			"/artefacts list solar corona searches this workspace.",
			"The browser library opens saved versions read-only.",
			"/artefacts gallery opens the library for this session.",
			"Try /artefacts gallery workspace or /artefacts gallery global.",
			"Browsing leaves the version on this branch unchanged.",
			"Ask Pi to select a version, attach a reference or make an editable copy.",
		],
	},
	{
		topic: "review",
		title: "Comment or use the separate form",
		command: "/artefacts-review",
		lines: [
			"Use /artefacts to open a version that allows comments on this branch.",
			"To pair the script-free form, type the code from your browser in Pi.",
			"/artefacts-review edits a private draft.",
			"/artefacts-review discard asks before discarding a private draft.",
			"/artefacts-review annotate adds a private comment on the whole page.",
			"Ask Pi requests a reply. Send for later shares without asking for a reply.",
		],
	},
	{
		topic: "data",
		title: "Manage local documents and access",
		command: "/artefacts data",
		lines: [
			"Choose a title to check how many local documents it has.",
			"/artefacts data-backup exports the documents to a private JSON file.",
			"/artefacts data-grant lets you grant or revoke agent read access.",
			"Revoking access leaves previously shared values in the conversation.",
			"/artefacts data-remove asks before deleting documents across all versions.",
		],
	},
	{
		topic: "usage",
		title: "Check storage and remove temporary files",
		command: "/artefacts usage",
		lines: [
			"/artefacts usage shows storage for this session.",
			"Try /artefacts usage workspace or /artefacts usage global.",
			"/artefacts cleanup lists temporary draft copies for removal.",
			"/artefacts cleanup publications lists temporary publication files.",
			"/artefacts config shows the storage directory.",
			"/artefacts config storageRoot /absolute/path changes it after /reload.",
			"Save private comments first. Reload revokes viewer and data access.",
		],
	},
	{
		topic: "clone",
		title: "Switch branches or copy work",
		command: "/clone",
		lines: [
			"Save private comments before switching branches, cloning or reloading.",
			"These actions revoke viewer URLs and data permissions.",
			"/clone creates an independent draft at the end of a saved conversation.",
			"For published work, choose whether to copy unpublished changes.",
			"Resume a private draft at the same point in the original conversation.",
			"Choose the same version on that branch.",
		],
	},
];

const taskLabels = tasks.map(({ title, command }) => `${title} · ${command}`);

export async function showHelp(topic: string, ctx: ReadonlyDeep<ExtensionCommandContext>): Promise<void> {
	const { ui, signal } = ctx;
	const current = () =>
		ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === signal && signal?.aborted !== true;
	if (!current()) {
		return;
	}

	const options = signal === undefined ? undefined : { signal };
	let index = tasks.findIndex((task) => task.topic === topic);
	if (index < 0) {
		const heading = topic === "" ? "Artefact help" : "Unknown help topic";
		const choice = await ui.select(
			`${heading} · Choose a task for instructions and examples\nPgUp/PgDn scroll the conversation in fullscreen mode.`,
			[...taskLabels],
			options,
		);
		if (choice === undefined || !current()) {
			return;
		}
		index = taskLabels.indexOf(choice);
	}

	const task = tasks[index];
	if (!task) {
		return;
	}
	const back = "Back to tasks";
	const choice = await ui.select([taskLabels[index], ...task.lines].join("\n"), [back, "Close help"], options);
	if (choice === back && current()) {
		await showHelp("", ctx);
	}
}

const argumentsByAction = {
	...Object.fromEntries(tasks.map((task) => [`help ${task.topic}`, task.title])),
	"usage session": "Show usage for this session",
	"usage workspace": "Show usage for this workspace",
	"usage global": "Show usage for all workspaces",
	"gallery session": "Browse this session",
	"gallery workspace": "Browse this workspace",
	"gallery global": "Browse all workspaces",
	"config storageRoot": "Set the storage directory for the next reload",
	"cleanup publications": "Review publication staging files for removal",
};

function completions(candidates: Readonly<Record<string, string>>, text: string): AutocompleteItem[] {
	return Object.entries(candidates)
		.filter(([value]) => value.startsWith(text))
		.map(([value, description]) => ({ value, label: value, description }));
}

export function completeArtefacts(prefix: string): AutocompleteItem[] {
	const text = prefix.trimStart();
	return completions(text.includes(" ") ? argumentsByAction : actions, text);
}

export function completeReview(prefix: string): AutocompleteItem[] {
	return completions(
		{
			annotate: "Add a private comment on the whole page",
			discard: "Discard a private draft after confirmation",
		},
		prefix.trimStart(),
	);
}

function unknownAction(action: string): string {
	if (action === "review") {
		return "Use /artefacts-review for the separate form or /artefacts help review for instructions.";
	}
	const candidates = completeArtefacts(action.slice(0, 2)).filter(({ value }) => value !== "help");
	if (candidates.length === 0) {
		return "Unknown action. Use /artefacts help for examples or press Tab after /artefacts and a space.";
	}
	const suggestions = candidates.map(({ value }) => `/artefacts ${value}`);
	return `Unknown action. Try ${suggestions.join(", ")} or /artefacts help.`;
}

const machineHelp = [
	"The picker, browser, cleanup, data and /artefacts-review commands require the Pi terminal.",
	"/artefacts list · List artefacts in this session",
	'/artefacts list {"scope":"workspace","query":"solar corona"} · Search this workspace',
	"If value.nextCursor is present, keep the same scope and query.",
	'Replace "<cursor>" including its quotes with JSON.stringify(value.nextCursor).',
	'/artefacts list {"scope":"workspace","query":"solar corona","cursor":"<cursor>"}',
	`/artefacts usage · ${actions.usage}`,
	'/artefacts usage {"scope":"workspace"} · Show usage for this workspace',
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
		return { ok: true, message: machineHelp };
	}
	const [action] = text.split(" ", 1);
	if (action === undefined || action === "help" || !Object.hasOwn(actions, action)) {
		return {
			ok: false,
			message: interactive
				? unknownAction(action ?? "")
				: "Unknown action. Try /artefacts list, usage, config or help.",
		};
	}
	return void 0;
}
