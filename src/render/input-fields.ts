import { dataFields } from "../domain/input-errors.ts";
import { RenderError } from "./types.ts";

export function renderDataFields(value: unknown, message: string): ReadonlyMap<string, unknown> {
	try {
		return dataFields(value);
	} catch (error) {
		throw new RenderError("invalid-input", message, {
			cause: new Error("Input inspection failed", { cause: error }),
		});
	}
}
