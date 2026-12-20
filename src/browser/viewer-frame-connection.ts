type InactiveFrame = { readonly viewEpoch: number } & (
	| { readonly kind: "unloaded"; readonly review: string | undefined }
	| { readonly kind: "unpaired"; readonly review: undefined }
	| { readonly kind: "disconnected"; readonly review: string }
);

export type FrameConnection =
	| InactiveFrame
	| {
			readonly kind: "connecting" | "ready";
			readonly viewEpoch: number;
			readonly review: string;
			readonly channel: string;
	  };

export type FrameChange =
	| { readonly kind: "load" | "mode" | "departed" }
	| { readonly kind: "review"; readonly review: string | undefined };

export const initialFrame: FrameConnection = { kind: "unloaded", review: undefined, viewEpoch: 0 };

export function resetFrame(frame: FrameConnection, change: FrameChange): InactiveFrame | undefined {
	if (change.kind === "review" && change.review === frame.review) {
		return undefined;
	}

	const review = change.kind === "review" ? change.review : frame.review;
	const viewEpoch = change.kind === "review" ? frame.viewEpoch : frame.viewEpoch + 1;
	if (change.kind === "departed" || (frame.kind === "unloaded" && change.kind !== "load")) {
		return { kind: "unloaded", review, viewEpoch };
	}

	return review === undefined ? { kind: "unpaired", review, viewEpoch } : { kind: "disconnected", review, viewEpoch };
}

export function connectFrame(frame: InactiveFrame, visible: boolean, newChannel: () => string): FrameConnection {
	if (frame.kind !== "disconnected" || !visible) {
		return frame;
	}

	return { ...frame, kind: "connecting", channel: newChannel() };
}

export function acknowledgeFrame(frame: FrameConnection, channel: unknown): FrameConnection | undefined {
	if (frame.kind !== "connecting" || frame.channel !== channel) {
		return undefined;
	}

	return { ...frame, kind: "ready" };
}
