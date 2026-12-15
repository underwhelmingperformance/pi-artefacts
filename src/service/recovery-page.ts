import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";

import type { OperationReceipt, Page } from "../api/types.ts";
import { arrayValues, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";

export const RECOVERY_PAGE_LIMIT = 100;
export const RECOVERY_CURSOR_LIMIT = 256;

export interface RecoveryPageInput {
	readonly limit: number;
	readonly cursor?: string;
	readonly status?: OperationReceipt["status"];
}

export function recoveryPageInput(value: unknown = {}, operations = false): RecoveryPageInput {
	return validateInput(() => {
		const optional = operations ? ["limit", "cursor", "status"] : ["limit", "cursor"];
		const fields = publicationFields(value, [], optional);
		const limit = fields.has("limit") ? fields.get("limit") : 50;
		const cursor = fields.get("cursor");
		const status = fields.get("status");
		if (
			typeof limit !== "number" ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > RECOVERY_PAGE_LIMIT ||
			(fields.has("cursor") &&
				(typeof cursor !== "string" || cursor.length > RECOVERY_CURSOR_LIMIT || !/^[A-Za-z0-9_-]+$/u.test(cursor))) ||
			(fields.has("status") && status !== "pending" && status !== "committed" && status !== "failed")
		) {
			throw new InputValidationError("Invalid recovery page input");
		}
		return {
			limit,
			...(typeof cursor === "string" ? { cursor } : {}),
			...(status === "pending" || status === "committed" || status === "failed" ? { status } : {}),
		};
	});
}

function isPosition(value: unknown): value is string | number {
	return typeof value === "number"
		? Number.isSafeInteger(value) && value >= 1
		: typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export class RecoveryCursor {
	readonly #key: string;
	readonly #scope: string;
	readonly #generation: string | undefined;
	readonly #position: string | number | undefined;

	constructor(input: RecoveryPageInput, clientId: string, scope: unknown) {
		this.#key = clientId;
		this.#scope = JSON.stringify(scope);
		const token = input.cursor;
		if (token === undefined) {
			return;
		}

		const cursor = validateInput(() => {
			const decoded: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
			if (!Array.isArray(decoded) || decoded.length !== 3) {
				throw new InputValidationError("Invalid recovery cursor");
			}
			const [generation, position, signature] = arrayValues(decoded, 3);
			if (
				typeof generation !== "string" ||
				!/^[a-f0-9]{64}$/u.test(generation) ||
				!isPosition(position) ||
				signature !== this.#signature(generation, position)
			) {
				throw new InputValidationError("Recovery cursor does not belong to this query or client");
			}
			return { generation, position };
		});
		this.#position = cursor.position;
		this.#generation = cursor.generation;
	}

	get after(): string | undefined {
		if (typeof this.#position === "number") {
			throw new InputValidationError("Expected an operation digest");
		}
		return this.#position;
	}

	get offset(): number {
		if (typeof this.#position === "string") {
			throw new InputValidationError("Expected a recovery offset");
		}
		return this.#position ?? 0;
	}

	page<Value>(items: readonly Value[], generation: string, next?: number | string): Page<Value> {
		if (this.#generation !== undefined && this.#generation !== generation) {
			throw new InputValidationError("Recovery cursor generation is no longer current");
		}
		if (next === undefined) {
			return { items };
		}
		const token = JSON.stringify([generation, next, this.#signature(generation, next)]);
		return { items, nextCursor: Buffer.from(token).toString("base64url") };
	}

	#signature(generation: string, position: number | string): string {
		return createHmac("sha256", this.#key)
			.update(JSON.stringify([this.#scope, generation, position]))
			.digest("base64url");
	}
}

export class RecoveryPageScan<Value> {
	readonly #input: RecoveryPageInput;
	readonly #cursor: RecoveryCursor;
	readonly #hash = createHash("sha256");
	readonly #items: Value[] = [];
	readonly #offset: number;
	#count = 0;

	constructor(input: RecoveryPageInput, clientId: string, scope: unknown) {
		this.#input = input;
		this.#cursor = new RecoveryCursor(input, clientId, scope);
		this.#offset = this.#cursor.offset;
	}

	add(value: Value, fingerprint: unknown = value): void {
		this.#hash.update(JSON.stringify(fingerprint));
		this.#hash.update("\n");
		if (this.#count >= this.#offset && this.#items.length < this.#input.limit) {
			this.#items.push(structuredClone(value));
		}
		this.#count += 1;
	}

	finish(): Page<Value> {
		if (this.#offset > this.#count) {
			throw new InputValidationError("Recovery cursor generation is no longer current");
		}
		const offset = this.#offset + this.#items.length;
		return this.#cursor.page(this.#items, this.#hash.digest("hex"), offset < this.#count ? offset : undefined);
	}
}
