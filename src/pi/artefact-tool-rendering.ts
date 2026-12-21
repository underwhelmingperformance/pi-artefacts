import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { previewTitle } from "./artefact-title.ts";
import { requireOutputShape } from "./artefact-tool-schema.ts";
import type { ArtefactToolOutput } from "./artefact-tool-schema.ts";

const progress = new Map<string, string>([
	["create", "Creating draft"],
	["publish", "Publishing"],
	["open", "Preparing preview"],
	["check", "Checking preview"],
	["answer", "Sending reply"],
]);

function pending(args: unknown) {
	if (typeof args === "object" && args !== null && "action" in args && typeof args.action === "string") {
		return progress.get(args.action) ?? "Working";
	}
	return "Working";
}

function title(value: unknown) {
	return typeof value === "string" && !/https?:/iu.test(value) ? ` · ${previewTitle(value)}` : "";
}

function success(output: Extract<ArtefactToolOutput, { ok: true }>, args: unknown): string {
	const { action, value } = output;
	switch (action) {
		case "create":
		case "attach":
		case "checkout":
		case "publish": {
			const status = value.registry.status === "pending" ? " · session update pending" : "";
			if (action === "publish") {
				return `Published v${value.version.ref.version}${status}${title(value.version.title)}`;
			}
			if (action === "create") {
				const requested = typeof args === "object" && args !== null && "title" in args ? args.title : undefined;
				return `Created draft${status}${title(requested)}`;
			}
			const selected = value.binding.selectedVersion;
			const version = selected === undefined ? "" : ` v${selected.version}`;
			return `${action === "attach" ? "Attached" : "Checked out"}${version}${status}`;
		}
		case "open": {
			if ("kind" in value) {
				return value.launch === "opened" ? "Opened gallery" : value.instruction;
			}
			if (value.launch === "failed") {
				return "Could not open the browser · expand for the preview link";
			}
			return value.launch === "opened" ? "Opened preview" : "Preview ready";
		}
		case "check": {
			if (value.status === "unavailable") {
				return "Preview checks unavailable";
			}
			const count = value.diagnostics.length + value.omittedDiagnostics;
			return `Checks ${value.status} · ${count} ${count === 1 ? "diagnostic" : "diagnostics"}`;
		}
		case "answer": {
			return "Sent reply";
		}
		case "read": {
			return `Read v${value.version.ref.version}${value.truncated ? " (partial)" : ""}${title(value.version.title)}`;
		}
		case "list":
		case "bindings":
		case "operations":
		case "versions": {
			const labels = { list: "Catalogue", bindings: "Bindings", operations: "Operations", versions: "Versions" };
			const count = value.items.length;
			return `${labels[action]} · ${count} ${count === 1 ? "result" : "results"}${value.nextCursor === undefined ? "" : " · more available"}`;
		}
		case "operation":
		case "reconcile": {
			return `${value.kind} · ${value.status}`;
		}
		default: {
			return action satisfies never;
		}
	}
}

function savedResult(details: unknown): ArtefactToolOutput | undefined {
	if (typeof details !== "object" || details === null || !("result" in details)) {
		return undefined;
	}
	try {
		const { result } = details;
		requireOutputShape(result);
		return result;
	} catch {
		return undefined;
	}
}

function terminalDetail(text: string) {
	return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
		character === "\n" ? character : `\\u${character.codePointAt(0)?.toString(16).padStart(4, "0")}`,
	);
}

export const artefactToolRendering: ToolRenderers = {
	renderShell: "self",
	renderCall(args: unknown, theme, context) {
		const header = theme.fg("toolTitle", theme.bold("Artefact"));
		if (context.expanded) {
			const request = terminalDetail(JSON.stringify(args, undefined, 2) ?? "");
			return new Text(`${header}\n${theme.fg("muted", request)}`, context.outputPad, 0);
		}
		if (!context.isPartial) {
			return new Text("", 0, 0);
		}
		return new Text(`${header}  ${theme.fg("muted", `${pending(args)}…`)}`, context.outputPad, 0);
	},
	renderResult(result, options, theme, context) {
		if (options.expanded) {
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			return new Text(theme.fg(context.isError ? "error" : "toolOutput", terminalDetail(text)), context.outputPad, 0);
		}
		if (options.isPartial) {
			return new Text("", 0, 0);
		}
		const output = savedResult(result.details);
		const header = theme.fg("toolTitle", theme.bold("Artefact"));
		if (output?.ok !== true || context.isError) {
			const reason = output?.ok === false ? `Failed · ${output.error.code.replaceAll("_", " ")}` : "Request failed";
			const message = context.isError || output?.ok === false ? reason : "Result unavailable";
			return new Text(`${header}  ${theme.fg("error", message)} · expand for details`, context.outputPad, 0);
		}
		return new Text(`${header}  ${theme.fg("toolOutput", success(output, context.args))}`, context.outputPad, 0);
	},
};
