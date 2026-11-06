import type { FileHandle } from "node:fs/promises";

export function closingHandle(handle: FileHandle, afterClose: () => void | Promise<void>): FileHandle {
	return new Proxy(handle, {
		get(target, property): unknown {
			if (property === "close") {
				return async () => {
					await target.close();
					await afterClose();
				};
			}
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value === "function") {
				const bound: unknown = value.bind(target);
				return bound;
			}
			return value;
		},
	});
}
