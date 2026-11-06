import { StorageIoError } from "../../src/storage/errors.ts";

export async function storageIoFailure(operation: Promise<unknown>): Promise<StorageIoError> {
	try {
		await operation;
	} catch (error) {
		if (error instanceof StorageIoError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a storage I/O failure");
}
