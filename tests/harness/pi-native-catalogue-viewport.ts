import assert from "node:assert/strict";
import { createRequire } from "node:module";

import type { NativeSelector } from "./pi-native-selector.ts";

interface Component {
	readonly render: (width: number) => string[];
	readonly invalidate: () => void;
}
interface Terminal {
	readonly start: (input: (data: string) => void, resize: () => void) => void;
	readonly stop: () => void;
	readonly drainInput: () => Promise<void>;
	readonly write: (data: string) => void;
	readonly columns: number;
	readonly rows: number;
	readonly kittyProtocolActive: boolean;
	readonly moveBy: (lines: number) => void;
	readonly hideCursor: () => void;
	readonly showCursor: () => void;
	readonly clearLine: () => void;
	readonly clearFromCursor: () => void;
	readonly clearScreen: () => void;
	readonly setTitle: (title: string) => void;
	readonly setProgress: (active: boolean) => void;
	readonly setProgramStatus: (status: unknown) => void;
}
interface NativeTuiModule {
	readonly Text: new (text: string, paddingX?: number, paddingY?: number) => Component;
	readonly Spacer: new (lines: number) => Component;
	readonly TuiAltScreen: new (terminal: Terminal) => {
		readonly setLayoutRoot: (root: Component) => void;
		readonly setFocus: (component: Component) => void;
		readonly start: () => void;
		readonly stop: () => void;
		readonly renderNow: () => void;
		readonly getScreenLines: () => string[];
	};
	readonly stripTerminalSequences: (text: string) => string;
}
interface ViewportModule {
	readonly createChatViewport: (options: {
		readonly document: Component;
		readonly pendingMessages: Component;
		readonly status: Component;
		readonly widgetsAbove: Component;
		readonly editor: Component;
		readonly footer: Component;
		readonly scrollbar: string;
	}) => { readonly root: Component };
}

function isNativeTui(value: unknown): value is NativeTuiModule {
	return (
		typeof value === "object" &&
		value !== null &&
		"Text" in value &&
		typeof value.Text === "function" &&
		"Spacer" in value &&
		typeof value.Spacer === "function" &&
		"TuiAltScreen" in value &&
		typeof value.TuiAltScreen === "function" &&
		"stripTerminalSequences" in value &&
		typeof value.stripTerminalSequences === "function"
	);
}
function isViewport(value: unknown): value is ViewportModule {
	return (
		typeof value === "object" &&
		value !== null &&
		"createChatViewport" in value &&
		typeof value.createChatViewport === "function"
	);
}
function noop(): void {}

// Use Pi's installed fullscreen composition and keyboard dispatcher, not a height-only approximation.
export async function nativeCatalogueViewport(message: string, selector: NativeSelector, width: number) {
	const root = import.meta.resolve("@earendil-works/pi-coding-agent");
	const require = createRequire(root);
	const tui: unknown = await import(require.resolve("@earendil-works/pi-tui"));
	const viewport: unknown = await import(new URL("modes/interactive/chat-viewport.js", root).href);
	assert.ok(isNativeTui(tui));
	assert.ok(isViewport(viewport));
	const state: { input?: (data: string) => void } = {};
	const terminal: Terminal = {
		start: (onInput) => {
			state.input = onInput;
		},
		stop: noop,
		drainInput: () => Promise.resolve(),
		write: noop,
		columns: width,
		rows: 24,
		kittyProtocolActive: false,
		moveBy: noop,
		hideCursor: noop,
		showCursor: noop,
		clearLine: noop,
		clearFromCursor: noop,
		clearScreen: noop,
		setTitle: noop,
		setProgress: noop,
		setProgramStatus: noop,
	};
	const empty: Component = { render: () => [], invalidate: noop };
	const document = new tui.Text(`\n${message}`, 1, 0);
	const layout = viewport.createChatViewport({
		document,
		pendingMessages: empty,
		status: empty,
		widgetsAbove: new tui.Spacer(1),
		editor: selector,
		footer: new tui.Text("/work\nfixture · 0 tokens", 0, 0),
		scrollbar: "auto",
	});
	const screen = new tui.TuiAltScreen(terminal);
	screen.setLayoutRoot(layout.root);
	screen.setFocus(selector);
	screen.start();
	return {
		metadataLines: document.render(width).map((line) => tui.stripTerminalSequences(line).trimEnd()),
		frame: () => {
			screen.renderNow();
			return screen.getScreenLines().map((line) => tui.stripTerminalSequences(line).trimEnd());
		},
		key: (key: string) => {
			assert.ok(state.input);
			state.input(key);
		},
		dispose: () => {
			screen.stop();
		},
	};
}
