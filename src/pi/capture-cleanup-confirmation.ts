import { stripVTControlCharacters } from "node:util";

import { rawKeyHint, truncateToVisualLines } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, Key, matchesKey } from "@earendil-works/pi-tui";
import type { KeyId } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

const TITLE = "Delete retired draft COPY capture?";
const CONFIRM = "tui.select.confirm";
const CANCEL = "tui.select.cancel";
const MOVE_UP = "tui.select.up";
const MOVE_DOWN = "tui.select.down";
const SEARCH = "tui.altScreen.search";
const DEBUG_KEY = Key.ctrlShift("d");
const FALLBACK_KEYS = [Key.escape, Key.up, Key.down];
const SELECT_RESERVATIONS = [CANCEL, MOVE_UP, MOVE_DOWN] as const;
const DELETE_KEYS = ["d", "y", "x"] as const;
const MAX_KEY_LABEL_LENGTH = 24;

const ASCII_KEY_INPUTS = Array.from({ length: 128 }, (_, byte) => String.fromCodePoint(byte));
// Probe common terminal inputs with Pi's matcher rather than attempting to invert its key decoder.
const CLEANUP_KEY_INPUTS = [
	...ASCII_KEY_INPUTS,
	...ASCII_KEY_INPUTS.map((input) => `\u001B${input}`),
	...["A", "B", "C", "D", "E", "F", "H"].flatMap((suffix) => [`\u001B[${suffix}`, `\u001BO${suffix}`]),
	...["A", "B", "C", "D"].flatMap((suffix) => [`\u001B[1;5${suffix}`, `\u001BO${suffix.toLowerCase()}`]),
	...["P", "Q", "R", "S"].map((suffix) => `\u001BO${suffix}`),
	// Pi excludes CSI R because it collides with cursor position reports.
	...["P", "Q", "S"].map((suffix) => `\u001B[${suffix}`),
	...["A", "B", "C", "D", "E", "5~", "6~"].map((suffix) => `\u001B[[${suffix}`),
	...[1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24].map((code) => `\u001B[${code}~`),
	"\u001B[Z",
	"\u001BOM",
	"\u001B[9u",
	"\u001B[13u",
	"\u001B[27u",
	...[2, 3, 4, 5, 6].map((modifier) => `\u001B[13;${modifier}u`),
	"\u001B[57414;4u",
	"\u001B[27;4;13~",
];

const GRAPHICS_CONTROLS = ["\u001B_", "\u001BP", "\u001B]1337;", "\u0090", "\u009D", "\u009F"];

type CaptureCleanupTui = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0];
type PaintedRows = readonly string[] | "graphics";
type MovementDirection = "up" | "down";
type CaptureChoice = "keep" | "delete" | "confirm";

function canonicalKeyId(keyId: string): string {
	const key = keyId
		.toLowerCase()
		.replace(/(?<=^|\+)return$/u, Key.enter)
		.replace(/(?<=^|\+)esc$/u, Key.escape);
	// Pi ignores modifier order, and the base key can itself be a plus sign.
	return key.replace(
		/^(?:(?:alt|ctrl|shift|super)\+)+/u,
		(prefix) => `${prefix.slice(0, -1).split("+").toSorted().join("+")}+`,
	);
}

function keyLabel(keys: readonly string[]): string | undefined {
	const label = keys.join("/");
	if (label.length > MAX_KEY_LABEL_LENGTH || !/^[!-~]+$/u.test(label)) {
		return undefined;
	}
	// Format the host manager's keys, not the bindings of a potentially separate Pi import.
	return stripVTControlCharacters(rawKeyHint(label, "")).trimEnd();
}

function matchingKeyInputs(key: KeyId): readonly string[] {
	return CLEANUP_KEY_INPUTS.filter((input) => matchesKey(input, key));
}

function isUsableKey(key: KeyId, isUsable: (input: string) => boolean): boolean {
	const inputs = matchingKeyInputs(key);
	return inputs.length > 0 && inputs.every((input) => isUsable(input));
}

function confirmationKeys(
	keys: ReadonlyDeep<KeybindingsManager>,
	isIntercepted: (input: string) => boolean,
): { readonly label: string; readonly keyIds: readonly KeyId[] } | undefined {
	const confirmKeys = keys.getKeys(CONFIRM);
	const reserved = new Set([
		...FALLBACK_KEYS,
		// Pi handles the global debug chord before dispatching input to the overlay.
		DEBUG_KEY,
		...SELECT_RESERVATIONS.flatMap((binding) => keys.getKeys(binding)).map((key) => canonicalKeyId(key)),
	]);
	const reservedInput = (input: string) =>
		FALLBACK_KEYS.some((key) => matchesKey(input, key)) ||
		SELECT_RESERVATIONS.some((binding) => keys.matches(input, binding));
	const keyIds: KeyId[] = [];
	for (const key of confirmKeys) {
		if (reserved.has(canonicalKeyId(key)) || matchingKeyInputs(key).some((input) => reservedInput(input))) {
			return undefined;
		}
		if (isUsableKey(key, (input) => !isIntercepted(input) && keys.matches(input, CONFIRM))) {
			keyIds.push(key);
		}
	}
	const label = keyLabel(keyIds);
	return label === undefined ? undefined : { label, keyIds };
}

function deleteConfirmationKey(
	keys: ReadonlyDeep<KeybindingsManager>,
	isBlocked: (input: string) => boolean,
): (typeof DELETE_KEYS)[number] | undefined {
	// A held modified key can lose its modifier. Use a different base key from Select and navigation.
	const reserved = new Set(
		([CONFIRM, ...SELECT_RESERVATIONS] as const)
			.flatMap((binding) => keys.getKeys(binding))
			.map((key) => canonicalKeyId(key).split("+").at(-1)),
	);
	return DELETE_KEYS.find(
		(key) => !reserved.has(key) && !isBlocked(key) && !isBlocked(`\u001B[${key.codePointAt(0)}u`),
	);
}

function isMarkedKeyPress(input: string): boolean {
	// The event type follows the modifier field. A colon in the key field can denote an alternate key instead.
	return input.startsWith("\u001B[") && /^\d+(?::\d*){0,2};\d+:1[~uABCDFHPQS]$/u.test(input.slice(2));
}

function configuredKeepKeyLabel(
	keys: ReadonlyDeep<KeybindingsManager>,
	isIntercepted: (input: string) => boolean,
): string | undefined {
	for (const key of keys.getKeys(CANCEL)) {
		const label = keyLabel([key]);
		if (
			label !== undefined &&
			label.length <= MAX_KEY_LABEL_LENGTH &&
			isUsableKey(key, (input) => !isIntercepted(input) && keys.matches(input, CANCEL))
		) {
			return label;
		}
	}
	return undefined;
}

function movementForInput(
	keys: ReadonlyDeep<KeybindingsManager>,
	input: string,
): MovementDirection | "conflict" | undefined {
	const configuredUp = keys.matches(input, MOVE_UP);
	const configuredDown = keys.matches(input, MOVE_DOWN);
	if (configuredUp && configuredDown) {
		return "conflict";
	}
	if (configuredUp || configuredDown) {
		return configuredUp ? "up" : "down";
	}
	if (matchesKey(input, Key.up)) {
		return "up";
	}
	return matchesKey(input, Key.down) ? "down" : undefined;
}

function movementKeyLabel(
	keys: ReadonlyDeep<KeybindingsManager>,
	direction: MovementDirection,
	isBlocked: (input: string) => boolean,
): string | undefined {
	const binding = direction === "up" ? MOVE_UP : MOVE_DOWN;
	for (const key of [...keys.getKeys(binding), Key[direction]]) {
		if (!isUsableKey(key, (input) => !isBlocked(input) && movementForInput(keys, input) === direction)) {
			continue;
		}
		if (canonicalKeyId(key) === Key.up) {
			return "↑";
		}
		if (canonicalKeyId(key) === Key.down) {
			return "↓";
		}
		const label = keyLabel([key]);
		if (label !== undefined && label.length <= MAX_KEY_LABEL_LENGTH) {
			return label;
		}
	}
	return undefined;
}

function movementHelp(
	keys: ReadonlyDeep<KeybindingsManager>,
	isBlocked: (input: string) => boolean,
): string | undefined {
	const down = movementKeyLabel(keys, "down", isBlocked);
	if (down === undefined) {
		return undefined;
	}
	const up = movementKeyLabel(keys, "up", isBlocked);
	if (up === "↑" && down === "↓") {
		return "↑/↓ move";
	}
	return up === undefined ? `${down} down` : `${up} up · ${down} down`;
}

function paintedRowsWithoutGraphics(lines: readonly string[], top: number, rows: number): PaintedRows {
	// The raw frame does not establish painted image coverage: iTerm2's cursor-up counts reserved rows, not image height.
	// An anchor outside the viewport can still obscure the review, so check before slicing or stripping controls.
	for (const line of lines) {
		if (typeof line !== "string") {
			return [];
		}
		if (GRAPHICS_CONTROLS.some((control) => line.includes(control))) {
			return "graphics";
		}
	}
	return lines.slice(top, top + rows);
}

// Pi can paint flashes over the fullscreen overlay or scroll the regular terminal viewport.
function visiblePaintedRows(tui: ReadonlyDeep<CaptureCleanupTui>, columns: number, rows: number): PaintedRows {
	const renderer: ReadonlyDeep<CaptureCleanupTui> & {
		readonly getScreenLines?: () => readonly string[];
		readonly captureRenderState?: () => {
			readonly previousLines: readonly string[];
			readonly previousWidth: number;
			readonly previousHeight: number;
			readonly previousViewportTop: number;
		};
	} = tui;
	if (tui.mode === "fullscreen") {
		const screen = renderer.getScreenLines?.();
		return screen?.length === rows ? paintedRowsWithoutGraphics(screen, 0, rows) : [];
	}
	if (tui.mode !== "regular") {
		return [];
	}
	const state = renderer.captureRenderState?.();
	if (
		state?.previousWidth !== columns ||
		state.previousHeight !== rows ||
		!Array.isArray(state.previousLines) ||
		!Number.isSafeInteger(state.previousViewportTop) ||
		state.previousViewportTop < 0
	) {
		return [];
	}
	return paintedRowsWithoutGraphics(state.previousLines, state.previousViewportTop, rows);
}

export async function confirmCaptureCleanup(
	ui: ReadonlyDeep<Pick<ExtensionUIContext, "custom" | "notify">>,
	evidence: string,
	signal: Readonly<AbortSignal>,
	title = TITLE,
): Promise<boolean> {
	const listener: { cancel?: () => void } = {};
	try {
		return await ui.custom<boolean>(
			(tui, _theme, keys, done) => {
				// Pi handles search before dispatching input to a fullscreen overlay, even when it has focus.
				const fullscreen = tui.mode === "fullscreen";
				const isIntercepted = (input: string) =>
					matchesKey(input, DEBUG_KEY) || (fullscreen && keys.matches(input, SEARCH));
				const keepLabel = isUsableKey(Key.escape, (input) => !isIntercepted(input))
					? "Esc"
					: configuredKeepKeyLabel(keys, isIntercepted);
				if (signal.aborted || keepLabel === undefined) {
					done(false);
					if (!signal.aborted) {
						ui.notify("Capture kept: no usable Keep key in fullscreen Pi.", "warning");
					}
					return { render: () => [], invalidate: () => {} };
				}
				listener.cancel = () => {
					done(false);
				};
				signal.addEventListener("abort", listener.cancel, { once: true });
				const keepsCapture = (input: string) => matchesKey(input, Key.escape) || keys.matches(input, CANCEL);
				const isUnavailable = (input: string) => isIntercepted(input) || keepsCapture(input);
				const movement = movementHelp(keys, isUnavailable);
				const confirmation = confirmationKeys(keys, isIntercepted);
				const deleteKey = deleteConfirmationKey(
					keys,
					(input) =>
						isUnavailable(input) || movementForInput(keys, input) !== undefined || keys.matches(input, CONFIRM),
				);
				const keepHelp = `${keepLabel} keep`;
				let controls = "No safe delete key";
				if (movement === undefined) {
					controls = "No safe forward key";
				} else if (confirmation === undefined) {
					controls = "No safe select key";
				} else if (deleteKey !== undefined) {
					controls = `${movement} · ${confirmation.label} select`;
				}
				const help = `${controls} · ${keepHelp}`;
				let page = 0;
				let choice: CaptureChoice = "keep";
				let deleteSequenceStarted = false;
				let graphicsBlocked = false;
				let width = 0;
				let rows = 0;
				let pageFrame: "pending" | { readonly more: boolean; readonly lines: readonly string[] } = "pending";
				return {
					render: (columns) => {
						if (columns !== width || tui.terminal.rows !== rows) {
							width = columns;
							({ rows } = tui.terminal);
							page = 0;
							choice = "keep";
							deleteSequenceStarted = false;
						}
						if (width < Math.max(title.length, help.length) || rows < 5) {
							pageFrame = "pending";
							return truncateToVisualLines(
								`Resize terminal to review, or ${keepLabel} to keep capture.`,
								rows,
								width,
								0,
								"start",
							).visualLines;
						}
						if (movement === undefined || confirmation === undefined || deleteKey === undefined) {
							return ["Capture review blocked", "> Keep capture", help];
						}
						if (graphicsBlocked) {
							return [
								"Capture review blocked",
								...truncateToVisualLines(
									"Inline images block safe review. Retry without inline images.",
									rows - 3,
									width,
								).visualLines,
								"> Keep capture",
								`${confirmation.label} select · ${keepHelp}`,
							];
						}
						const { visualLines } = truncateToVisualLines(evidence, Infinity, width);
						const pageSize = rows - 4;
						const pages = Math.ceil(visualLines.length / pageSize);
						const more = page + 1 < pages;
						const deleteLabel = choice === "confirm" ? "Confirm deletion" : "Delete capture";
						const deleteChoice = `${choice === "keep" ? "  " : "> "}${deleteLabel}`;
						const lines = [
							title,
							...visualLines.slice(page * pageSize, (page + 1) * pageSize),
							`${choice === "keep" ? "> " : "  "}Keep capture`,
							more ? `  More evidence (${page + 1}/${pages})` : deleteChoice,
							choice === "confirm" ? `${confirmation.label} then ${deleteKey} delete · ${keepHelp}` : help,
						];
						pageFrame = { more, lines };
						return lines;
					},
					handleInput: (data) => {
						if (isIntercepted(data)) {
							return;
						}
						if (keepsCapture(data)) {
							done(false);
							return;
						}
						if (movement === undefined || confirmation === undefined || deleteKey === undefined) {
							return;
						}
						const direction = movementForInput(keys, data);
						if (direction === "conflict") {
							return;
						}
						const confirming =
							direction === undefined &&
							keys.matches(data, CONFIRM) &&
							confirmation.keyIds.some((key) => matchesKey(data, key));
						if (graphicsBlocked) {
							if (confirming) {
								done(false);
							}
							return;
						}
						// Pi gives the component focus before painting, including after a choice changes.
						if (
							pageFrame === "pending" ||
							width !== tui.terminal.columns ||
							rows !== tui.terminal.rows ||
							signal.aborted
						) {
							return;
						}
						if (confirming && choice === "keep") {
							done(false);
							return;
						}
						const selectingDelete = confirming && choice === "delete";
						const startingSequence = confirming && choice === "confirm";
						const finishingDelete =
							choice === "confirm" &&
							deleteSequenceStarted &&
							direction === undefined &&
							!keys.matches(data, CONFIRM) &&
							matchesKey(data, deleteKey);
						if (!selectingDelete && !startingSequence && !finishingDelete && direction === undefined) {
							return;
						}
						const painted = visiblePaintedRows(tui, width, rows);
						if (painted === "graphics") {
							graphicsBlocked = true;
							tui.requestRender();
							return;
						}
						const expected = pageFrame.lines;
						const screen = painted.map((line) => stripVTControlCharacters(line).trimEnd());
						if (!screen.some((_, start) => expected.every((line, index) => line.trimEnd() === screen[start + index]))) {
							return;
						}
						if (selectingDelete || startingSequence || finishingDelete) {
							if (isKeyRepeat(data) || isKeyRelease(data)) {
								return;
							}
							if (startingSequence) {
								deleteSequenceStarted = true;
								return;
							}
							if (finishingDelete || isMarkedKeyPress(data)) {
								done(true);
								return;
							}
							choice = "confirm";
						} else if (direction === "down") {
							if (pageFrame.more) {
								page += 1;
							} else if (choice === "keep") {
								choice = "delete";
							} else {
								return;
							}
						} else if (choice === "keep") {
							page = Math.max(0, page - 1);
						} else {
							choice = "keep";
						}
						deleteSequenceStarted = false;
						pageFrame = "pending";
						tui.requestRender();
					},
					invalidate: () => {
						deleteSequenceStarted = false;
						pageFrame = "pending";
					},
				};
			},
			// Inline prompts can scroll their evidence out of view; each overlay page fits the viewport.
			{
				overlay: true,
				overlayOptions: { width: "100%", anchor: "top-left" },
				blocked: { kind: "permission", message: title },
			},
		);
	} finally {
		if (listener.cancel) {
			signal.removeEventListener("abort", listener.cancel);
		}
	}
}
