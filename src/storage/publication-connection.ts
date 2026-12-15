import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MessageChannel, Worker } from "node:worker_threads";

import { BindingCheckoutConflictError, decodeBindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { parsePublicationScope, PublicationConflictError } from "../domain/publication.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { decodeBindingSnapshot, DEFAULT_STORAGE_MODEL_LIMITS } from "../domain/storage-model.ts";
import type { StorageIdentity } from "../domain/storage-model.ts";
import type { BindingCheckoutGate } from "./binding-checkouts.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import { KernelLocks } from "./kernel-lock.ts";
import type { KernelLockProvider } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { acquireDirectoryLock } from "./managed-lock.ts";
import { PublicationCursorError, PublicationPage } from "./publication-pages.ts";
import type { Approval, DatabaseRequest, DatabaseResponse, Queries } from "./publication-thread.ts";
import type { PublicationGate } from "./publications.ts";
import { withClosedHandle } from "./sealed-tree-io.ts";
import type { SqlitePublications } from "./sqlite-publications.ts";
import { VersionCursorError, VersionPage } from "./version-pages.ts";

interface Authority extends Pick<PublicationGate, "eligible" | "validate"> {
	readonly revision: number;
	readonly signal: Readonly<AbortSignal> | undefined;
}

function approve(gate: Authority, request: Approval): boolean {
	gate.signal?.throwIfAborted();
	const approved = checkBranch(gate, request);
	gate.signal?.throwIfAborted();
	return approved;
}

function checkBranch(gate: Authority, request: Approval): boolean {
	if (request.status === "predecessor") {
		return !gate.eligible(request.candidate);
	}
	const current = gate.validate(request.origin);
	return (
		current !== undefined && isDeepStrictEqual(decodeBindingSnapshot(current), decodeBindingSnapshot(request.binding))
	);
}

type Query = Exclude<DatabaseRequest, { readonly close: true }>["query"];
type Result<Method extends keyof Queries> = ReturnType<SqlitePublications[Method]>;

function failure(reply: Extract<DatabaseResponse<never>, { status: "failed" }>, path: string): Error {
	const { error, kind } = reply;
	switch (kind) {
		case "combined": {
			return new AggregateError(reply.errors, error.message, { cause: error });
		}
		case "limit": {
			return new InputLimitError(reply.limit, reply.maximum, reply.actual);
		}
		case "defect": {
			return error;
		}
		case "publication-cursor": {
			return new PublicationCursorError();
		}
		case "cursor": {
			return new VersionCursorError();
		}
		case "input": {
			return new InputValidationError(error.message, { cause: error });
		}
		case "record": {
			return new StorageRecordError("publication", error);
		}
		case "database": {
			return new StorageIoError(path, error);
		}
		case "checkout-operation": {
			return new BindingCheckoutConflictError("operation", { cause: error });
		}
		case "checkout-binding": {
			return new BindingCheckoutConflictError("binding", { cause: error });
		}
		case "generation":
		case "head":
		case "operation": {
			return new PublicationConflictError(kind, { cause: error });
		}
		default: {
			return new TypeError("Unknown publication failure", { cause: kind satisfies never });
		}
	}
}

async function admitDatabase(directory: ManagedDirectory, locks: KernelLockProvider) {
	// Closing a separate descriptor can drop SQLite's process-wide locks on the same file.
	// Finish creating and closing the private file before any connection opens it.
	const lock = await acquireDirectoryLock(directory, "artefacts.sqlite.lock", locks, {
		requireDescriptorIdentity: true,
	});
	return withClosedHandle(lock.native, () =>
		lock.native.run(async () => {
			await lock.verify();
			const database = await prepareDatabase(directory);
			await lock.verify();
			return database;
		}),
	);
}

async function prepareDatabase(directory: ManagedDirectory) {
	const file = "artefacts.sqlite";
	const path = join(directory.path, file);
	await directory.verify();
	await Promise.all(["-journal", "-wal", "-shm"].map((suffix) => directory.file(file + suffix)));
	const existing = await directory.file(file);
	if (existing) {
		return { path, verify: existing };
	}
	try {
		const handle = await open(path, "wx", 0o600);
		await handle.close();
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
	const verify = await directory.file(file);
	if (!verify) {
		throw new UnsafeStoreEntryError(path);
	}
	return { path, verify };
}

export class PublicationConnection implements AsyncDisposable {
	readonly #worker: Worker;
	readonly #path: string;
	readonly #exit: Promise<void>;
	#closed = false;
	#failure: Error | undefined;

	private constructor(path: string) {
		this.#path = path;
		const script = new URL("dist/node/storage/publication-worker.js", import.meta.resolve("pi-artefacts/package.json"));
		this.#worker = new Worker(script, { env: {}, execArgv: [] });
		const exit = Promise.withResolvers<void>();
		this.#exit = exit.promise;
		this.#worker.on("error", (error) => {
			this.#failure = errorCause(error);
		});
		this.#worker.once("exit", (code) => {
			if (code !== 0 || !this.#closed) {
				this.#failure ??= new Error(`Publication worker exited with status ${code}`);
			}
			this.#closed = true;
			exit.resolve();
		});
	}

	static async open(
		directory: ManagedDirectory,
		identity: StorageIdentity,
		limits = DEFAULT_STORAGE_MODEL_LIMITS,
		locks: KernelLockProvider = new KernelLocks(),
	): Promise<PublicationConnection> {
		const { path, verify } = await admitDatabase(directory, locks);
		const connection = new PublicationConnection(path);
		try {
			await connection.#request<void>({ method: "open", path, identity, limits });
			await verify();
			return connection;
		} catch (error) {
			const [closed] = await Promise.allSettled([connection.close()]);
			if (closed.status === "rejected" && closed.reason !== error) {
				throw new AggregateError(
					[errorCause(error), errorCause(closed.reason)],
					"Opening and closing the database failed",
					{ cause: error },
				);
			}
			throw error;
		}
	}

	async #request<Value>(query: Query, gate?: Authority): Promise<Value> {
		if (this.#closed || this.#failure) {
			throw this.#failure ?? new Error("The publication database has closed");
		}
		const revision = gate?.revision;
		const { port1, port2 } = new MessageChannel();
		const response = Promise.withResolvers<Value>();
		let denied: Error | undefined = undefined;
		port1.once("close", () => {
			response.reject(this.#failure ?? new Error("The publication worker closed without replying"));
		});
		port1.on("message", (reply: DatabaseResponse<Value>) => {
			if (reply.status === "authorise" || reply.status === "predecessor") {
				let approved = false;
				try {
					approved =
						gate !== undefined && gate.revision === revision && approve(gate, reply) && gate.revision === revision;
				} catch (error) {
					denied = errorCause(error);
				} finally {
					Atomics.store(reply.decision, 0, approved ? 1 : -1);
					Atomics.notify(reply.decision, 0);
				}
				return;
			}
			if (reply.status === "failed") {
				const cause = failure(reply, this.#path);
				if (denied && reply.kind !== "generation" && reply.kind !== "checkout-binding") {
					response.reject(
						new AggregateError([denied, cause], "Publication authority and rollback failed", { cause: denied }),
					);
					return;
				}
				response.reject(denied ?? cause);
				return;
			}
			response.resolve(reply.result);
		});
		try {
			this.#worker.postMessage({ query, port: port2 } satisfies DatabaseRequest, [port2]);
		} catch (error) {
			port2.close();
			response.reject(errorCause(error));
		}
		try {
			return await response.promise;
		} finally {
			port1.close();
		}
	}

	reserve(...args: Queries["reserve"]["args"]): Promise<Result<"reserve">> {
		return this.#request<Result<"reserve">>({ method: "reserve", args });
	}

	capture(...args: Queries["capture"]["args"]): Promise<Result<"capture">> {
		return this.#request<Result<"capture">>({ method: "capture", args });
	}

	fail(...args: Queries["fail"]["args"]): Promise<Result<"fail">> {
		return this.#request<Result<"fail">>({ method: "fail", args });
	}

	commit(capture: Queries["commit"]["args"][0], gate: Authority): Promise<Result<"commit">> {
		return this.#request<Result<"commit">>({ method: "commit", args: [capture] }, gate);
	}

	reserveCheckout(input: Queries["reserveCheckout"]["args"][0]): Promise<Result<"reserveCheckout">> {
		return Promise.try(() =>
			this.#request<Result<"reserveCheckout">>({
				method: "reserveCheckout",
				args: [decodeBindingCheckoutRecord(input)],
			}),
		);
	}

	commitCheckout(
		input: Queries["commitCheckout"]["args"][0],
		gate: Omit<Authority, "validate"> & Pick<BindingCheckoutGate, "validate">,
	): Promise<Result<"commitCheckout">> {
		return Promise.try(() => {
			const reservation = decodeBindingCheckoutRecord(input);
			return this.#request<Result<"commitCheckout">>(
				{ method: "commitCheckout", args: [reservation] },
				{
					get revision() {
						return gate.revision;
					},
					get signal() {
						return gate.signal;
					},
					eligible: (candidate) => gate.eligible(candidate),
					validate: (origin) => gate.validate(origin, reservation.workspaceId),
				},
			);
		});
	}

	recordRegistry(...args: Queries["recordRegistry"]["args"]): Promise<Result<"recordRegistry">> {
		return this.#request<Result<"recordRegistry">>({ method: "recordRegistry", args });
	}

	read(...args: Queries["read"]["args"]): Promise<Result<"read">> {
		return this.#request<Result<"read">>({ method: "read", args });
	}

	head(...args: Queries["head"]["args"]): Promise<Result<"head">> {
		return this.#request<Result<"head">>({ method: "head", args });
	}

	version(...args: Queries["version"]["args"]): Promise<Result<"version">> {
		return this.#request<Result<"version">>({ method: "version", args });
	}

	publishedReference(ref: Queries["publishedReference"]["args"][0]): Promise<Result<"publishedReference">> {
		return Promise.try(() =>
			this.#request<Result<"publishedReference">>({ method: "publishedReference", args: [referenceRef(ref)] }),
		);
	}

	earlierReferences(...args: Queries["earlierReferences"]["args"]): Promise<Result<"earlierReferences">> {
		return this.#request<Result<"earlierReferences">>({ method: "earlierReferences", args });
	}

	operations(scope: unknown, filter: unknown): Promise<Result<"operations">> {
		return Promise.try(() =>
			this.#request<Result<"operations">>({
				method: "operations",
				args: [parsePublicationScope(scope), PublicationPage.input(filter)],
			}),
		);
	}

	versions(input: Queries["versions"]["args"][0]): Promise<Result<"versions">> {
		return Promise.try(() =>
			this.#request<Result<"versions">>({ method: "versions", args: [VersionPage.input(input)] }),
		);
	}

	async close(): Promise<void> {
		if (!this.#closed) {
			this.#closed = true;
			this.#worker.postMessage({ close: true } satisfies DatabaseRequest, []);
		}
		await this.#exit;
		if (this.#failure) {
			throw this.#failure;
		}
	}

	[Symbol.asyncDispose]() {
		return this.close();
	}
}
