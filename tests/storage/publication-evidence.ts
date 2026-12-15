import { onTestFinished, vi } from "vitest";

import type { PublicationRecord, StoredPublicationRecord } from "../../src/domain/publication.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

interface PublicationHooks {
	readonly beforeRetain?: () => Promise<void> | void;
	readonly afterRetain?: () => Promise<void> | void;
	readonly beforeRegistry?: () => Promise<void> | void;
	readonly afterRegistry?: () => Promise<void> | void;
	readonly beforeRead?: () => Promise<void> | void;
	readonly afterRead?: (scope: LockScope) => Promise<void> | void;
	readonly beforeCapture?: () => Promise<void> | void;
	readonly beforeFail?: () => Promise<void> | void;
	readonly afterFail?: () => Promise<void> | void;
	readonly beforeCommit?: (record: PublicationRecord) => Promise<void> | void;
	readonly afterCommit?: (record: PublicationRecord) => Promise<void> | void;
	readonly afterReserve?: (record: StoredPublicationRecord) => Promise<void> | void;
	readonly afterCapture?: (record: PublicationRecord) => Promise<void> | void;
}
export function observePublications(root: StoreRoot, hooks: PublicationHooks) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const retain = queries.retain.bind(queries);
		queries.retain = async (...args) => {
			await hooks.beforeRetain?.();
			const receipt = await retain(...args);
			await hooks.afterRetain?.();
			return receipt;
		};
		const registry = queries.recordRegistry.bind(queries);
		queries.recordRegistry = async (...args) => {
			await hooks.beforeRegistry?.();
			const record = await registry(...args);
			await hooks.afterRegistry?.();
			return record;
		};
		const read = queries.read.bind(queries);
		const fail = queries.fail.bind(queries);
		const reserve = queries.reserve.bind(queries);
		const capture = queries.capture.bind(queries);
		const commit = queries.commit.bind(queries);
		queries.read = async (...args) => {
			await hooks.beforeRead?.();
			const record = await read(...args);
			await hooks.afterRead?.(scope);
			return record;
		};
		queries.fail = async (...args) => {
			await hooks.beforeFail?.();
			const result = await fail(...args);
			await hooks.afterFail?.();
			return result;
		};
		queries.reserve = async (...args) => {
			const record = await reserve(...args);
			await hooks.afterReserve?.(record);
			return record;
		};
		queries.capture = async (...args) => {
			await hooks.beforeCapture?.();
			const record = await capture(...args);
			await hooks.afterCapture?.(record);
			return record;
		};
		queries.commit = async (...args) => {
			await hooks.beforeCommit?.(args[0]);
			const record = await commit(...args);
			await hooks.afterCommit?.(record);
			return record;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
	return () => {
		spy.mockRestore();
	};
}
