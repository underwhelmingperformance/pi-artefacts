import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { comment, label } from "./artefact-terminal-text.ts";
import { feedbackReceipt } from "./feedback-message.ts";
import type { ReceiptTarget } from "./feedback-message.ts";

function receiptText(value: string, expanded: boolean) {
	return comment(value.replaceAll("\n", " "), expanded);
}

function targetLabel(target: ReceiptTarget, expanded: boolean) {
	switch (target.kind) {
		case "document": {
			return "Whole artefact";
		}
		case "quote": {
			return `Selected text · “${receiptText(target.text, expanded)}”`;
		}
		case "pin": {
			return target.text === undefined ? "Element pin" : `Element pin · ${receiptText(target.text, expanded)}`;
		}
		default: {
			return target satisfies never;
		}
	}
}

export const feedbackRendering: MessageRenderer = (message, { expanded, outputPad }, theme) => {
	try {
		const { title, version, comments } = feedbackReceipt(message.content, message.details);
		const lines = [theme.fg("accent", `Feedback · ${label(title, expanded)} · v${version}`)];
		for (const { target, text } of comments) {
			lines.push(theme.fg("muted", targetLabel(target, expanded)), receiptText(text, expanded));
		}
		lines.push(theme.fg("dim", "Message Pi on this branch to ask for a reply."));
		return new Text(lines.join("\n"), outputPad, 0);
	} catch {
		return new Text("Pi could not display this artefact feedback.", outputPad, 0);
	}
};
