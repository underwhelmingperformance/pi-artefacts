import { ReviewConflictError } from "../domain/review-journal.ts";
import { headersMatch } from "./local-approval.ts";

export function formLength(
	headers: readonly string[],
	host: string,
	origin: string,
	maximum: number,
): number | undefined {
	const index = headers.findIndex(
		(header, position) => position % 2 === 0 && header.toLowerCase() === "content-length",
	);
	const length = index === -1 ? undefined : headers[index + 1];
	if (length === undefined || !/^[1-9][0-9]{0,5}$/u.test(length) || Number(length) > maximum) {
		return undefined;
	}
	return headersMatch(headers, {
		host,
		origin,
		"content-type": "application/x-www-form-urlencoded",
		"content-length": length,
		"transfer-encoding": undefined,
		"content-encoding": undefined,
		expect: undefined,
	})
		? Number(length)
		: undefined;
}

export function formValue(body: string, prefix: string): string | undefined {
	if (!body.startsWith(prefix)) {
		return undefined;
	}
	const value = body.slice(prefix.length);
	if (/[^a-zA-Z0-9*_.+%-]/u.test(value)) {
		return undefined;
	}
	try {
		return decodeURIComponent(value.replaceAll("+", " "));
	} catch (error) {
		if (error instanceof URIError) {
			return undefined;
		}
		throw error;
	}
}

export function revisionConflict(error: unknown): boolean {
	return reviewConflict(error, "revision");
}

export function reviewConflict(error: unknown, kind: ReviewConflictError["kind"]): boolean {
	const seen = new Set<AggregateError>();
	while (error instanceof AggregateError && !seen.has(error)) {
		seen.add(error);
		error = error.cause;
	}
	return error instanceof ReviewConflictError && error.kind === kind;
}
