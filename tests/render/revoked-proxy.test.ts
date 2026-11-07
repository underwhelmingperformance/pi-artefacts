import { runInNewContext } from "node:vm";

import { assert, describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";

const input = { format: "html", source: "x", title: "", resources: {} };
const nullValue: unknown = JSON.parse("null");
const positions = [
	{
		name: "input",
		wrap: (value: unknown): unknown => value,
		message: "Invalid document render input",
		nullMessage: "Invalid document render input",
	},
	{
		name: "resources",
		wrap: (value: unknown): unknown => ({ ...input, resources: value }),
		message: "Invalid renderer resource map",
		nullMessage: "Invalid document render input",
	},
	{
		name: "limits",
		wrap: (value: unknown): unknown => ({ ...input, limits: value }),
		message: "Invalid renderer limits",
		nullMessage: "Invalid renderer limits",
	},
];

const inspectionFailures: readonly { readonly kind: string; readonly createFailure: () => unknown }[] = [
	{ kind: "foreign-realm Error", createFailure: (): unknown => runInNewContext('new Error("inspection sentinel")') },
	{ kind: "non-Error value", createFailure: () => Symbol("inspection sentinel") },
	{
		kind: "revoked proxy value",
		createFailure: () => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			return proxy;
		},
	},
];

describe("revoked renderer input proxies", () => {
	it.each(positions)(
		"normalises $name inspection failure and preserves its actual cause",
		async ({ wrap, message }) => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			const inspectionFailure: unknown = expect.any(TypeError);
			await expect(renderDocument(wrap(proxy))).rejects.toStrictEqual(
				new RenderError("invalid-input", message, {
					cause: new Error("Input inspection failed", { cause: inspectionFailure }),
				}),
			);
		},
	);

	it.each(
		positions.flatMap(({ name, wrap, message }) =>
			inspectionFailures.map(({ kind, createFailure }) => ({ name, wrap, message, kind, createFailure })),
		),
	)("preserves the actual $kind from $name descriptor inspection", async ({ wrap, message, createFailure }) => {
		const failure = createFailure();
		const proxy = new Proxy(
			{},
			{
				ownKeys() {
					throw failure;
				},
			},
		);
		const caught: unknown = await renderDocument(wrap(proxy)).catch((error: unknown) => error);
		assert.instanceOf(caught, RenderError);
		const { cause } = caught;
		assert.instanceOf(cause, Error);
		expect({
			reason: caught.reason,
			message: caught.message,
			inspection: cause.message,
			preserved: cause.cause === failure,
		}).toStrictEqual({
			reason: "invalid-input",
			message,
			inspection: "Input inspection failed",
			preserved: true,
		});
	});

	it.each(positions)("rejects $name arrays without evaluating their getters", async ({ wrap, message }) => {
		const value: unknown[] = [];
		let reads = 0;
		Object.defineProperty(value, "inspection", {
			enumerable: true,
			get() {
				reads += 1;
				throw new Error("Array getter must not run");
			},
		});
		const expected = new RenderError("invalid-input", message, {
			cause: new Error("Input inspection failed", {
				cause: new InputValidationError("Expected a plain record."),
			}),
		});
		await expect(renderDocument(wrap(value))).rejects.toStrictEqual(expected);
		expect(reads).toBe(0);
	});

	it.each(positions)("rejects $name null records without inspecting properties", async ({ wrap, nullMessage }) => {
		await expect(renderDocument(wrap(nullValue))).rejects.toStrictEqual(new RenderError("invalid-input", nullMessage));
	});
});
