/** Keyboard shortcuts of extension commands: the keys in effect, and the one window listener that runs them. */
import { DESKTOP_KEYBINDINGS, isCommandShortcut, type KeybindingId } from "../../shared/keybindings.ts";
import { bindingLabel, keyLabel, keyOverride, matches, matchesCombo } from "../keys.ts";
import { readCommandContext } from "./command-context.ts";
import type { CommandRegistration } from "./registry.ts";
import { desktopExtensions } from "./runtime.ts";

const BUILT_IN = Object.keys(DESKTOP_KEYBINDINGS) as KeybindingId[];

/** The user's keys for an extension command, else the ones it asked for. */
export const commandKeys = (entry: CommandRegistration): readonly string[] =>
	// Saved keys are a file people can edit.
	keyOverride(entry.id)?.filter(isCommandShortcut) ?? entry.contribution.defaultKeys ?? [];

/** Live extension commands, which Settings › Keyboard shortcuts lists after the built-in shortcuts. */
export const extensionCommands = (): CommandRegistration[] =>
	desktopExtensions
		.getSnapshot()
		.filter(
			(entry): entry is CommandRegistration =>
				entry.kind === "command" && entry.revision !== undefined && !entry.contribution.binding,
		);

/** A shortcut as people read it, of an app binding or an extension command; empty when it has none. */
export function shortcutLabel(id: string): string {
	if (Object.hasOwn(DESKTOP_KEYBINDINGS, id)) return bindingLabel(id as KeybindingId);
	const entry = extensionCommands().find((command) => command.id === id);
	const keys = entry && commandKeys(entry)[0];
	return keys ? keyLabel(keys) : "";
}

/** Run the extension command whose keys were pressed. Keys a built-in shortcut has never reach an extension. */
export function startCommandShortcuts(signal: AbortSignal): void {
	window.addEventListener(
		"keydown",
		(event) => {
			if (event.defaultPrevented || event.repeat) return;
			const pressed = extensionCommands().filter((entry) =>
				commandKeys(entry).some((keys) => matchesCombo(event, keys)),
			);
			if (!pressed.length || BUILT_IN.some((id) => matches(event, id))) return;
			// A command must not act behind a dialog or an open panel.
			if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
			const context = readCommandContext();
			const available = desktopExtensions.commands(context);
			const entry = pressed.find((command) => available.includes(command));
			if (!entry) return;
			event.preventDefault();
			desktopExtensions.runCommand(entry, context);
		},
		{ signal },
	);
}
