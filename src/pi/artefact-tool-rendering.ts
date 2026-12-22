import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { dataFields } from "../domain/input-errors.ts";
import { interruptsPreviewCheck } from "../domain/preview-check.ts";
import { comment, label, terminalDetail } from "./artefact-terminal-text.ts";
import { isSavedSubject, requireOutputShape, shotCount } from "./artefact-tool-schema.ts";
import type { ArtefactToolOutput } from "./artefact-tool-schema.ts";

type Success = Extract<ArtefactToolOutput, { ok: true }>;
type Failure = Extract<ArtefactToolOutput, { ok: false }>["error"];
type Operation = Extract<Success, { action: "operation" | "reconcile" }>["value"];
type Check = Extract<Success, { action: "check" }>["value"];

const progress = new Map<string, string>([
	["create", "Creating draft"],
	["attach", "Attaching artefact"],
	["checkout", "Selecting version"],
	["publish", "Publishing"],
	["open", "Preparing preview"],
	["check", "Checking preview"],
	["answer", "Sending reply"],
	["bindings", "Listing artefacts on this branch"],
	["list", "Listing artefacts"],
	["versions", "Listing published versions"],
	["operations", "Listing operations"],
	["operation", "Checking operation"],
	["reconcile", "Recovering operation"],
	["read", "Reading publication"],
]);

function field(input: unknown, key: string): unknown {
	try {
		return dataFields(input).get(key);
	} catch {
		return undefined;
	}
}

const remedies: Record<Failure["code"], string> = {
	invalid_input: "Invalid request · Ask Pi to check the request and start a fresh search if needed.",
	conflict: "Conflict · Check the current version and recent operations before retrying.",
	source_changed: "The source changed · Review the latest draft before publishing.",
	limit_exceeded: "Request too large · Ask Pi to reduce the request.",
	missing: "Item not found · Browse available artefacts with /artefacts list.",
	stale_runtime: "The session changed · Return to the original conversation and check recent operations.",
	session_busy: "Pi is busy · Check recent operations when Pi is idle.",
	binding_pending: "Conversation update pending · Ask Pi to reconcile the saved operation.",
	owner_unavailable: "The original session is unavailable · Reopen it and check recent operations.",
	browser_unavailable: "Browser unavailable · Check the browser setup and try again.",
	cancelled: "Cancelled · Check recent operations before retrying.",
	timeout: "Timed out · Check recent operations before retrying.",
	io: "Storage unavailable · Check the storage location with /artefacts config.",
	unavailable: "Result unavailable · Ask Pi to check recent operations before retrying.",
	incompatible: "Incompatible request · Check the installed extension and storage format.",
	ambiguous: "Outcome uncertain · Ask Pi to check recent operations before retrying.",
};

const pendingUpdate = " · Conversation update pending · Ask Pi to reconcile it.";

function publicationSummary(version: Extract<Success, { action: "publish" }>["value"]["version"], expanded: boolean) {
	return [
		"Published locally",
		label(version.title, expanded),
		`v${version.ref.version}`,
		version.ref.version > 1 && label(version.versionDescription, expanded),
		version.appData === true && "Document access needs approval for each run",
	]
		.filter(Boolean)
		.join(" · ");
}

function operationSummary(operation: Operation, expanded: boolean) {
	const labels = { create: "Draft", attach: "Attachment", checkout: "Version selection", publish: "Publication" };
	const action = labels[operation.kind];
	if (operation.status === "failed") {
		return `${action} failed · ${remedies[operation.error.code]}`;
	}
	if (operation.status === "pending") {
		const next = {
			"awaiting-branch": "Return to the original branch.",
			"needs-confirmation": "Review the operation before continuing.",
			capturing: "Wait for the files to be saved.",
			recovering: "Check the operation again before retrying.",
		};
		return `${action} pending · ${next[operation.phase]}`;
	}
	const saved =
		operation.kind === "publish" ? publicationSummary(operation.receipt.version, expanded) : `${action} saved`;
	return saved + (operation.receipt.registry.status === "pending" ? pendingUpdate : " · Conversation updated");
}

function quantity(count: number, noun: string) {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function checkSummary(report: Check, expanded: boolean) {
	if (report.status === "unavailable") {
		return `Checks unavailable · v${report.ref.version} · ${comment(report.reason, expanded)} If Chromium is missing, run pnpm exec playwright-core install chromium in the extension checkout.`;
	}
	const layouts = new Set<string>();
	let uncertain = report.omittedDiagnostics > 0;
	for (const { viewport, scheme } of report.diagnostics) {
		if (viewport === undefined || scheme === undefined) {
			uncertain = true;
			continue;
		}
		layouts.add(`${viewport.width}×${viewport.height} ${scheme}`);
	}
	let issues = uncertain || report.status === "incomplete" ? "Issue count unavailable" : "No issues found";
	if (layouts.size > 0) {
		issues = `${uncertain ? "at least " : ""}${layouts.size} with issues`;
	}
	const verb = report.status === "complete" ? "checked" : "attempted";
	const heading = `v${report.ref.version} · ${shotCount} layouts ${verb} · ${issues}`;
	const advice = {
		"console-error": "Check the page script.",
		"console-warning": "Review the browser warning.",
		"blocked-load": "Use files in the artefact or its offline libraries.",
		overflow: "Adjust the layout to fit this screen.",
		"load-timeout": "Page load timed out. Check page startup and retry.",
		"measurement-failed": "Check the page layout and retry.",
		"bridge-missing": "Check the page scripts and retry.",
	};
	const diagnostics = report.diagnostics.map(({ viewport, scheme, kind }) => {
		const size = viewport === undefined ? "" : `${viewport.width}×${viewport.height}`;
		return [[size, scheme].filter(Boolean).join(" "), advice[kind]].filter(Boolean).join(" · ");
	});
	if (expanded) {
		return [
			heading,
			...diagnostics,
			...(report.omittedDiagnostics === 0 ? [] : [`${report.omittedDiagnostics} more omitted.`]),
		].join("\n");
	}
	const index =
		report.status === "incomplete" ? report.diagnostics.findIndex(({ kind }) => interruptsPreviewCheck(kind)) : 0;
	const first = diagnostics[index];
	if (first !== undefined) {
		return `${heading} · ${first}`;
	}
	return report.status === "incomplete" ? `${heading} · Failure details unavailable. Retry the page check.` : heading;
}

function launchAdvice(value: Extract<Success, { action: "open" }>["value"]): string {
	if (value.launch === "opened") {
		return "";
	}
	if (value.kind === "gallery") {
		return ` · ${value.instruction}`;
	}
	if (value.kind === "binding") {
		return " · Use /artefacts and choose the publication on this branch.";
	}
	return value.launch === "not-requested"
		? " · Ask Pi to open this exact version."
		: " · Check your browser setup and ask Pi to reopen this version.";
}

function success(output: Success, details: unknown, expanded: boolean): string {
	const { action, value } = output;
	const rawSubject = field(details, "subject");
	const saved = isSavedSubject(rawSubject) ? rawSubject : undefined;
	const subject = saved !== undefined && "version" in saved ? saved : undefined;
	const display = (text: unknown) => label(text, expanded);
	const target = subject === undefined ? undefined : `${display(subject.text)} · v${subject.version}`;
	switch (action) {
		case "create":
		case "attach":
		case "checkout":
		case "publish": {
			const status = value.registry.status === "pending" ? pendingUpdate : "";
			if (action === "publish") {
				const next = status || " · Open with /artefacts";
				return publicationSummary(value.version, expanded) + next;
			}
			if (action === "create") {
				const title = saved !== undefined && "title" in saved ? ` · ${display(saved.title)}` : "";
				return `Created draft${title}${status}`;
			}
			const selected = value.binding.selectedVersion;
			const source =
				selected?.version ?? (saved !== undefined && "sourceVersion" in saved ? saved.sourceVersion : undefined);
			const version = source === undefined ? "the published version" : `v${source}`;
			if (action === "checkout") {
				return `Selected ${target ?? version}${status}`;
			}
			const outcome = selected === undefined ? "Made an editable copy of" : "Attached a reference to";
			return `${outcome} ${target ?? version}${status}`;
		}
		case "open": {
			const launch = {
				opened: "Browser launch requested",
				failed: "Browser launch failed",
				unavailable: "Browser launch unavailable",
				"not-requested": "Browser launch not requested",
			};
			const next = launchAdvice(value);
			if (value.kind === "gallery") {
				return `Read-only library · ${launch[value.launch]}${next}`;
			}
			const access = value.access === "comment-controls" ? "Comment controls" : "Read-only";
			const message = `${display(value.title)} · v${value.ref.version} · ${access} · ${launch[value.launch]}${next}`;
			if (!expanded) {
				return message;
			}
			const execution =
				value.launch === "opened" && value.kind === "version"
					? "Scripts are off. This preview stays on the requested version."
					: "Scripts are off.";
			return `${message}\n${execution}`;
		}
		case "check": {
			return checkSummary(value, expanded);
		}
		case "answer": {
			const recipient =
				subject === undefined ? "Sent reply" : `Replied to “${comment(subject.text, expanded)}” on v${subject.version}`;
			const reply = comment(value.text, expanded);
			return expanded ? `${recipient}\nReply · ${reply}` : `${recipient} · ${reply}`;
		}
		case "read": {
			const title = `${display(value.version.title)} · v${value.version.ref.version}`;
			const heading = `${title} · Read ${value.files.length} of ${quantity(value.version.files.length, "file")}`;
			if (!expanded) {
				return heading;
			}
			const reasons = {
				"not-requested": "Not requested",
				"non-text": "Binary or non-text file",
				"byte-limit": "Exceeds the byte limit",
				"file-limit": "Exceeds the file limit",
			};
			const omitted = new Map(value.truncated ? value.omitted.map(({ path, reason }) => [path, reasons[reason]]) : []);
			const inventory = value.version.files.map(({ path, bytes }) =>
				[terminalDetail(path), quantity(bytes, "byte"), omitted.get(path)].filter(Boolean).join(" · "),
			);
			const next = value.truncated ? ["Ask Pi to read individual files or request complete content."] : [];
			return [heading, ...inventory, ...next].join("\n");
		}
		case "list":
		case "bindings":
		case "operations":
		case "versions": {
			const requested = saved !== undefined && "scope" in saved ? saved.scope : undefined;
			const scopes = { workspace: "Workspace", global: "All workspaces", session: "Session" };
			const scope = requested === undefined ? "Library" : scopes[requested];
			const headings = {
				list: scope,
				bindings: "This branch",
				operations: "This session",
				versions: "Publication history",
			};
			const nouns = { list: "artefact", bindings: "artefact", operations: "operation", versions: "version" };
			const next = {
				list:
					requested === "workspace" || requested === "global"
						? "Use /artefacts list and choose Change scope"
						: "Browse with /artefacts list",
				bindings:
					action === "bindings" && value.items.some((item) => item.selectedVersion !== undefined)
						? "Open with /artefacts"
						: "Ask Pi to publish a draft.",
				operations: "Ask Pi to inspect an operation",
				versions: "Ask Pi to read a version",
			};
			const count = value.items.length;
			const more = value.nextCursor === undefined ? "" : " · More available";
			const actionHint = count === 0 ? "Ask Pi to check the selection" : next[action];
			const heading = `${headings[action]} · ${quantity(count, nouns[action])}${more} · ${actionHint}`;
			if (!expanded) {
				return heading;
			}
			const rows = value.items.map((item) => {
				if ("kind" in item) {
					return operationSummary(item, expanded);
				}
				if ("ref" in item) {
					return [display(item.title), `v${item.ref.version}`, display(item.versionDescription)]
						.filter(Boolean)
						.join(" · ");
				}
				if ("title" in item) {
					const version = item.head === undefined ? "Draft" : `v${item.head.version}`;
					return [display(item.title), version, display(item.description)].filter(Boolean).join(" · ");
				}
				const selected = item.selectedVersion;
				if (selected === undefined) {
					return "Draft";
				}
				const selections = saved !== undefined && "selections" in saved ? saved.selections : [];
				const match = selections.find(
					({ ref }) => ref.artefactId === selected.artefactId && ref.version === selected.version,
				);
				const version = `Selected v${selected.version}`;
				return match === undefined
					? version
					: [display(match.title), version, display(match.versionDescription)].filter(Boolean).join(" · ");
			});
			return [heading, ...rows].join("\n");
		}
		case "operation":
		case "reconcile": {
			return operationSummary(value, expanded);
		}
		default: {
			return action satisfies never;
		}
	}
}

interface Presentation {
	readonly text: string;
	readonly error?: boolean;
}

export function toolRendering(
	title: string,
	pending: (action: string) => string,
	present: (
		result: { readonly details: unknown; readonly text: string | undefined },
		expanded: boolean,
	) => Presentation,
): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args: unknown, theme, context) {
			if (!context.isPartial) {
				return new Text("", 0, 0);
			}
			const action = field(args, "action");
			const message = pending(typeof action === "string" ? action : "");
			const header = theme.fg("toolTitle", theme.bold(title));
			return new Text(`${header}  ${theme.fg("muted", `${message}…`)}`, context.outputPad, 0);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) {
				return new Text("", 0, 0);
			}
			const header = theme.fg("toolTitle", theme.bold(title));
			const unavailable = { error: true, text: "Result unavailable · Check the request before retrying." };
			let presentation: Presentation = unavailable;
			try {
				const [part] = result.content;
				presentation = present(
					{ details: result.details, text: part?.type === "text" ? part.text : undefined },
					options.expanded,
				);
				if (context.isError && presentation.error !== true) {
					presentation = unavailable;
				}
			} catch {
				presentation = unavailable;
			}
			return new Text(
				`${header}  ${theme.fg(presentation.error === true ? "error" : "toolOutput", presentation.text)}`,
				context.outputPad,
				0,
			);
		},
	};
}

export const artefactToolRendering = toolRendering(
	"Artefact",
	(action) => progress.get(action) ?? "Working",
	({ details }, expanded) => {
		const result = field(details, "result");
		requireOutputShape(result);
		if (!result.ok) {
			return { text: remedies[result.error.code], error: true };
		}
		return { text: success(result, details, expanded) };
	},
);
