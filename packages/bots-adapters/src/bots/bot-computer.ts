// A bot's use of its computer on Node, in the process holding the bot: the hold it keeps for its run (renewed on every
// use, released when its work ends), the shell and file tools running on the computer as the bot's own OS user, its
// browser and desktop tools, and the guard that, once outside text is in the run, keeps the computer for the run's
// grant or the owner's yes (one `computer.use` card, however many calls ask at once). Copied from the Worker's
// BotObject (#holdComputer, #releaseComputer, #computerEnvFor, #computerAccess, #computerAllowed, #askForComputer, the
// computer.use adapter) and tools/catalog.ts (the computer's tools and guardComputerTool).
import {
	APPROVAL_TTL_MS,
	botApprovals,
	computerChecker,
	gate,
	isOutside,
	markOutside,
	siteChecker,
} from "@knightcode/bots-core/approvals";
import { END_TURN, type WriteAdapter } from "@knightcode/bots-core/actions";
import { botEntity, meta, SettingsStore, setMeta, TAB_RECORDING_KEY } from "@knightcode/bots-core/bots";
import { NotesStore } from "@knightcode/bots-core/memory";
import {
	botUserFor,
	type BrowserResult,
	type ComputerAccess,
	computerName,
	type ComputerRefusal,
	computerTools,
	browserRunTool,
	clockOf,
	metaSavedSteps,
	savedStepsTool,
	StepRecorder,
} from "@knightcode/bots-core/computers";
import { botOutput, SHARE_FILE_MAX, shareFileTool } from "@knightcode/bots-core/files";
import { loadQuickJSWasm } from "@knightcode/codemode";
import { InlineCodemodeSandbox } from "@knightcode/codemode/portable";
import { addHostEntry, ASKED_OWNER, COMPUTER_ALLOWED_NOTE } from "@knightcode/bots-core/threads";
import { vaultEnvironment } from "@knightcode/bots-core/vault";
import { appendAccountEvent } from "@knightcode/bots-db";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { ToolRegistration } from "@knightcode/durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@knightcode/durable/tools";
import { Connection, RemoteExecutionEnv } from "@knightcode/env";
import type { Database, ObjectStorage } from "@knightcode/bots-ports";
import { type BotActionsConfig, cardsChanged, gateContext, OTHERS_KEY, postFiles, RUN_KEY } from "./actions.ts";
import {
	acquireComputer,
	type BotComputersConfig,
	computerBrowser,
	computerDesktop,
	computerFillCard,
	computerFillLogin,
	heartbeatHold,
	openComputerTransport,
	releaseHold,
} from "./computers.ts";
import { resolveInboxItem } from "./inbox.ts";

/** The provenance key that says the owner allowed the computer for the rest of this work (cleared with the outside mark). */
export const COMPUTER_ALLOWED_KEY = "current-run:computer";
/** How often an open command channel renews the bot's hold (well inside the hold's 15 minutes). */
const RENEW_WHILE_OPEN_MS = 5 * 60_000;
/** A `computer.use` card younger than this is this work's: it stays the one to answer. */
const COMPUTER_REASK_MS = 10 * 60_000;

/** One bot's computer in the holding process. */
export interface BotComputer {
	/** The computer's name: the account's shared one, or the bot's own. */
	name(): Promise<string>;
	/** Holds the computer for this bot, starting it if it sleeps; renewed on every use. */
	hold(): Promise<string>;
	/** Lets go of it (the bot's work ended); it sleeps once nothing else holds it. */
	release(): Promise<void>;
	/** The env the shell and file tools run in, as the bot's own OS user. */
	env: RemoteExecutionEnv;
	/** The computer's tools, guarded by `allowed`. */
	tools(): ToolRegistration[];
	/** A new run starts: the browser steps kept for saving start again. */
	newRun(): void;
	/** Ends the bot's tab video, if one runs or ended by itself, and posts it in the chat. */
	finishRecording(): Promise<void>;
	/** The element on the bot's page at a spot the owner pointed at on its screen (0 to 1 across and down). */
	pointAt(x: number, y: number): Promise<BrowserResult>;
	/** Types an approved purchase's card field into the bot's page, masked (fill_card). */
	fillCard(ref: string, value: string, label: string): Promise<BrowserResult>;
	/** A file on the computer (`~/` is the bot's home), up to 25 MB; why not when it cannot be read. */
	readFile(path: string): Promise<{ name: string; bytes: Uint8Array } | { error: string }>;
}

/** The name of the computer `botId` uses: its own, or the account's shared one. */
export async function botComputerName(database: Database, accountId: string, botId: string): Promise<string> {
	const settings = await database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read());
	return computerName(accountId, settings.privateComputer ? botId : undefined);
}

/** The computer of `botId`, for the process holding the bot. */
export async function botComputer(
	computers: BotComputersConfig,
	actions: BotActionsConfig,
	files: { storage: ObjectStorage },
	accountId: string,
	botId: string,
): Promise<BotComputer> {
	const { database } = actions;
	const name = () => botComputerName(database, accountId, botId);
	let held: { computer: string; hold: Promise<string> } | undefined;
	const hold = async (): Promise<string> => {
		const computer = await name();
		if (held?.computer === computer) {
			const holdId = await held.hold.catch(() => undefined);
			if (holdId && (await heartbeatHold(computers, computer, holdId))) return holdId;
		}
		const taking = acquireComputer(computers, computer, botId, "run").then((result) => {
			if ("holdId" in result) return result.holdId;
			throw new Error(
				result.refused === "spending_limit"
					? "The computer is stopped: the spending limit is reached. Chat still works; the owner can raise the limit in Usage & Billing."
					: "The computer is under maintenance; try again shortly.",
			);
		});
		held = { computer, hold: taking };
		taking.catch(() => {
			if (held?.hold === taking) held = undefined;
		});
		return taking;
	};
	const renewHeld = async () => {
		const current = held;
		const holdId = current && (await current.hold.catch(() => undefined));
		if (current && holdId) await heartbeatHold(computers, current.computer, holdId);
	};
	const release = async () => {
		const current = held;
		held = undefined;
		if (!current) return;
		const holdId = await current.hold.catch(() => undefined);
		if (holdId) await releaseHold(computers, current.computer, holdId).catch(() => undefined);
	};
	const connection = new Connection({
		transport: async () => {
			await hold();
			const transport = await openComputerTransport(computers, await name(), botId);
			// While its command channel is open (a long command, say), the bot's hold does not lapse. Only a hold it still has:
			// once its work ended and it let go, an idle channel must not take the computer again.
			const renew = setInterval(() => void renewHeld().catch(() => undefined), RENEW_WHILE_OPEN_MS);
			transport.onClose(() => clearInterval(renew));
			return transport;
		},
	});
	const env = new RemoteExecutionEnv({
		connection,
		id: `computer:${accountId}:${botId}`,
		cwd: `/home/${await botUserFor(botId)}`,
	});
	const readFile = async (path: string) => {
		const full = path.trim().replace(/^~(?=\/|$)/, env.cwd);
		const read = await env.readBinaryFile(full, BACKGROUND_CONTEXT);
		if (!read.ok) return { error: `${path}: ${read.error.message}` };
		if (read.value.length > SHARE_FILE_MAX) return { error: `${path} is over ${SHARE_FILE_MAX / 1024 / 1024} MB.` };
		return { name: full.split("/").filter(Boolean).pop() ?? "file", bytes: read.value };
	};
	const save = botOutput({ database, storage: files.storage, kek: actions.kek }, accountId, botId);
	const post = postFiles(actions, accountId, botId);
	// The bot's tab video: its start kept on the bot (the owner sees it and can stop it), and a finished one posted in
	// the chat as its own message, as a screenshot is.
	const recordingChanged = async (since: number | undefined) => {
		const bot = await database.account(accountId, async (sql) => {
			if (since === undefined)
				await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, TAB_RECORDING_KEY]);
			else await setMeta(sql, accountId, botId, TAB_RECORDING_KEY, String(since));
			return botEntity(sql, accountId, botId);
		});
		await appendAccountEvent(actions.pool, accountId, { kind: "bot", bot });
	};
	const recorded = async (result: BrowserResult): Promise<BrowserResult> => {
		const recording = result.recording;
		if (!recording) return result;
		if (recording.active) {
			await recordingChanged(recording.startedAt ?? Date.now());
			return result;
		}
		await recordingChanged(undefined);
		const { data, ...told } = recording;
		const shown = { ...result, recording: told };
		if (!recording.path) return shown;
		// The video came back with the answer; one too large for that is read off the computer.
		const read = data ? { bytes: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) } : await readFile(recording.path);
		if ("error" in read)
			return { ...shown, error: `The recording was saved at ${recording.path} but could not be posted: ${read.error}` };
		const length = recording.seconds !== undefined ? ` (${clockOf(recording.seconds)})` : "";
		// Named by its length (the chat dates the message; a clock time here would be the server's, not the owner's).
		const seconds = Math.round(recording.seconds ?? 0);
		const fileName = `Tab recording (${seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`}).mp4`;
		const file = await save({ name: fileName, mime: "video/mp4", bytes: read.bytes });
		await post(`Recording of my browser tab${length}${recording.note ? `: ${recording.note}` : ""}.`, [file]);
		return { ...shown, posted: fileName };
	};
	// The page the browser last showed, for checking what the bot types into it.
	let page: string | undefined;
	const checkComputer = computerChecker(gateContext(actions, accountId, botId));
	const access: ComputerAccess = {
		// After outside text, an address on a site the owner did not name is checked before the browser opens it.
		checkSite: siteChecker(gateContext(actions, accountId, botId)),
		// What the bot noted about a site (site_note) comes back when it opens the site.
		siteNotes: async (url) =>
			(await database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).forSite(url))).map((note) =>
				note.name.startsWith("site-") ? note.body : `${note.description}: ${note.body}`,
			),
		browser: async (request) => {
			await hold();
			// A page the bot reads is outside text: every browser request shows some of one (a step's result shows how the
			// page changed), apart from where the page is and the answer to its dialog.
			if (request.action !== "location" && request.action !== "dialog" && request.action !== "fill")
				await database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web"));
			const result = await computerBrowser(computers, await name(), botId, request);
			if (request.action === "record") return recorded(result);
			// A dialog's words are the page's too.
			if (result.dialog) await database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web"));
			if (result.url) page = result.url;
			return result;
		},
		desktop: async (request) => {
			await hold();
			return computerDesktop(computers, await name(), botId, request);
		},
		fillLogin: async (ref, itemId, field) => {
			await hold();
			return computerFillLogin(computers, await name(), botId, { ref, itemId, field });
		},
		showScreen: async (caption) => {
			await hold();
			const shot = await computerDesktop(computers, await name(), botId, { action: "screenshot", always: true });
			if (!shot.image) throw new Error(shot.error ?? "The screenshot failed.");
			const bytes = Uint8Array.from(atob(shot.image.data), (c) => c.charCodeAt(0));
			// The caption names the file (the Library shows it): only characters a file name cannot hold go.
			const fileName = `${
				caption
					.replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 120) || "Screen"
			}.png`;
			const file = await save({ name: fileName, mime: shot.image.mimeType, bytes });
			// Its own message in the chat, as a person would send a screenshot: the caption with the image.
			await post(caption.slice(0, 500), [file]);
			return fileName;
		},
	};
	const allowed = computerAllowed(actions, accountId, botId);
	// The browser steps of the run under way that worked, for saved_steps.
	const recorder = new StepRecorder();
	const savedSteps = metaSavedSteps((work) => database.account(accountId, work), accountId, botId);
	return {
		newRun: () => recorder.clear(),
		pointAt: async (x, y) => {
			await hold();
			return computerBrowser(computers, await name(), botId, { action: "point", x, y });
		},
		finishRecording: async () => {
			const since = await database.account(accountId, (sql) => meta(sql, botId, TAB_RECORDING_KEY));
			if (!since) return;
			await access.browser({ action: "record", stop: true });
		},
		name,
		hold,
		release,
		env,
		readFile,
		fillCard: async (ref, value, label) => {
			await hold();
			return computerFillCard(computers, await name(), botId, { ref, value, label });
		},
		tools: () => {
			const bash = createBashTool({
				// The owner's command variables (vault), exported into every command the bot runs.
				prepare: async (execution) =>
					void Object.assign(
						execution.env,
						await database.account(accountId, (sql) => vaultEnvironment(sql, actions.kek, accountId)),
					),
			});
			const checked = [
				// Bots reached for this when asked to run something on the owner's own PC, and edited files with sed or
				// echo because edit is deferred and out of sight.
				{
					...bash,
					description: `${bash.description} It runs on your cloud computer; for the owner's own PC use run_on_my_computer. Edit files with edit (via tool_search), not sed.`,
				},
				createReadTool(),
				createWriteTool(),
				// The largest definition; bots that edit code load it through tool_search.
				{ ...createEditTool(), deferred: true as const },
				...computerTools(access),
				shareFileTool({ read: readFile, save, post }),
			]
				// After outside text, a command or typing that could send data off the computer is checked first.
				.map((tool) => checkedComputerTool(tool as ToolRegistration, checkComputer, () => page))
				.map((tool) => guardComputerTool(tool, allowed))
				// Each browser step that worked is kept, so the task can be saved and replayed.
				.map((tool) => (tool.name.startsWith("browser_") ? recordedTool(tool, recorder) : tool));
			// A program's page calls, and a replay's steps, run the tools above, checks and the computer card included.
			const byName = new Map(checked.map((tool) => [tool.name, tool]));
			const run = browserRunTool(
				() => ({
					browser_navigate: byName.get("browser_navigate"),
					browser_snapshot: byName.get("browser_snapshot"),
					browser_act: byName.get("browser_act"),
					browser_page: byName.get("browser_page"),
				}),
				(globals) =>
					new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), globals, memoryLimitBytes: 64 * 1024 * 1024 }),
			);
			const browser = () => ({
				browser_navigate: byName.get("browser_navigate"),
				browser_snapshot: byName.get("browser_snapshot"),
				browser_act: byName.get("browser_act"),
				browser_page: byName.get("browser_page"),
			});
			const saved = savedStepsTool(
				savedSteps,
				() => recorder,
				browser,
				// The chat says so, and where to find them.
				async (steps, replaced) => {
					await database.account(accountId, (sql) =>
						addHostEntry(sql, accountId, botId, {
							kind: "event",
							id: `event-steps-${crypto.randomUUID()}`,
							text: `${replaced ? "Updated" : "Saved"} the steps for “${steps.label}” (${steps.steps.length} ${steps.steps.length === 1 ? "step" : "steps"}): see Computer, Saved steps.`,
							createdAt: Date.now(),
						}),
					);
					await cardsChanged(actions.pool, botId);
				},
			);
			return [...checked, run, saved];
		},
	};
}

/** A browser tool whose calls the recorder sees: each step that worked, and each page view. */
function recordedTool(tool: ToolRegistration, recorder: StepRecorder): ToolRegistration {
	return {
		...tool,
		execute: (async (args: Record<string, unknown>, ...rest: unknown[]) => {
			const result = await (tool.execute as (args: unknown, ...more: unknown[]) => Promise<unknown>)(args, ...rest);
			const shaped = (result ?? {}) as {
				output?: { type: string; text?: string }[];
				isError?: boolean;
				control?: unknown;
			};
			// A step that waits for the owner did not happen.
			if (shaped.control === undefined) recorder.record(tool.name, args ?? {}, shaped);
			return result;
		}) as ToolRegistration["execute"],
	};
}

/**
 * Whether the run may use the computer now: always in a run the owner started; once outside text is in the run, only
 * within the run's grant (computer.use) or once the owner allows it. Undefined when it may; otherwise what the tool
 * answers instead (it asked, or a rule refused). Calls side by side share one ask, so the owner gets one card.
 */
export function computerAllowed(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
): () => Promise<ComputerRefusal | undefined> {
	let asking: Promise<ComputerRefusal | undefined> | undefined;
	return async () => {
		const free = await actions.database.account(
			accountId,
			async (sql) => !(await isOutside(sql, botId, OTHERS_KEY)) || (await isOutside(sql, botId, COMPUTER_ALLOWED_KEY)),
		);
		if (free) return undefined;
		asking ??= askForComputer(actions, accountId, botId).finally(() => {
			asking = undefined;
		});
		return asking;
	};
}

async function askForComputer(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
): Promise<ComputerRefusal | undefined> {
	const waiting = {
		text: `The owner was asked to let you keep using the computer after reading outside text. ${ASKED_OWNER}`,
		asked: true,
	};
	const pending = (await actions.database.account(accountId, (sql) => botApprovals(sql, botId, "pending"))).filter(
		(approval) => approval.action.tool === "computer.use",
	);
	// A recent card is this work's: it stays the one to answer. An older one, from an earlier request far up the chat,
	// is retired so the owner sees a fresh card where the conversation is.
	const askedAt = (approval: { expiresAt: number }) => approval.expiresAt - APPROVAL_TTL_MS;
	if (pending.some((approval) => Date.now() - askedAt(approval) < COMPUTER_REASK_MS)) return waiting;
	for (const stale of pending) {
		await actions.database.account(accountId, (sql) =>
			sql.query("UPDATE approvals SET state = 'expired', expires_at = $1 WHERE id = $2 AND state = 'pending'", [
				Date.now(),
				stale.id,
			]),
		);
		await resolveInboxItem(actions, accountId, { approvalId: stale.id });
	}
	const result = await gate(gateContext(actions, accountId, botId), {
		tool: "computer.use",
		title: "Keep using the computer after reading outside text",
		target: "computer",
		args: {},
	});
	if (result.decision === "run") return undefined;
	return result.decision === "refuse" ? { text: "A block rule stops the computer here.", asked: false } : waiting;
}

/** computer.use, allowed: the computer is the run's for the rest of this work, and the bot is told to go on. */
export function computerUseAdapter(actions: BotActionsConfig, accountId: string, botId: string): WriteAdapter {
	return {
		id: "computer.use",
		kind: "neither",
		send: async (action) => {
			await actions.database.account(accountId, (sql) =>
				markOutside(sql, accountId, botId, COMPUTER_ALLOWED_KEY, "web"),
			);
			// One note per answer: a bot admits a request id once, so a fixed id would wake it only the first time.
			await actions.tellBot?.(accountId, botId, COMPUTER_ALLOWED_NOTE, `computer-allowed:${action.id}`);
			return { ok: true, confirmed: true };
		},
	};
}

/**
 * A computer tool that runs only while `allowed` says so: in a run outside text started or entered, the computer is
 * used within the run's grant (computer.use) or once the owner allows it; otherwise the tool answers with `allowed`'s
 * text, and a card waiting for the owner ends the turn, as every approval card does.
 */
/**
 * A computer tool whose calls that could send something off the computer (a command, typing) are checked first after
 * outside text: a call the check refuses does not run, and the bot is told why.
 */
export function checkedComputerTool(
	tool: ToolRegistration,
	check: (tool: string, args: Record<string, unknown>, page?: string) => Promise<string | undefined>,
	page?: () => string | undefined,
): ToolRegistration {
	const execute = tool.execute as (...args: unknown[]) => unknown;
	return {
		...tool,
		execute: (async (...args: unknown[]) => {
			const refused = await check(tool.name, (args[0] ?? {}) as Record<string, unknown>, page?.());
			if (refused) return { output: [{ type: "text", text: refused }], isError: true };
			return execute(...args);
		}) as ToolRegistration["execute"],
	} as ToolRegistration;
}

export function guardComputerTool(
	tool: ToolRegistration,
	allowed: () => Promise<ComputerRefusal | undefined>,
): ToolRegistration {
	const execute = tool.execute as (...args: unknown[]) => unknown;
	return {
		...tool,
		execute: (async (...args: unknown[]) => {
			const instead = await allowed();
			if (instead === undefined) return execute(...args);
			const output = [{ type: "text", text: instead.text }];
			return instead.asked ? { output, control: END_TURN } : { output, isError: true };
		}) as ToolRegistration["execute"],
	} as ToolRegistration;
}
