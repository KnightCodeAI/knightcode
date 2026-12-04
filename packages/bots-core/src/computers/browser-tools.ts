// Browser and desktop tools for bots (spec section 7): a page snapshot with element references, acting on a reference,
// navigation, and desktop screenshots and input as the fallback. Logins are filled from the vault on the server: the
// model names a vault item, never sees its value, and the filled fields are masked in screenshots and snapshots.
// Identical consecutive screenshots are not sent again. browser_page (loaded through tool_search) holds the rest of
// the browser: tabs, waiting for a page, reading more of one, a page or element screenshot, JavaScript in the page,
// file uploads and the downloads folder.
import { defineTool } from "@knightcode/durable";
import { arr, lit, num, obj, opt, str, union } from "@knightcode/schema";
import { siteOf } from "../memory/notes.ts";
import { AUTHENTICATOR_FIELD } from "../vault/authenticator.ts";

/** What the bridge's /browser endpoint takes (computer/bridge/page.ts implements it). */
export type BrowserRequest =
	/** `offset`: the page text from that character on; `selector`: only that part of the page (a CSS selector). */
	| { action: "snapshot"; offset?: number; selector?: string }
	/** `newTab`: in a new tab, leaving the current one open. */
	| { action: "navigate"; url: string; newTab?: boolean }
	/** `to`: where a drag ends (a ref). */
	| { action: "act"; ref: string; do: ActKind; text?: string; to?: string }
	/** Types a secret into `ref` and masks the field; the secret never comes back. */
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" }
	/** Answers the dialog the page shows: accept (OK, `text` for a prompt) or dismiss (Cancel). */
	| { action: "dialog"; accept: boolean; text?: string }
	/** The bot's open tabs. */
	| { action: "tabs" }
	/** Makes tab `id` the one the bot works in, or closes it. */
	| { action: "tab"; id: string; close?: boolean }
	/** Waits up to `ms` for `text` on the page, or an address containing `url`, or else the page's load. */
	| { action: "wait"; text?: string; url?: string; ms?: number }
	/** Runs a JavaScript expression in the page and returns its value as JSON. */
	| { action: "evaluate"; script: string }
	/** The visible page as a picture, or only the element `ref`. */
	| { action: "screenshot"; ref?: string }
	/** Puts files on the computer (absolute paths) into the file field `ref`. */
	| { action: "upload"; ref: string; paths: string[] }
	/** The files in the bot's downloads folder, newest first. */
	| { action: "downloads" }
	/** Starts a video of the bot's tab; `stop` ends it (or takes one that ended by itself) and gives its file. */
	| { action: "record"; stop?: boolean }
	/** The element on the bot's page at a spot the owner pointed at on its screen (`x`, `y` from 0 to 1 across it). */
	| { action: "point"; x: number; y: number };

/** An element on the bot's page the owner pointed at: its ref (for browser_act), role, name, a CSS selector and words. */
export type PointedElement = { ref: string; role: string; name: string; selector?: string; text?: string };

/** The most one tab video runs before it stops by itself. */
export const RECORDING_MAX_SECONDS = 5 * 60;

/** A tab video: running since `startedAt`, or finished, saved at `path` on the computer. */
export type TabRecording = {
	active: boolean;
	startedAt?: number;
	path?: string;
	seconds?: number;
	bytes?: number;
	/** Why it ended by itself (the time limit, the tab closed), or why none was started. */
	note?: string;
	/** The finished video itself (base64), when it is small enough to share; never shown to the bot. */
	data?: string;
};

/** What browser_act can do to a ref. */
export const ACT_KINDS = [
	"click",
	"double_click",
	"right_click",
	"type",
	"select",
	"press",
	"hover",
	"scroll",
	"check",
	"uncheck",
	"drag",
] as const;
export type ActKind = (typeof ACT_KINDS)[number];

/** One of the bot's tabs: `id` names it for the tab action. */
export type BrowserTab = { id: string; url: string; title: string; active: boolean };

/** `pointer`: where a click or hover landed on the screen (1280x800 pixels), for the app's drawing of the bot's pointer. */
export type BrowserResult = {
	url?: string;
	title?: string;
	snapshot?: string;
	error?: string;
	pointer?: { x: number; y: number };
	/** A JavaScript dialog that blocks the page until it is answered; its words are the page's (outside text). */
	dialog?: { type: string; message: string };
	/** The bot's tabs (the tabs action), or after a step that opened or closed one. */
	tabs?: BrowserTab[];
	/** What the bot is told about a tab change the page made (a popup it followed). */
	tabNote?: string;
	/** A picture of the page or an element. */
	image?: { data: string; mimeType: string };
	/** An evaluated expression's value, as JSON. */
	value?: string;
	/** Page text left after this view, in characters: read it with a snapshot from offset `more`. */
	more?: number;
	/** Files that finished downloading during the step, or the downloads folder (newest first). */
	downloads?: string[];
	/** A security check the page shows (a CAPTCHA or a "checking your browser" page): only the owner can pass it. */
	challenge?: string;
	/** The page asks to sign in: it shows a password box, or a box for a one-time code. */
	signIn?: "password" | "code";
	/** Set by the server from the vault when the page asks to sign in: the login to fill, or to hand the owner the screen. */
	signInNote?: string;
	/** The step failed partway: it may have happened, so the page must be checked before it is tried again. */
	uncertain?: boolean;
	/** The tab video (the record action). */
	recording?: TabRecording;
	/** Set by the computer once a finished video is in the chat: its file's name there. */
	posted?: string;
	/** The element the owner pointed at (the point action). */
	element?: PointedElement;
};

/** A video's length as the owner reads it: 0:42, 3:05. */
export const clockOf = (seconds: number) =>
	`${Math.floor(seconds / 60)}:${String(Math.round(seconds) % 60).padStart(2, "0")}`;

/** What the bot is told about its tab video. */
function recordingText(recording: TabRecording, posted?: string): string {
	if (recording.active)
		return `Recording this tab${recording.note ? ` (${recording.note})` : ""}: everything on it from now is in the video, until you stop it with browser_page stop_recording (at most ${RECORDING_MAX_SECONDS / 60} minutes; it also stops when your task ends).`;
	if (!recording.path) return recording.note ?? "Not recording.";
	const length = recording.seconds !== undefined ? ` (${clockOf(recording.seconds)})` : "";
	return posted
		? `The recording${length} is in the chat as ${posted}${recording.note ? `; ${recording.note}` : ""}.`
		: `The recording${length} is saved at ${recording.path}${recording.note ? `; ${recording.note}` : ""}. Share it with share_file.`;
}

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

/** A browser tool's result: its text, and a picture when it has one. */
export type BrowserOutput = {
	output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	isError?: boolean;
};

/** The text part of a browser tool's result. */
export const outputText = (result: BrowserOutput) =>
	result.output.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/** The bot's tabs as lines: "[t2] Title — address (current)". */
export const tabLines = (tabs: readonly BrowserTab[]) =>
	tabs
		.map((tab) => `[${tab.id}] ${tab.title || "(no title)"} — ${tab.url}${tab.active ? " (current)" : ""}`)
		.join("\n");

/**
 * An error that comes with a snapshot (a stale ref) shows the page as it is now, so the next call can use it. A page
 * that came back with a picture sends it beside its text.
 */
export const browserOutput = (result: BrowserResult): BrowserOutput => {
	const page = [
		result.tabNote,
		result.url && `URL: ${result.url}`,
		result.title && `Title: ${result.title}`,
		result.challenge &&
			`Security check: ${result.challenge} Only the owner can pass it: ask them with request_takeover, and do not try to solve it yourself.`,
		result.signInNote,
		result.snapshot,
		result.more
			? `…${result.more} more characters of page text: read them with browser_page read, offset ${result.more}.`
			: undefined,
		result.value !== undefined ? `Value: ${result.value}` : undefined,
		result.tabs?.length ? `Tabs:\n${tabLines(result.tabs)}` : undefined,
		result.downloads?.length ? `Downloads (share one with share_file):\n${result.downloads.join("\n")}` : undefined,
		result.recording ? recordingText(result.recording, result.posted) : undefined,
	]
		.filter(Boolean)
		.join("\n");
	if (!result.error) {
		const shown = text(page || "Done.");
		return result.image
			? {
					output: [
						...shown.output,
						{ type: "image" as const, data: result.image.data, mimeType: result.image.mimeType },
					],
				}
			: shown;
	}
	const said = result.uncertain
		? `${result.error} The step may have happened: look at the page before doing it again.`
		: result.error;
	return text(page ? `${said}\n\n${page}` : said, true);
};

const desktopOutput = (result: DesktopResult) => {
	if (result.error) return text(result.error, true);
	if (result.unchanged) return text("The screen has not changed since the last screenshot.");
	if (!result.image) return text("Done.");
	return { output: [{ type: "image" as const, data: result.image.data, mimeType: result.image.mimeType }] };
};

/**
 * One browser_act call's fields, which each browser_steps step takes too. `do` is a plain string its description
 * lists, which costs the always-sent tools less than an enum of its values; an unknown one is refused with the list.
 */
const STEP_FIELDS = {
	ref: str(),
	do: str({
		description:
			"click, double_click, right_click, type, select, press, hover, scroll, check, uncheck, drag (to: end ref), accept, dismiss",
	}),
	text: opt(str()),
	to: opt(str()),
	vaultItem: opt(str({ description: "A login's vault item id (list_secrets shows them)" })),
	field: opt(str({ description: "The login's field to fill: username, password, or another it has" })),
};

/** One browser_act call, or one step of browser_steps. */
export type BrowserStep = {
	ref: string;
	do: string;
	text?: string | undefined;
	to?: string | undefined;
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
	const kind = ACT_KINDS.find((known) => known === step.do);
	if (!kind) return { error: `Unknown do "${step.do}": use one of ${[...ACT_KINDS, "accept", "dismiss"].join(", ")}.` };
	if (kind === "drag" && !step.to) return { error: "Say where the drag ends with to (a ref)." };
	return computer.browser({
		action: "act",
		ref,
		do: kind,
		...(step.text === undefined ? {} : { text: step.text }),
		...(step.to === undefined ? {} : { to: refOf(step.to) }),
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
	return text(`Did all ${steps.length} steps.\n\n${outputText(browserOutput(page))}`);
}

/**
 * Adds the bot's notes about the site a page landed on, the first time it lands there (and again after a while), so
 * what it learned about a site comes back when it opens it.
 */
function siteNoteTeller(computer: ComputerAccess) {
	const told = new Map<string, number>();
	return async (result: BrowserOutput, url: string | undefined): Promise<BrowserOutput> => {
		const site = url && siteOf(url);
		if (!site || !computer.siteNotes || result.isError) return result;
		const last = told.get(site);
		if (last !== undefined && Date.now() - last < SITE_NOTES_AGAIN_MS) return result;
		const lines = await computer.siteNotes(url).catch(() => []);
		told.set(site, Date.now());
		if (lines.length === 0) return result;
		const said = `Your notes about ${site} (site_note corrects them):\n${lines.map((line) => `- ${line}`).join("\n")}`;
		const [first, ...rest] = result.output;
		return first?.type === "text"
			? { ...result, output: [{ type: "text" as const, text: `${said}\n\n${first.text}` }, ...rest] }
			: { ...result, output: [{ type: "text" as const, text: said }, ...result.output] };
	};
}

const BROWSER_PAGE_DESCRIPTION =
	"More of your browser. tabs lists your tabs; switch {tab} works in another; close {tab}; new_tab {url} opens one. wait {text|url, ms} waits for text or an address (or the page load). read {offset?, selector?} shows more of a long page or one part of it. screenshot {ref?} shows the page, or one element, as a picture. evaluate {script} runs a JavaScript expression in the page for what its text misses. upload {ref, paths} puts files from your computer into a file field. downloads lists your downloaded files (share one with share_file). record starts a video of this tab (to show the owner how something is done, or what happened); stop_recording ends it and posts it in the chat.";

/** browser_page's arguments, before checking. */
type PageArgs = {
	action: string;
	tab?: string | undefined;
	url?: string | undefined;
	text?: string | undefined;
	ms?: number | undefined;
	offset?: number | undefined;
	selector?: string | undefined;
	ref?: string | undefined;
	script?: string | undefined;
	paths?: string[] | undefined;
};

/** The longest browser_page wait. */
export const WAIT_MAX_MS = 30_000;

/** One browser_page call as a browser request, or why it cannot be one. */
async function browserPage(computer: ComputerAccess, args: PageArgs): Promise<BrowserResult> {
	const need = (value: unknown, what: string) =>
		value === undefined || value === "" ? { error: `${args.action} needs ${what}.` } : undefined;
	switch (args.action) {
		case "tabs":
			return computer.browser({ action: "tabs" });
		case "switch":
		case "close":
			return (
				need(args.tab, "tab (an id from tabs)") ??
				computer.browser({ action: "tab", id: args.tab!, close: args.action === "close" })
			);
		case "new_tab": {
			const missing = need(args.url, "url");
			if (missing) return missing;
			const refused = await computer.checkSite?.(args.url!);
			return refused ? { error: refused } : computer.browser({ action: "navigate", url: args.url!, newTab: true });
		}
		case "wait":
			return computer.browser({
				action: "wait",
				...(args.text ? { text: args.text } : {}),
				...(args.url ? { url: args.url } : {}),
				ms: Math.min(Math.max(args.ms ?? 10_000, 0), WAIT_MAX_MS),
			});
		case "read":
			return computer.browser({
				action: "snapshot",
				...(args.offset ? { offset: Math.max(0, Math.floor(args.offset)) } : {}),
				...(args.selector ? { selector: args.selector } : {}),
			});
		case "screenshot":
			return computer.browser({ action: "screenshot", ...(args.ref ? { ref: refOf(args.ref) } : {}) });
		case "evaluate":
			return need(args.script, "script") ?? computer.browser({ action: "evaluate", script: args.script! });
		case "upload":
			return (
				need(args.ref, "ref (the file field)") ??
				(args.paths?.length ? undefined : { error: "upload needs paths (files on your computer)." }) ??
				computer.browser({ action: "upload", ref: refOf(args.ref!), paths: args.paths! })
			);
		case "downloads":
			return computer.browser({ action: "downloads" });
		case "record":
			return computer.browser({ action: "record" });
		case "stop_recording":
			return computer.browser({ action: "record", stop: true });
		default:
			return {
				error: `Unknown action "${args.action}": use tabs, switch, close, new_tab, wait, read, screenshot, evaluate, upload or downloads.`,
			};
	}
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
				'Act on a ref from your latest view of a page. press: text "Enter"; scroll: ref "page", text "down"/"up"; a dialog: ref "dialog", accept (text answers a prompt) or dismiss. Sign-ins: vaultItem + field fills from the vault, unseen.',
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
				return withSiteNotes(done, /^URL: (\S+)/m.exec(outputText(done))?.[1]);
			},
		}),
		defineTool({
			name: "browser_page",
			description: BROWSER_PAGE_DESCRIPTION,
			// The rest of the browser: loaded through tool_search, which the abilities section names.
			deferred: true,
			parameters: obj({
				action: str({
					description:
						"tabs, switch, close, new_tab, wait, read, screenshot, evaluate, upload, downloads, record or stop_recording",
				}),
				tab: opt(str({ description: "switch/close: a tab id from tabs" })),
				url: opt(str({ description: "new_tab: the address; wait: part of the address to wait for" })),
				text: opt(str({ description: "wait: text to wait for on the page" })),
				ms: opt(num({ description: "wait: how long at most, in milliseconds (default 10000, at most 30000)" })),
				offset: opt(num({ description: "read: the page text from this character on" })),
				selector: opt(str({ description: "read: only this part of the page (a CSS selector)" })),
				ref: opt(str({ description: "screenshot: only this element; upload: the file field" })),
				script: opt(str({ description: "evaluate: one JavaScript expression; its value comes back as JSON" })),
				paths: opt(arr(str(), { description: "upload: absolute paths of files on your computer" })),
			}),
			execute: async (args) => {
				const page = await browserPage(computer, args);
				return withSiteNotes(browserOutput(page), page.url);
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

/** A vault item as the sign-in note needs it: never its value. */
export type SavedLogin = {
	id: string;
	name: string;
	kind: string;
	origin?: string | undefined;
	fields?: readonly string[] | undefined;
};

/**
 * What the bot is told when the page at `pageUrl` asks to sign in (`kind`): the saved login to fill when the vault has
 * one for the site, else to hand the owner the screen, who signs in there themselves. A code box is filled from a
 * login's authenticator field when one is saved, else the owner gives the code.
 */
export function signInNote(kind: "password" | "code", pageUrl: string, items: readonly SavedLogin[]): string {
	let host = "this site";
	try {
		host = new URL(pageUrl).hostname.replace(/^www\./, "");
	} catch {
		// Not an address: say "this site".
	}
	const logins = items.filter((item) => item.kind === "login" && originMatches(pageUrl, item.origin));
	const named = (item: SavedLogin) =>
		`"${item.name}" (vault item ${item.id}${item.fields?.length ? `, fields ${item.fields.join(", ")}` : ""})`;
	if (kind === "code") {
		for (const login of logins) {
			const field = login.fields?.find((name) => AUTHENTICATOR_FIELD.test(name));
			if (field)
				return `This page asks for a one-time code. The vault login ${named(login)} holds the site's authenticator: fill its ${field} field with browser_act (vaultItem and field), which puts in the code it gives now.`;
		}
		return `This page asks for a one-time code, and the vault has no authenticator for ${host}. Ask the owner: request_secret with kind "code" (the code goes straight into the page), or request_takeover with the reason "Enter the code for ${host}" so they type it on your screen. Never ask for a code in chat.`;
	}
	if (logins.length > 0)
		return `This page asks to sign in. The vault has ${logins.length === 1 ? "a login" : "logins"} for ${host}: ${logins.map(named).join("; ")}. Fill the fields with browser_act (vaultItem and field); you never see the values.`;
	return `This page asks to sign in, and the vault has no login for ${host}. If you must be signed in to go on, hand the owner the screen now: request_takeover with the reason "Sign in to ${host}". They sign in on your screen and hand it back, and your browser keeps the sign-in. Never ask for a password in chat.`;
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
