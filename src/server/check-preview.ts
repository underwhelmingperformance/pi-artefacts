import { createHash, randomBytes } from "node:crypto";

import type { ReadonlyDeep } from "type-fest";

import type { ReadSnapshot } from "../api/types.ts";
import type { OwnedFiles } from "../domain/owned-files.ts";
import { errorCause } from "../storage/errors.ts";
import { checkedLoopbackHost, previewResponse } from "./inert-preview.ts";
import type { LoopbackHandler, LoopbackListener, StaticViewer } from "./inert-preview.ts";
import { startInteractivePreview } from "./interactive-preview.ts";
import { listenNodeResources } from "./node-inert-preview.ts";
import type { ResourceResponse } from "./node-inert-preview.ts";

const layout = "iframe{position:fixed;inset:0;width:100%;height:100%;border:0}";
const styleHash = createHash("sha256").update(layout).digest("base64");
const missing = previewResponse(404, "Not found");

type RetainResources = (resource: Pick<StaticViewer, "close">) => void;

export class CheckResources {
	readonly #pending = new Set<Pick<StaticViewer, "close">>();
	#transferred = false;

	constructor(retain?: RetainResources) {
		if (retain !== undefined) {
			retain({ close: this.transfer() });
		}
	}

	add(resource: Pick<StaticViewer, "close">): void {
		this.#pending.add(resource);
	}

	transfer(): () => Promise<void> {
		this.#transferred = true;
		return () => this.#close();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		if (!this.#transferred) {
			await this.#close();
		}
	}

	async #close(): Promise<void> {
		const results = await Promise.allSettled(
			Array.from(this.#pending, async (resource) => {
				await resource.close();
				this.#pending.delete(resource);
			}),
		);
		const failures = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
		const [first] = failures;
		if (failures.length > 1) {
			throw new AggregateError(failures, "Could not release the browser check resources.", { cause: first });
		}
		if (first !== undefined) {
			throw first;
		}
	}
}

export async function startCheckPreview(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	readLibraries: (id: string) => Promise<OwnedFiles | undefined>,
	listen: LoopbackListener<ResourceResponse> = listenNodeResources,
	retain?: RetainResources,
): Promise<Pick<StaticViewer, "url" | "close">> {
	await using resources = new CheckResources(retain);
	let route: LoopbackHandler | undefined = undefined;
	const shell = await listen((request) => route?.(request) ?? missing);
	resources.add(shell);
	const host = checkedLoopbackHost(shell);
	const path = `/${randomBytes(32).toString("hex")}`;
	const preview = await startInteractivePreview(shell.origin, snapshot, readLibraries, listen);
	resources.add(preview);

	const page = previewResponse(
		200,
		`<!doctype html><html lang="en"><meta charset="utf-8"><title>Preview check</title><style>${layout}</style><iframe title="Interactive preview" sandbox="allow-scripts" src="${preview.url}"></iframe></html>`,
		`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; frame-src ${preview.url}; style-src 'sha256-${styleHash}'`,
	);
	route = ({ method, target, hosts }) =>
		method === "GET" && target === path && hosts.length === 1 && hosts[0] === host ? page : missing;

	return { url: shell.origin + path, close: resources.transfer() };
}
