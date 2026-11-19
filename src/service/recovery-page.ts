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

/** Retain only one page while fingerprinting the complete bounded canonical scan. */
export class RecoveryPageScan<Value> {
	readonly #input: RecoveryPageInput;
	readonly #key: string;
	readonly #scope: string;
	readonly #hash = createHash("sha256");
	readonly #items: Value[] = [];
	readonly #offset: number;
	readonly #generation: string | undefined;
	#count = 0;

	constructor(input: RecoveryPageInput, clientId: string, scope: unknown) {
		this.#input = input;
		this.#key = clientId;
		this.#scope = JSON.stringify(scope);
		const token = input.cursor;
		const cursor =
			token === undefined
				? undefined
				: validateInput(() => {
						const decoded: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
						if (!Array.isArray(decoded) || decoded.length !== 3) {
							throw new InputValidationError("Invalid recovery cursor");
						}
						const [generation, offset, signature] = arrayValues(decoded, 3);
						if (
							typeof generation !== "string" ||
							!/^[a-f0-9]{64}$/u.test(generation) ||
							typeof offset !== "number" ||
							!Number.isSafeInteger(offset) ||
							offset < 1 ||
							signature !== this.#signature(generation, offset)
						) {
							throw new InputValidationError("Recovery cursor does not belong to this query or client");
						}
						return { generation, offset };
					});
		this.#offset = cursor?.offset ?? 0;
		this.#generation = cursor?.generation;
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
		const generation = this.#hash.digest("hex");
		if ((this.#generation !== undefined && this.#generation !== generation) || this.#offset > this.#count) {
			throw new InputValidationError("Recovery cursor generation is no longer current");
		}
		const offset = this.#offset + this.#items.length;
		return {
			items: this.#items,
			...(offset < this.#count
				? {
						nextCursor: Buffer.from(JSON.stringify([generation, offset, this.#signature(generation, offset)])).toString(
							"base64url",
						),
					}
				: {}),
		};
	}

	#signature(generation: string, offset: number): string {
		return createHmac("sha256", this.#key)
			.update(JSON.stringify([this.#scope, generation, offset]))
			.digest("hex");
	}
}
