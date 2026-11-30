// Browser and desktop tools for bots (spec section 7): a page snapshot with element references, acting on a reference,
// navigation, and desktop screenshots and input as the fallback. Logins are filled from the vault on the server: the
// model names a vault item, never sees its value, and the filled fields are masked in screenshots and snapshots.
// Identical consecutive screenshots are not sent again.
// Copied from the Worker's computer/browser-tools.ts unchanged.
import { defineTool } from "@knightcode/durable";
import { arr, lit, num, obj, opt, str, union } from "@knightcode/schema";

/** What the bridge's /browser endpoint takes (computer/bridge/page.ts implements it). */
export type BrowserRequest =
	| { action: "snapshot" }
	| { action: "navigate"; url: string }
	| { action: "act"; ref: string; do: "click" | "type" | "select" | "press" | "hover" | "scroll"; text?: string }
	/** Types a secret into `ref` and masks the field; the secret never comes back. */
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" }
	/** Answers the dialog the page shows: accept (OK, `text` for a prompt) or dismiss (Cancel). */
	| { action: "dialog"; accept: boolean; text?: string };

/** `pointer`: where a click or hover landed on the screen (1280x800 pixels), for the app's drawing of the bot's pointer. */
export type BrowserResult = {
	url?: string;
	title?: string;
	snapshot?: string;
	error?: string;
	pointer?: { x: number; y: number };
	/** A JavaScript dialog that blocks the page until it is answered; its words are the page's (outside text). */
	dialog?: { type: string; message: string };
};

/** What the bridge's /desktop endpoint takes. */
export type DesktopRequest =
	/** `always`: send the image even when the screen has not changed (to show the owner). */
	| { action: "screenshot"; always?: boolean }
	| { action: "click" | "double_click" | "move"; x: number; y: number }
	| { action: "type"; text: string }
	| { action: "key"; keys: string[] }
	| { action: "scroll"; x: number; y: number; dy: number };

export type DesktopResult = { image?: { data: string; mimeType: string }; unchanged?: boolean; error?: string };

/** Why the computer cannot be used now: `asked` when a card waits for the owner's answer, which ends the turn. */
export type ComputerRefusal = { text: string; asked: boolean };

/** How a bot's tools reach its computer (the bot object, through the computer object). */
export interface ComputerAccess {
	browser(request: BrowserRequest): Promise<BrowserResult>;
	desktop(request: DesktopRequest): Promise<DesktopResult>;
	/** Fills a login field from vault item `item`, checking the page's origin against the item's. */
	fillLogin(ref: string, item: string, field: string): Promise<BrowserResult>;
	/** Posts the screen in the bot's chat with a caption; resolves with the saved file's name. */
	showScreen(caption: string): Promise<string>;
	/** Whether an address may be opened now (the site check after outside text): undefined, or why not. */
	checkSite?(url: string): Promise<string | undefined>;
}

const text = (value: unknown, isError = false) => ({
	output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
	...(isError ? { isError } : {}),
});

/** An error that comes with a snapshot (a stale ref) shows the page as it is now, so the next call can use it. */
export const browserOutput = (result: BrowserResult) => {
	const page = [result.url && `URL: ${result.url}`, result.title && `Title: ${result.title}`, result.snapshot]
		.filter(Boolean)
		.join("\n");
	if (!result.error) return text(page);
	return text(result.snapshot ? `${result.error}\n\n${page}` : result.error, true);
};

const desktopOutput = (result: DesktopResult) => {
	if (result.error) return text(result.error, true);
	if (result.unchanged) return text("The screen has not changed since the last screenshot.");
	if (!result.image) return text("Done.");
	return { output: [{ type: "image" as const, data: result.image.data, mimeType: result.image.mimeType }] };
};

export function computerTools(computer: ComputerAccess) {
	return [
		defineTool({
			name: "browser_snapshot",
			description: "See the current page in your browser as text, with a ref for each element you can act on.",
			parameters: obj({}),
			execute: async () => browserOutput(await computer.browser({ action: "snapshot" })),
		}),
		defineTool({
			name: "browser_navigate",
			description: 'Open a URL in your browser ("back" goes back).',
			parameters: obj({ url: str() }),
			execute: async ({ url }) => {
				const refused = url === "back" ? undefined : await computer.checkSite?.(url);
				if (refused) return text(refused, true);
				return browserOutput(await computer.browser({ action: "navigate", url }));
			},
		}),
		defineTool({
			name: "browser_act",
			description:
				'Act on a browser_snapshot ref: click, type, select, press (text "Enter"), hover, or scroll (ref "page", text "down"/"up"). A dialog the page shows (ref "dialog"): accept (OK, text answers a prompt) or dismiss (Cancel). Sign-ins: vaultItem + field fills from the vault, unseen.',
			parameters: obj({
				ref: str(),
				do: union([
					lit("click"),
					lit("type"),
					lit("select"),
					lit("press"),
					lit("hover"),
					lit("scroll"),
					lit("accept"),
					lit("dismiss"),
				]),
				text: opt(str()),
				vaultItem: opt(str({ description: "A login's vault item id (list_secrets shows them)" })),
				field: opt(str({ description: "The login's field to fill: username, password, or another it has" })),
			}),
			execute: async (args) => {
				if (args.vaultItem) {
					if (!args.field)
						return text("Say which field (username, password, or another the login has) to fill from the vault.", true);
					return browserOutput(await computer.fillLogin(args.ref, args.vaultItem, args.field));
				}
				if (args.do === "accept" || args.do === "dismiss")
					return browserOutput(
						await computer.browser({
							action: "dialog",
							accept: args.do === "accept",
							...(args.text === undefined ? {} : { text: args.text }),
						}),
					);
				return browserOutput(
					await computer.browser({
						action: "act",
						ref: args.ref,
						do: args.do,
						...(args.text === undefined ? {} : { text: args.text }),
					}),
				);
			},
		}),
		defineTool({
			name: "computer_screenshot",
			description:
				"See your whole desktop (1280x800): apps other than the browser, or anything browser_snapshot misses.",
			parameters: obj({}),
			execute: async () => desktopOutput(await computer.desktop({ action: "screenshot" })),
		}),
		defineTool({
			name: "show_screen",
			description: "Post a screenshot of your screen in the chat for the owner, with a one-line caption.",
			parameters: obj({ caption: str() }),
			execute: async ({ caption }) => {
				try {
					return text(`Posted the screen in the chat (${await computer.showScreen(caption)}).`);
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			},
		}),
		defineTool({
			name: "computer_act",
			description:
				'Click, double-click, type, press keys (xdotool names, e.g. ["ctrl+l"]) or scroll on your desktop, at computer_screenshot coordinates.',
			// The desktop fallback; most work is in the browser, so it loads through tool_search.
			deferred: true,
			parameters: obj({
				action: union([lit("click"), lit("double_click"), lit("move"), lit("type"), lit("key"), lit("scroll")]),
				x: opt(num()),
				y: opt(num()),
				text: opt(str()),
				keys: opt(arr(str())),
				dy: opt(num()),
			}),
			execute: async (args) => {
				const { action } = args;
				const request: DesktopRequest | undefined =
					action === "type"
						? args.text === undefined
							? undefined
							: { action, text: args.text }
						: action === "key"
							? args.keys?.length
								? { action, keys: args.keys }
								: undefined
							: args.x === undefined || args.y === undefined
								? undefined
								: action === "scroll"
									? { action, x: args.x, y: args.y, dy: args.dy ?? 3 }
									: { action, x: args.x, y: args.y };
				if (!request) return text("Missing arguments for that action.", true);
				return desktopOutput(await computer.desktop(request));
			},
		}),
	];
}

/** One field of the login a vault item holds: JSON of named fields, the older "user:password" line, or just a password. */
export function loginField(value: string, field: string): string | undefined {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const fields = parsed as Record<string, unknown>;
			// Field names are matched as people write them: "Member ID" and "member id" are the same field.
			const name = Object.keys(fields).find((key) => key.toLowerCase() === field.toLowerCase());
			const found = name === undefined ? undefined : fields[name];
			return typeof found === "string" ? found : undefined;
		}
	} catch {
		// Not JSON: the older single-line form.
	}
	const colon = value.indexOf(":");
	if (field === "password") return colon >= 0 ? value.slice(colon + 1) : value;
	return field === "username" && colon >= 0 ? value.slice(0, colon) : undefined;
}

/** Whether the page at `pageUrl` may receive a login saved for `itemOrigin` (same scheme, host and port). */
export function originMatches(pageUrl: string, itemOrigin: string | undefined): boolean {
	if (!itemOrigin) return false;
	try {
		return new URL(pageUrl).origin === new URL(itemOrigin).origin;
	} catch {
		return false;
	}
}
