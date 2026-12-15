import { strict as assert } from "node:assert";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	bindCaptureCleanupProposal,
	captureCleanupDigest,
	captureCleanupPayloadLayout,
	captureCleanupProofSlots,
	decodeCaptureCleanupRecord,
	parseCaptureCleanupPlan,
	parseCaptureCleanupRequest,
} from "../../src/domain/capture-cleanup.ts";
import type { CaptureCleanupProof } from "../../src/domain/capture-cleanup.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../../src/domain/owned-files.ts";
import { operation } from "./storage-model-fixtures.ts";

describe("capture cleanup receipts", () => {
	it("preserves the selected payload identities in the pending and completed receipts", () => {
		const target = { ...operation, operationId: newOperationId() };
		const plan = { operation, target, root: "/store", bytes: 10, captureDigest: "a".repeat(64) };
		const proof = proofAt("1", "6");
		const copyDigest = "b".repeat(64);
		const proposal = { ...plan, proof, copyDigest, digest: captureCleanupDigest(plan, copyDigest, proof) };
		const pending = { schemaVersion: 1, kind: "capture-cleanup", state: "committed", deletion: "pending", ...proposal };
		const complete = { ...pending, deletion: "complete" };
		expect(bindCaptureCleanupProposal(proposal)).toStrictEqual(pending);
		expect(decodeCaptureCleanupRecord(pending, operation, DEFAULT_FILE_INPUT_LIMITS)).toStrictEqual(pending);
		expect(decodeCaptureCleanupRecord(complete, operation, DEFAULT_FILE_INPUT_LIMITS)).toStrictEqual(complete);
	});
});

describe("capture cleanup payload layout", () => {
	const proofRoot = { root: "1:1:1", operations: "1:2:1", capture: "1:3:1", seal: "1:4:1:1" };

	it("uses the same ordered layout for a capture inventory and its proof", () => {
		const sha256 = "a".repeat(64);
		const inventory = parseCaptureInventory([
			{ path: "index.html", bytes: 8, sha256 },
			{ path: "assets/style.css", bytes: 12, sha256 },
			{ path: "assets/logo.svg", bytes: 16, sha256 },
			{ path: "z-data/values.json", bytes: 20, sha256 },
		]);
		const { slots } = captureCleanupPayloadLayout(inventory);
		const proofSlots = captureCleanupProofSlots({
			...proofRoot,
			payload: ["1:5:1", "1:6:1", "1:7:1:1", "1:8:1:1", "1:9:1:1", "1:10:1", "1:11:1:1"],
		});
		expect({ slots, proofSlots }).toStrictEqual({ slots: "ddfffdf", proofSlots: "ddfffdf" });
	});

	it.each([
		["starts with a file", ["1:5:1:1", "1:6:1"]],
		["contains only directories", ["1:5:1", "1:6:1"]],
		["ends with a directory", ["1:5:1", "1:6:1:1", "1:7:1"]],
	] as const)("requires a rooted file layout when the proof %s", (_description, payload) => {
		expect(() => captureCleanupProofSlots({ ...proofRoot, payload })).toThrow(InputValidationError);
	});

	it("applies the configured file limit to the proof layout", () => {
		const proof = { ...proofRoot, payload: ["1:5:1", "1:6:1:1", "1:7:1:1"] };
		expect(() => captureCleanupProofSlots(proof, 1)).toThrow(InputValidationError);
	});

	it.each([
		["first file", "d".repeat(64), "ff"],
		["later file", `df${"d".repeat(63)}`, "f"],
	] as const)("counts directories against the path limit for the %s", (_description, prefix, suffix) => {
		const allowed = `${prefix}${suffix}`;
		expect(captureCleanupProofSlots({ ...proofRoot, payload: payloadOf(allowed) })).toBe(allowed);
		expect(() => captureCleanupProofSlots({ ...proofRoot, payload: payloadOf(`${prefix}d${suffix}`) })).toThrow(
			InputValidationError,
		);
	});

	it("requires a file slot that can represent the root entry file", () => {
		expect(() => captureCleanupProofSlots({ ...proofRoot, payload: payloadOf("ddfdf") })).toThrow(InputValidationError);
	});

	it.each([
		["uses another device", ["1:5:1", "2:6:1:1"]],
		["reuses a file identity", ["1:5:1", proofRoot.seal]],
	] as const)("requires distinct identities on the capture device when the proof %s", (_description, payload) => {
		expect(() => captureCleanupProofSlots({ ...proofRoot, payload })).toThrow(InputValidationError);
	});

	it("bounds the device and inode components of the proof to unsigned 64-bit values", () => {
		const maximum = "18446744073709551615";
		const aboveMaximum = "18446744073709551616";
		expect(captureCleanupProofSlots(proofAt(maximum, maximum))).toBe("df");
		expect(() => captureCleanupProofSlots(proofAt(aboveMaximum, maximum))).toThrow(InputValidationError);
		expect(() => captureCleanupProofSlots(proofAt(maximum, aboveMaximum))).toThrow(InputValidationError);
	});
});

function proofAt(device: string, fileInode: string): CaptureCleanupProof {
	return {
		root: `${device}:1:1`,
		operations: `${device}:2:1`,
		capture: `${device}:3:1`,
		seal: `${device}:4:1:1`,
		payload: [`${device}:5:1`, `${device}:${fileInode}:1:1`],
	};
}

function payloadOf(slots: string): readonly string[] {
	return Array.from(slots, (slot, index) => {
		const inode = index + 5;
		return slot === "d" ? `1:${inode}:1` : `1:${inode}:1:1`;
	});
}

function revokedProxy(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function validationFailure(action: () => unknown): InputValidationError {
	try {
		action();
	} catch (error) {
		assert.ok(Error.isError(error) && error instanceof InputValidationError);
		return error;
	}
	throw new Error("Expected input rejection");
}

describe.each([
	["parseCaptureCleanupRequest", parseCaptureCleanupRequest],
	["parseCaptureCleanupPlan", parseCaptureCleanupPlan],
] as const)("%s", (_name, parse) => {
	it("rejects a revoked proxy with its native inspection error as the cause", () => {
		const error = validationFailure(() => parse(revokedProxy()));
		expect(error.cause).toBeInstanceOf(TypeError);
	});

	it("retains a revoked proxy thrown during inspection as a nested cause", () => {
		const revoked = revokedProxy();
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw revoked;
				},
			},
		);
		const { cause } = validationFailure(() => parse(input));
		assert.ok(cause instanceof Error);
		expect(Object.is(cause.cause, revoked)).toBe(true);
	});
});
