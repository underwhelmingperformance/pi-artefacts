import { isAbsolute, resolve } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { dataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { errorCause } from "../storage/errors.ts";

export const MAX_SETTINGS_BYTES = 16_384;
export const MAX_STORAGE_ROOT_BYTES = 4096;

export interface ArtefactConfiguration {
	readonly schemaVersion: 1;
	readonly storageRoot?: string;
}

export interface ResolvedArtefactSettings {
	readonly storageRoot: string;
	readonly source: "embedded" | "project" | "agent" | "default";
}

export interface ArtefactSettingsIo {
	readonly read: (path: string, maximumBytes: number) => Promise<Uint8Array | undefined>;
	readonly write: (path: string, text: string) => Promise<void>;
}

export class ArtefactConfigurationError extends Error {
	override readonly name = "ArtefactConfigurationError";
	readonly kind: "invalid" | "io";
	readonly path: string;
	constructor(kind: "invalid" | "io", path: string, options?: Readonly<ErrorOptions>) {
		super(`Artefact configuration ${kind}: ${path}`, options);
		this.kind = kind;
		this.path = path;
	}
}

export type ArtefactSettingsContext = Readonly<Pick<ExtensionContext, "cwd" | "isProjectTrusted">>;

function storagePath(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.isWellFormed() ||
		value.includes("\0") ||
		!isAbsolute(value) ||
		Buffer.byteLength(value, "utf8") > MAX_STORAGE_ROOT_BYTES
	) {
		throw new InputValidationError("storageRoot must be a bounded absolute path.");
	}
	return resolve(value);
}

function configuration(value: unknown): ArtefactConfiguration {
	return validateInput(() => {
		const fields = dataFields(value);
		if (
			fields.get("schemaVersion") !== 1 ||
			[...fields.keys()].some((key) => key !== "schemaVersion" && key !== "storageRoot")
		) {
			throw new InputValidationError("Expected artefact configuration schemaVersion 1 and only supported settings.");
		}
		return {
			schemaVersion: 1,
			...(fields.has("storageRoot") ? { storageRoot: storagePath(fields.get("storageRoot")) } : {}),
		};
	});
}

export class ArtefactSettings {
	readonly agentFile: string;
	readonly #agentDir: string;
	readonly #io: ArtefactSettingsIo;
	readonly #override: string | undefined;

	constructor(options: { readonly agentDir: string; readonly io: ArtefactSettingsIo; readonly storageRoot?: string }) {
		this.#agentDir = storagePath(options.agentDir);
		this.agentFile = resolve(this.#agentDir, "artefacts.json");
		this.#io = options.io;
		try {
			this.#override = options.storageRoot === undefined ? undefined : storagePath(options.storageRoot);
		} catch (error) {
			throw new ArtefactConfigurationError("invalid", "embedded storageRoot", { cause: errorCause(error) });
		}
	}

	async resolve(ctx: ArtefactSettingsContext): Promise<ResolvedArtefactSettings> {
		if (this.#override !== undefined) {
			return { storageRoot: this.#override, source: "embedded" };
		}
		if (ctx.isProjectTrusted()) {
			const project = await this.#read(resolve(ctx.cwd, ".pi/artefacts.json"));
			if (project.storageRoot !== undefined) {
				return { storageRoot: project.storageRoot, source: "project" };
			}
		}
		const agent = await this.agent();
		return agent.storageRoot === undefined
			? { storageRoot: resolve(this.#agentDir, "artefacts"), source: "default" }
			: { storageRoot: agent.storageRoot, source: "agent" };
	}

	agent(): Promise<ArtefactConfiguration> {
		return this.#read(this.agentFile);
	}

	async saveStorageRoot(value: unknown): Promise<ArtefactConfiguration> {
		const saved = this.#checked({ schemaVersion: 1, storageRoot: value });
		const text = `${JSON.stringify(saved, undefined, 2)}\n`;
		if (Buffer.byteLength(text, "utf8") > MAX_SETTINGS_BYTES) {
			throw new ArtefactConfigurationError("invalid", this.agentFile, {
				cause: new InputValidationError("Artefact configuration exceeds its byte limit."),
			});
		}
		// Validate existing selected data before replacing it; malformed settings are not silently repaired.
		await this.agent();
		try {
			await this.#io.write(this.agentFile, text);
		} catch (error) {
			throw new ArtefactConfigurationError("io", this.agentFile, { cause: errorCause(error) });
		}
		return saved;
	}

	#checked(value: unknown): ArtefactConfiguration {
		try {
			return configuration(value);
		} catch (error) {
			throw new ArtefactConfigurationError("invalid", this.agentFile, { cause: errorCause(error) });
		}
	}

	async #read(path: string): Promise<ArtefactConfiguration> {
		const bytes = await this.#io.read(path, MAX_SETTINGS_BYTES).catch((error: unknown) => {
			throw new ArtefactConfigurationError("io", path, { cause: errorCause(error) });
		});
		if (bytes === undefined) {
			return { schemaVersion: 1 };
		}
		try {
			if (bytes.byteLength > MAX_SETTINGS_BYTES) {
				throw new InputValidationError("Artefact configuration exceeds its byte limit.");
			}
			const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			return configuration(value);
		} catch (error) {
			throw new ArtefactConfigurationError("invalid", path, { cause: errorCause(error) });
		}
	}
}
