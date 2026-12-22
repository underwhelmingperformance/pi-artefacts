import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

type Context = ReadonlyDeep<Pick<ExtensionCommandContext, "sessionManager" | "isIdle" | "hasPendingMessages">>;
type Pi = Readonly<Pick<ExtensionAPI, "sendMessage" | "on">>;

export class ReplyRequests {
	readonly #pi: Pi;
	#context: Context | undefined;

	constructor(pi: Pi) {
		this.#pi = pi;
		const forget = () => {
			this.#context = undefined;
		};

		pi.on("before_agent_start", forget);
		pi.on("session_shutdown", forget);
	}

	// Pi defers commands during agent_settled even when isIdle() is true.
	// Only a command dispatched after the last run can establish a safe interval.
	commandStarted(ctx: Context) {
		this.#context = ctx.isIdle() ? ctx : undefined;
	}

	request(sessionId: string, entryId: string, recheck: () => void): "started" | "not-started" {
		const ctx = this.#context;
		if (
			!ctx ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			ctx.sessionManager.getSessionId() !== sessionId ||
			ctx.sessionManager.getLeafId() !== entryId
		) {
			return "not-started";
		}
		try {
			recheck();
		} catch {
			return "not-started";
		}
		this.#context = undefined;
		this.#pi.sendMessage(
			{
				customType: "pi-artefacts:ask",
				display: false,
				content:
					'Please respond to the comments I just shared. Use the artefact tool with action "answer" to reply beside each comment before publishing a revision.',
			},
			{ triggerTurn: true },
		);
		return ctx.isIdle() ? "not-started" : "started";
	}
}
