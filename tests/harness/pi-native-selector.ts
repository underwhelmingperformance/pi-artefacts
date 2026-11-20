import assert from "node:assert/strict";

import { initTheme } from "@earendil-works/pi-coding-agent";

export interface NativeSelector {
	readonly invalidate: () => void;
	readonly render: (width: number) => string[];
	readonly handleInput: (data: string) => void;
	readonly dispose: () => void;
}

interface SelectorModule {
	readonly ExtensionSelectorComponent: new (
		title: string,
		options: string[],
		onSelect: (value: string) => void,
		onCancel: () => void,
	) => NativeSelector;
}

function isSelectorModule(value: unknown): value is SelectorModule {
	return (
		typeof value === "object" &&
		value !== null &&
		"ExtensionSelectorComponent" in value &&
		typeof value.ExtensionSelectorComponent === "function"
	);
}

// Pi does not export its native dialogue renderer; exercise the pinned installed implementation, not a replica.
export async function nativeSelector(
	title: string,
	options: readonly string[],
	onSelect: (value: string) => void,
	onCancel: () => void = () => {},
) {
	const root = import.meta.resolve("@earendil-works/pi-coding-agent");
	initTheme("dark");
	const module: unknown = await import(new URL("modes/interactive/components/extension-selector.js", root).href);
	assert.ok(isSelectorModule(module));
	return new module.ExtensionSelectorComponent(title, [...options], onSelect, onCancel);
}
