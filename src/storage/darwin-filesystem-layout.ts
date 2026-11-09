export interface DarwinFilesystemLayout {
	readonly bytes: number;
	readonly nameOffset: number;
	readonly flagsOffset: number;
}

export function validateDarwinFilesystemLayout(layout: DarwinFilesystemLayout): void {
	if (layout.bytes !== 2168 || layout.nameOffset !== 72 || layout.flagsOffset !== 64) {
		throw new TypeError("Unsupported Darwin statfs layout");
	}
}
