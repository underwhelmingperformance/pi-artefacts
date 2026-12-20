import type { CheckedPublishedSnapshot } from "./inert-preview.ts";

/** An unchanged selection needs only the dispatch guard, without another publication read. */
export type ReadFollowing = (
	displayedVersion: number | undefined,
	setResponseGuard: (isCurrent: () => boolean) => void,
	signal: Readonly<AbortSignal>,
) => Promise<CheckedPublishedSnapshot | undefined>;
