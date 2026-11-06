export class StorageRecordError extends Error {
	override readonly name = "StorageRecordError";
	override readonly cause: Error;
	readonly record: string;

	constructor(record: string, cause: Readonly<Error>) {
		super("Invalid or incompatible storage record", { cause });
		this.record = record;
		this.cause = cause;
	}
}

export class InvalidStorePathError extends Error {
	override readonly name = "InvalidStorePathError";
	constructor() {
		super("Storage root requires an explicit, well-formed absolute path");
	}
}

export class UnsafeStoreEntryError extends Error {
	override readonly name = "UnsafeStoreEntryError";
	readonly path: string;
	constructor(path: string) {
		super("Managed storage entries must retain their admitted regular file or directory identity");
		this.path = path;
	}
}
