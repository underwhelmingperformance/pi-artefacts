import { createRequire } from "node:module";

import { errorCause, NativeLockUnavailableError } from "./errors.ts";
import type { NativeLocks } from "./fs-native-extensions.d.ts";

function loadNativeLocks(): NativeLocks {
	try {
		return decodeNativeLocks();
	} catch (error) {
		throw new NativeLockUnavailableError(errorCause(error));
	}
}

function isNativeLockFunction(value: unknown): value is (descriptor: number) => unknown {
	return typeof value === "function";
}

function decodeNativeLocks(): NativeLocks {
	const loaded: unknown = createRequire(import.meta.url)("fs-native-extensions");
	if (
		typeof loaded !== "object" ||
		loaded === null ||
		!("tryLock" in loaded) ||
		!isNativeLockFunction(loaded.tryLock)
	) {
		throw new TypeError("Native filesystem addon does not expose tryLock");
	}
	const { tryLock } = loaded;
	return {
		tryLock: (descriptor: number): boolean => {
			const acquired = tryLock(descriptor);
			if (typeof acquired !== "boolean") {
				throw new TypeError("Native lock result must be boolean");
			}
			return acquired;
		},
	};
}

export const nativeLocks: NativeLocks = loadNativeLocks();
