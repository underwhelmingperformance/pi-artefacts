import {
	APP_DATA_LIMITS,
	appDataIncarnation,
	documentKey,
	parseAppDataDocument,
	positiveRevision,
} from "../domain/app-data-value.ts";
import type { AppDataGet, AppDataPage, AppDataReceipt } from "../domain/app-data-value.ts";
import { arrayValues, fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { PageDataAction, PageDataCode } from "./page-data-operation.ts";

type OperationValue = AppDataGet | AppDataPage | AppDataReceipt;
export type PageOperationReply =
	| { readonly ok: true; readonly value: OperationValue }
	| { readonly ok: false; readonly code: PageDataCode };

export type PageDataReply = PageOperationReply | { readonly ok: true; readonly value: { readonly token: string } };

function scope(fields: ReadonlyMap<string, unknown>) {
	return fields.has("incarnation") ? { incarnation: appDataIncarnation(fields.get("incarnation")) } : {};
}

function decodeValue(action: PageDataAction, value: unknown): OperationValue {
	if (action === "get") {
		const fields = fixedDataFields(value, [[], ["incarnation"], ["document"], ["incarnation", "document"]]);
		return {
			...scope(fields),
			...(fields.has("document") ? { document: parseAppDataDocument(fields.get("document")) } : {}),
		};
	}
	if (action === "list") {
		const base = ["revision", "items"];
		const fields = fixedDataFields(value, [base, [...base, "incarnation"], [...base, "incarnation", "nextCursor"]]);
		const revision = fields.get("revision");
		const items = arrayValues(fields.get("items"), APP_DATA_LIMITS.pageItems).map((item) => parseAppDataDocument(item));
		const cursor = fields.get("nextCursor");
		if (
			fields.has("nextCursor") &&
			(typeof cursor !== "string" || !cursor || new TextEncoder().encode(cursor).length > APP_DATA_LIMITS.cursorBytes)
		) {
			throw new InputValidationError("Invalid application data cursor");
		}
		if (!fields.has("incarnation") && (revision !== 0 || items.length > 0)) {
			throw new InputValidationError("Missing application data incarnation");
		}
		return {
			...scope(fields),
			revision: fields.has("incarnation") ? positiveRevision(revision) : 0,
			items,
			...(typeof cursor === "string" ? { nextCursor: cursor } : {}),
		};
	}
	const fields = fixedDataFields(value, [["action", "key", "incarnation", "revision"]]);
	if (fields.get("action") !== action) {
		throw new InputValidationError("Unexpected application data receipt action");
	}
	return {
		action,
		key: documentKey(fields.get("key")),
		incarnation: appDataIncarnation(fields.get("incarnation")),
		revision: positiveRevision(fields.get("revision")),
	};
}

export function decodePageDataReply(action: PageDataAction, data: unknown): PageOperationReply {
	try {
		const fields = fixedDataFields(data, [
			["ok", "value"],
			["ok", "code"],
		]);
		if (fields.get("ok") === true) {
			return { ok: true, value: decodeValue(action, fields.get("value")) };
		}
		const code = fields.get("code");
		if (
			fields.get("ok") === false &&
			(code === "conflict" || code === "invalid" || code === "denied" || code === "unavailable")
		) {
			return { ok: false, code };
		}
	} catch {
		return { ok: false, code: "unavailable" };
	}
	return { ok: false, code: "unavailable" };
}
