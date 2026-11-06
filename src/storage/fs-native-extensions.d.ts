export interface NativeLocks {
	readonly tryLock: (descriptor: number) => boolean;
}
