// Browser and desktop tools for bots (spec section 7): a page snapshot with element references, acting on a reference,
// navigation, and desktop screenshots and input as the fallback. Logins are filled from the vault on the server: the
// model names a vault item, never sees its value, and the filled fields are masked in screenshots and snapshots.
// Identical consecutive screenshots are not sent again.
// Copied from the Worker's computer/browser-tools.ts unchanged.
import { defineTool } from "@knightcode/durable";
import { arr, lit, num, obj, opt, str, union } from "@knightcode/schema";
import { siteOf } from "../memory/notes.ts";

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
	/** The bot's notes about the site at `url` (site_note), as lines to read; empty when it has none. */
	siteNotes?(url: string): Promise<string[]>;
}

/** How long a site's notes stay said: opening the site again after this says them again. */
export const SITE_NOTES_AGAIN_MS = 30 * 60_000;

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

/** One browser_act call's fields, which each browser_steps step takes too. */
const STEP_FIELDS = {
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
};

/** One browser_act call, or one step of browser_steps. */
export type BrowserStep = {
	ref: string;
	do: "click" | "type" | "select" | "press" | "hover" | "scroll" | "accept" | "dismiss";
	text?: string | undefined;
	vaultItem?: string | undefined;
	field?: string | undefined;
};

/** Steps one browser_steps call may run. */
export const BROWSER_STEPS_MAX = 20;

/**
 * The ref as the bridge takes it. Models also send a whole snapshot line (`[12] button "Send"`) or the brackets
 * (`[12]`); each is the element numbered 12. Other words ("page", "dialog") go through as they are.
 */
export function refOf(ref: string): string {
	const trimmed = ref.trim();
	return /^\[?(\d+)\]?(?:\s|$)/.exec(trimmed)?.[1] ?? trimmed;
}

/** Does one step: a vault fill, an answer to a page dialog, or an action on a ref. */
async function actOnce(computer: ComputerAccess, step: BrowserStep): Promise<BrowserResult> {
	const ref = refOf(step.ref);
	if (step.vaultItem) {
		if (!step.field)
			return { error: "Say which field (username, password, or another the login has) to fill from the vault." };
		return computer.fillLogin(ref, step.vaultItem, step.field);
	}
	if (step.do === "accept" || step.do === "dismiss")
		return computer.browser({
			action: "dialog",
			accept: step.do === "accept",
			...(step.text === undefined ? {} : { text: step.text }),
		});
	return computer.browser({
		action: "act",
		ref,
		do: step.do,
		...(step.text === undefined ? {} : { text: step.text }),
	});
}

/** A step as the bot is told about it: "2 (type into 14)". */
const stepName = (index: number, step: BrowserStep) =>
	`${index + 1} (${step.do}${step.ref === "page" || step.ref === "dialog" ? ` the ${step.ref}` : ` ${refOf(step.ref)}`})`;

/**
 * Runs steps in order on the page the bot last saw and ends with a snapshot of the page, so a form takes one call, not
 * one per field plus a look. It stops at the first step that fails (the steps before it stay done) and once the page's
 * address changes: the old page's refs mean nothing on the new one, and typing on a page the bot has not seen would
 * skip the check of what it types where.
 */
export async function browserSteps(computer: ComputerAccess, steps: readonly BrowserStep[]) {
	if (steps.length === 0) return text("Give at least one step.", true);
	if (steps.length > BROWSER_STEPS_MAX)
		return text(`At most ${BROWSER_STEPS_MAX} steps in one call; split them.`, true);
	let address = (await computer.browser({ action: "location" })).url;
	for (const [index, step] of steps.entries()) {
		const result = await actOnce(computer, step);
		if (result.error) {
			const done = index === 0 ? "No step was done." : `Steps 1 to ${index} were done.`;
			const rest = index + 1 < steps.length ? " The steps after it were not run." : "";
			const page = result.snapshot ? result : await computer.browser({ action: "snapshot" });
			return browserOutput({ ...page, error: `Step ${stepName(index, step)} failed: ${result.error} ${done}${rest}` });
		}
		const moved = address !== undefined && result.url !== undefined && result.url !== address;
		address = result.url ?? address;
		if (moved && index + 1 < steps.length) {
			const page = await computer.browser({ action: "snapshot" });
			return browserOutput({
				...page,
				error: `The page changed to ${result.url} after step ${stepName(index, step)}, so steps ${index + 2} to ${steps.length} were not run: take them from the page below.`,
			});
		}
	}
	const page = await computer.browser({ action: "snapshot" });
	if (page.error) return browserOutput(page);
	const shown = browserOutput(page).output[0]!.text;
	return text(`Did all ${steps.length} steps.\n\n${shown}`);
}

/**
 * Adds the bot's notes about the site a page landed on, the first time it lands there (and again after a while), so
 * what it learned about a site comes back when it opens it.
 */
function siteNoteTeller(computer: ComputerAccess) {
	const told = new Map<string, number>();
	return async <T extends { output: { type: "text"; text: string }[]; isError?: boolean }>(
		result: T,
		url: string | undefined,
	): Promise<T> => {
		const site = url && siteOf(url);
		if (!site || !computer.siteNotes || result.isError) return result;
		const last = told.get(site);
		if (last !== undefined && Date.now() - last < SITE_NOTES_AGAIN_MS) return result;
		const lines = await computer.siteNotes(url).catch(() => []);
		told.set(site, Date.now());
		if (lines.length === 0) return result;
		const said = `Your notes about ${site} (site_note corrects them):\n${lines.map((line) => `- ${line}`).join("\n")}`;
		const [first, ...rest] = result.output;
		return { ...result, output: [{ type: "text" as const, text: `${said}\n\n${first?.text ?? ""}` }, ...rest] };
	};
}

export function computerTools(computer: ComputerAccess) {
	const withSiteNotes = siteNoteTeller(computer);
	return [
		defineTool({
			name: "browser_snapshot",
			description: "See your browser's current page as text, with a ref for each element to act on.",
			parameters: obj({}),
			execute: async () => browserOutput(await computer.browser({ action: "snapshot" })),
		}),
		defineTool({
			name: "browser_navigate",
			description: 'Open a URL in your browser ("back" goes back); returns its text and refs.',
			parameters: obj({ url: str() }),
			execute: async ({ url }) => {
				const refused = url === "back" ? undefined : await computer.checkSite?.(url);
				if (refused) return text(refused, true);
				const opened = await computer.browser({ action: "navigate", url });
				// The page comes with it, so reading a page is one call, as a quick fetch is.
				const page = opened.error || opened.dialog ? opened : await computer.browser({ action: "snapshot" });
				return withSiteNotes(browserOutput(page), page.url ?? opened.url);
			},
		}),
		defineTool({
			name: "browser_act",
			description:
				'Act on a browser_snapshot ref: click, type, select, press (text "Enter"), hover, or scroll (ref "page", text "down"/"up"). A page dialog (ref "dialog"): accept (text answers a prompt) or dismiss. Sign-ins: vaultItem + field fills from the vault, unseen.',
			parameters: obj(STEP_FIELDS),
			execute: async (args) => {
				const page = await actOnce(computer, args);
				return withSiteNotes(browserOutput(page), page.url);
			},
		}),
		defineTool({
			name: "browser_steps",
			description: `Several browser_act steps in one call, in order, on the page you last saw (fill a form's fields, then submit): each step takes browser_act's fields. Up to ${BROWSER_STEPS_MAX}. Stops at the first step that fails or once the page's address changes, then shows the page as browser_snapshot does.`,
			// Loaded through tool_search: the always-sent tools have no room, and the system prompt names it.
			deferred: true,
			parameters: obj({ steps: arr(obj(STEP_FIELDS)) }),
			execute: async ({ steps }) => {
				const done = await browserSteps(computer, steps);
				return withSiteNotes(done, /^URL: (\S+)/m.exec(done.output[0]?.text ?? "")?.[1]);
			},
		}),
		defineTool({
			name: "computer_screenshot",
			description: "See your whole desktop (1280x800): other apps, or what browser_snapshot misses.",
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
