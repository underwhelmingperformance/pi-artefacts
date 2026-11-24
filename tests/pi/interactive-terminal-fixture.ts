import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";

import type { InteractiveModeOptions } from "@earendil-works/pi-coding-agent";

function noEffect() {}

export function captureTerminal(columns: number, rows: number, kittyProtocolActive = false) {
	const handlers: { input?: (data: string) => void; write?: (frame: string) => void } = {};
	const terminal: NonNullable<InteractiveModeOptions["terminal"]> = {
		columns,
		rows,
		kittyProtocolActive,
		start: (input) => {
			handlers.input = input;
		},
		stop: noEffect,
		drainInput: () => Promise.resolve(),
		write: (data) => {
			handlers.write?.(data);
		},
		moveBy: noEffect,
		hideCursor: noEffect,
		showCursor: noEffect,
		clearLine: noEffect,
		clearFromCursor: noEffect,
		clearScreen: noEffect,
		setTitle: noEffect,
		setProgress: noEffect,
		setProgramStatus: noEffect,
	};
	return {
		terminal,
		input: (data: string) => {
			assert.ok(handlers.input);
			handlers.input(data);
		},
		frame: (match: (frame: string) => boolean, options?: { readonly raw?: boolean }) => {
			const seen = Promise.withResolvers<string>();
			handlers.write = (data) => {
				const frame = options?.raw === true ? data : stripVTControlCharacters(data.replaceAll(/\[\d+;\d+H/gu, "$&\n"));
				if (match(frame)) {
					delete handlers.write;
					seen.resolve(frame);
				}
			};
			return seen.promise;
		},
	};
}
