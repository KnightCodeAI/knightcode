// What a bot is doing on its computer, in a few words the owner reads by its pointer while it works ("Opening
// github.com", "Clicking", "Typing"). Only the kind of step and a page's site are said: never what was typed, which can
// be private, nor a script it ran.
import type { BrowserRequest, DesktopRequest } from "./browser-tools.ts";

const MAX = 60;

/** A page's site as people say it: its host without "www.", or undefined when the address has none. */
function site(url: string): string | undefined {
	try {
		const host = new URL(url).hostname.replace(/^www\./, "");
		return host || undefined;
	} catch {
		return undefined;
	}
}

/** A key or chord as it reads on a keyboard: "Enter", "Ctrl+L". */
function keys(names: string[]): string {
	return names
		.map((name) => (name.length === 1 ? name.toUpperCase() : name.charAt(0).toUpperCase() + name.slice(1)))
		.join("+");
}

const clip = (label: string) => (label.length > MAX ? `${label.slice(0, MAX - 1)}…` : label);

/** The words for one browser step, or undefined for one the owner has nothing to see in (its downloads, a recording). */
export function browserStepLabel(request: BrowserRequest): string | undefined {
	switch (request.action) {
		case "navigate": {
			const name = site(request.url);
			return clip(name ? `Opening ${name}` : "Opening a page");
		}
		case "act":
			switch (request.do) {
				case "click":
				case "double_click":
				case "right_click":
					return "Clicking";
				case "type":
					return "Typing";
				case "select":
					return "Choosing an option";
				case "press":
					return clip(request.text ? `Pressing ${keys(request.text.split("+"))}` : "Pressing a key");
				case "hover":
					return "Pointing";
				case "scroll":
					return "Scrolling";
				case "check":
					return "Ticking a box";
				case "uncheck":
					return "Clearing a box";
				case "drag":
					return "Dragging";
			}
			return undefined;
		case "fill":
			return "Filling in a sign-in";
		case "snapshot":
			return "Reading the page";
		case "screenshot":
			return "Looking at the page";
		case "dialog":
			return "Answering the page";
		case "tab":
			return request.close ? "Closing a tab" : "Switching tabs";
		case "wait":
			return "Waiting for the page";
		case "upload":
			return "Uploading a file";
		default:
			return undefined;
	}
}

/** The words for one desktop step. */
export function desktopStepLabel(request: DesktopRequest): string {
	switch (request.action) {
		case "screenshot":
			return "Looking at the screen";
		case "click":
		case "double_click":
			return "Clicking";
		case "move":
			return "Moving the pointer";
		case "type":
			return "Typing";
		case "key":
			return clip(`Pressing ${keys(request.keys)}`);
		case "scroll":
			return "Scrolling";
	}
}
