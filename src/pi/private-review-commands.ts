import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import type { PrivateReviewFormPresenter } from "../server/private-review-form.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";
import type { ExactReviewSession } from "./exact-review-session.ts";
import type { PiRegistryContext } from "./registry-append.ts";
import { ReviewSavedPointUnavailableError } from "./review-saved-points.ts";

interface NativeReviewCommands {
	readonly admit: (
		ctx: PiRegistryContext,
		selection: unknown,
		isCurrentUi?: () => boolean,
	) => Promise<ExactReviewSession>;
	readonly run: (
		ctx: PiRegistryContext,
		selection: ExactReviewDraftSelection,
		isCurrentUi: () => boolean,
		use: (session: ExactReviewSession) => Promise<void>,
		callerSignal?: Readonly<AbortSignal>,
	) => Promise<void>;
}

const presenters = new WeakMap<object, PrivateReviewFormPresenter>();

export function bindPrivateReviewPresenter(host: object, present: PrivateReviewFormPresenter): void {
	presenters.set(host, present);
}

export function privateReviewPresenter(host: object): PrivateReviewFormPresenter | undefined {
	return presenters.get(host);
}

const commandsByRuntime = new WeakMap<Readonly<PiAuthoringRuntime>, NativeReviewCommands>();

export function bindPrivateReviewCommands(runtime: Readonly<PiAuthoringRuntime>, commands: NativeReviewCommands): void {
	commandsByRuntime.set(runtime, commands);
}

export function nativeReviewCommands(runtime: Readonly<PiAuthoringRuntime>): NativeReviewCommands {
	const commands = commandsByRuntime.get(runtime);
	if (commands === undefined) {
		throw new ReviewSavedPointUnavailableError();
	}
	return commands;
}
