import type { CheckedPublishedSnapshot } from "./inert-preview.ts";

export interface ReadFollowing {
	readonly selectedVersion: (signal: Readonly<AbortSignal>) => Promise<() => number | undefined>;
	readonly read: (
		displayedVersion: number | undefined,
		setResponseGuard: (isCurrent: () => boolean) => void,
		signal: Readonly<AbortSignal>,
	) => Promise<CheckedPublishedSnapshot | undefined>;
}

export type OpenFollowing = (
	version: number,
	signal: Readonly<AbortSignal>,
) => Promise<{
	readonly deliver: (send: (url: string) => Promise<void>) => Promise<void>;
	readonly revoke: () => Promise<void>;
}>;
