/** Extension command shortcuts: defaults, rebinding, and built-in keys that stay the app's. */
import { defineDesktopExtension } from "@knightcodeai/cli/desktop";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const listeners = vi.hoisted(() => {
	const added: ((event: unknown) => void)[] = [];
	Object.assign(globalThis, {
		window: {
			knightcode: { platform: "win32" },
			addEventListener: (name: string, listener: (event: unknown) => void) => {
				if (name === "keydown") added.push(listener);
			},
			removeEventListener() {},
		},
	});
	return added;
});
vi.mock("../../src/renderer/client.ts", () => ({
	client: {
		onNotification: () => () => {},
		onServerRequest: () => () => {},
		onHostEvent: () => () => {},
		host: () => Promise.resolve({}),
	},
	RequestError: class extends Error {},
}));

import {
	commandKeys,
	extensionCommands,
	shortcutLabel,
	startCommandShortcuts,
} from "../../src/renderer/extensions/command-shortcuts.ts";
import { desktopExtensions } from "../../src/renderer/extensions/runtime.ts";
import { setBindingOverrides } from "../../src/renderer/keys.ts";

const run = vi.fn();
let available = true;
let dialogOpen = false;
let handle: { dispose(): void } | undefined;
beforeEach(() => {
	// Only now: the diff library registers custom elements at import when these exist.
	Object.assign(globalThis, {
		HTMLElement: class {},
		Element: class {},
		document: { querySelector: () => (dialogOpen ? {} : null) },
	});
	dialogOpen = false;
	run.mockClear();
	available = true;
	handle = desktopExtensions
		.prepare(
			"external-a",
			defineDesktopExtension((app) => {
				app.experimental_registerCommand({
					id: "go",
					label: () => "Go",
					defaultKeys: ["mod+alt+y"],
					experimental_available: () => available,
					experimental_run: run,
				});
				app.experimental_registerCommand({
					id: "steal",
					label: () => "Steal",
					defaultKeys: ["mod+k"],
					experimental_run: run,
				});
			}),
			"revision",
		)
		.commit();
	startCommandShortcuts(new AbortController().signal);
});
afterEach(() => {
	handle?.dispose();
	listeners.length = 0;
	setBindingOverrides(undefined);
});

function press(
	key: string,
	modifiers: { ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; repeat?: boolean },
	prevented = false,
) {
	const event = {
		key,
		code: `Key${key.toUpperCase()}`,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		metaKey: false,
		...modifiers,
		target: null,
		defaultPrevented: prevented,
		getModifierState: () => false,
		preventDefault: vi.fn(),
	};
	for (const listener of listeners) listener(event);
	return event;
}

test("a command runs on its own shortcut while it is available", () => {
	expect(press("y", { ctrlKey: true, altKey: true }).preventDefault).toHaveBeenCalled();
	expect(run).toHaveBeenCalledTimes(1);
	press("y", { ctrlKey: true });
	available = false;
	expect(press("y", { ctrlKey: true, altKey: true }).preventDefault).not.toHaveBeenCalled();
	expect(run).toHaveBeenCalledTimes(1);
});

test("keys a built-in shortcut has, or a field already handled, never reach an extension", () => {
	expect(press("k", { ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
	press("y", { ctrlKey: true, altKey: true }, true);
	expect(run).not.toHaveBeenCalled();
});

test("a rebinding replaces the default, and clearing it leaves none", () => {
	setBindingOverrides({ "external-a/go": ["mod+alt+u"] });
	expect(commandKeys(extensionCommands().find((entry) => entry.id === "external-a/go")!)).toEqual(["mod+alt+u"]);
	press("y", { ctrlKey: true, altKey: true });
	expect(run).not.toHaveBeenCalled();
	press("u", { ctrlKey: true, altKey: true });
	expect(run).toHaveBeenCalledTimes(1);
	expect(shortcutLabel("external-a/go")).toBe("Ctrl+Alt+U");
	setBindingOverrides({ "external-a/go": [] });
	expect(shortcutLabel("external-a/go")).toBe("");
	press("u", { ctrlKey: true, altKey: true });
	expect(run).toHaveBeenCalledTimes(1);
});

test("a held key, or one pressed over an open dialog, runs nothing", () => {
	press("y", { ctrlKey: true, altKey: true, repeat: true });
	dialogOpen = true;
	press("y", { ctrlKey: true, altKey: true });
	expect(run).not.toHaveBeenCalled();
});

test("a saved key people type is ignored, so it can still be typed", () => {
	setBindingOverrides({ "external-a/go": ["e", "mod+alt+u"] });
	expect(press("e", {}).preventDefault).not.toHaveBeenCalled();
	press("u", { ctrlKey: true, altKey: true });
	expect(run).toHaveBeenCalledTimes(1);
});

test("a removed extension's shortcut is gone", () => {
	handle?.dispose();
	press("y", { ctrlKey: true, altKey: true });
	expect(run).not.toHaveBeenCalled();
	expect(extensionCommands()).toEqual([]);
});
