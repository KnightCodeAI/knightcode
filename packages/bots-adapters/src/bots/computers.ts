// The computers on Node (spec sections 7 and 16): one per account, shared by its bots, and one per bot the owner gave a
// computer of its own. A computer starts lazily when a bot needs it, holds a hold per bot run, owner control and screen
// in view, and sleeps after ten minutes with none of them; after two hours awake only a bot run or the owner in control
// keeps it up. It reserves computer time in 5-minute blocks; a block it cannot reserve stops it, and chat keeps
// working. Every save goes through the save coordinator, sealed with the account's data key. Copied from the Worker's
// ComputerObject (acquire, heartbeat, release, budgetChanged, #ensureRunning, #start, #sleep, #save, #upload, alarm,
// #keepAlive, openTransport, browser, fillLogin, fillCard, desktop, clientState, setControl); the object's single
// thread became the lease `computer:<name>` (a start, a sleep and the alarm's work, each under it, in any process) and
// its alarm the `computer-alarm` job. Screens, takeover and maintenance arrive with 14c.
import {
	addHold,
	BLOCK_MS,
	botUserFor,
	type BrowserRequest,
	browserStepLabel,
	desktopStepLabel,
	type BrowserResult,
	type ComputerProvider,
	type ComputerState,
	computerMeta,
	computerState,
	type DesktopRequest,
	type DesktopResult,
	dropHold,
	type HoldKind,
	holdsComputer,
	holdsOf,
	IDLE_MS,
	loginField,
	MAX_AWAKE_MS,
	nextDue,
	originMatches,
	parseComputerName,
	renewHold,
	type Lease,
	type MaintenanceKind,
	type RestorePlan,
	runMaintenance,
	SaveCoordinator,
	saveWorkspace,
	setComputerMeta,
	signInNote,
	type SleepReason,
	openWorkspace,
} from "@knightcode/bots-core/computers";
import { billingView, reserveFor, settle } from "@knightcode/bots-core/billing";
import { authenticatorCode, authenticatorKey, vaultList, vaultReveal } from "@knightcode/bots-core/vault";
import type { ComputerState as ClientComputerState } from "@knightcode/bots-protocol";
import { appendAccountEvent, LeaseHeldError, publish, withLease } from "@knightcode/bots-db";
import { type Database, jobKeys, type ObjectStorage, type Sql } from "@knightcode/bots-ports";
import { Connection, RemoteExecutionEnv, type Transport } from "@knightcode/env";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import { homeFetch, type LocalModelsConfig } from "../desktop/local-models.ts";

/** What the computers run on: the database, the jobs, the file store and key (saves), and their provider. */
export interface BotComputersConfig {
	pool: pg.Pool;
	database: Database;
	jobs: Pick<JobAdder, "add" | "remove">;
	storage: ObjectStorage;
	kek: CryptoKey;
	/** The provider of the computer named `computer`, made for one step (it caches what it loads). */
	provider(computer: string): ComputerProvider;
	/** Ten minutes; a development server may shorten it for its browser tests. */
	idleMs?: number;
	/** Tests only: the computers' clock. */
	now?: () => number;
	/** Home routing through the owner's desktop app: a page the bot opens comes over their connection. */
	home?: LocalModelsConfig;
}

/** The computers' clock: the configured one, else the real one. */
export const computerClock = (config: Pick<BotComputersConfig, "now">) => config.now?.() ?? Date.now();
const clock = computerClock;

/**
 * One actor on a screen at a time: while the owner holds a bot's screen, the bot's actions on it are refused (looking is
 * not). An open screen in view checks in for the owner every CONTROL_CHECK_IN_MS; once nobody has for CONTROL_IDLE_MS
 * (the owner closed the tab or looked away), the screen goes back to the bot at its next action, which is refused once
 * so the bot looks at the screen the owner may have changed before acting on it.
 */
export const CONTROL_CHECK_IN_MS = 20_000;
export const CONTROL_IDLE_MS = 60_000;
const controlSeenKey = (botId: string) => `control_seen:${botId}`;
/** Set when the bot tried its screen while the owner held it: handing it back then tells the bot to go on. */
const controlWaitedKey = (botId: string) => `control_waited:${botId}`;
export const OWNER_HAS_CONTROL =
	"The owner has taken control of your screen, so your actions on it wait until they hand it back. Tell them what you need, or work on something else.";
export const CONTROL_RETURNED =
	"The owner left your screen, so it is yours again. Look at it first (browser_snapshot or computer_screenshot): they may have changed it.";

/** The owner is on the bot's screen with control now. */
export async function controlCheckIn(config: BotComputersConfig, computer: string, botId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) =>
		setComputerMeta(sql, accountId, computer, controlSeenKey(botId), String(clock(config))),
	);
}

/**
 * Why the bot may not act on its screen now, or undefined when it may: the owner holds it, or has just left it (the
 * screen is handed back, and this one action is refused so the bot looks first).
 */
export async function screenBusy(
	config: BotComputersConfig,
	computer: string,
	botId: string,
): Promise<string | undefined> {
	const { accountId } = parseComputerName(computer);
	const state = await inAccount(config, accountId, async (sql) => ({
		controllers: JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<string, string>,
		seen: Number((await computerMeta(sql, computer, controlSeenKey(botId))) ?? 0),
	}));
	if (state.controllers[botId] !== "user") return undefined;
	if (clock(config) - state.seen <= CONTROL_IDLE_MS) {
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), "1"),
		);
		return OWNER_HAS_CONTROL;
	}
	await handBackControl(config, computer, botId);
	return CONTROL_RETURNED;
}

/** Why a hold was refused. */
export type HoldRefused = { refused: "spending_limit" | "maintenance" };

/** How long one computer's start, sleep or alarm may take before its lease lapses. */
const COMPUTER_LEASE_MS = 3 * 60_000;
/** How long a step waits for another process's step on the same computer. */
const LOCK_WAIT_MS = 2 * 60_000;

/**
 * Holds the computer for a bot run, the owner's control or an open viewer, starting it first when it sleeps. Refused
 * while maintenance runs, or when the next block of computer time cannot be reserved (the spending limit). `ttlMs`:
 * how long the hold lasts without a heartbeat (a takeover request's lasts until the owner can come to it).
 */
export async function acquireComputer(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	kind: HoldKind,
	ttlMs?: number,
): Promise<{ holdId: string } | HoldRefused> {
	const { accountId, botId: privateBot } = parseComputerName(computer);
	// Every use of the computer starts with a hold, so this is where a bot's own computer turns others away.
	if (privateBot && botId !== privateBot) throw new Error("This computer belongs to another bot.");
	if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "maintenance")
		return { refused: "maintenance" };
	if (!(await locked(config, computer, () => ensureRunning(config, computer)))) return { refused: "spending_limit" };
	const holdId = await inAccount(config, accountId, (sql) =>
		addHold(sql, accountId, computer, botId, kind, clock(config), ttlMs),
	);
	await armComputer(config, computer);
	return { holdId };
}

/** Renews a hold; false when it lapsed or the computer slept meanwhile. */
export function heartbeatHold(config: BotComputersConfig, computer: string, holdId: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, (sql) => renewHold(sql, accountId, computer, holdId, clock(config)));
}

/** Lets go of a hold; with none left, the computer sleeps after its idle time. */
export async function releaseHold(config: BotComputersConfig, computer: string, holdId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) => dropHold(sql, accountId, computer, holdId, clock(config)));
	await armComputer(config, computer);
}

/**
 * The owner changed the spending limit: a running computer stops now when the next block of time could not be had,
 * instead of at the end of the block it holds (spec section 16: at the limit the computer stops).
 */
export async function budgetChanged(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await locked(config, computer, async () => {
		if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) !== "running") return;
		const probe = await inAccount(config, accountId, (sql) => reserveFor(sql, accountId, "computer", 1));
		if (probe === "insufficient") await sleepComputer(config, computer, "spending_limit");
		else await inAccount(config, accountId, (sql) => settle(sql, accountId, probe.id, 0));
	});
	await armComputer(config, computer);
}

/**
 * The computer's timer (the `computer-alarm` job): lapsed holds dropped; an idle computer, or one past its two hours
 * with only screens in view, sleeps; a block that ended is settled and the next reserved (or it sleeps at the limit);
 * the provider's own deadline moved. Then the next due time is armed.
 */
export async function computerAlarm(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const idleMs = config.idleMs ?? IDLE_MS;
	await locked(config, computer, async () => {
		const job = await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "maintenance_job"));
		if (job) return runJob(config, computer, JSON.parse(job) as MaintenanceJob);
		const now = clock(config);
		const decision = await inAccount(config, accountId, async (sql) => {
			await sql.query("DELETE FROM computer_holds WHERE computer = $1 AND expires_at <= $2", [computer, now]);
			if ((await computerState(sql, computer)) !== "running") return "none" as const;
			const holds = await holdsOf(sql, computer);
			const idle =
				holds.length === 0 && now - Number((await computerMeta(sql, computer, "last_active")) ?? now) >= idleMs;
			// Past its two hours only work keeps the computer up: a bot run, or the owner in control.
			const since = Number((await computerMeta(sql, computer, "awake_since")) ?? now);
			const overtime = now - since >= MAX_AWAKE_MS && holds.every((hold) => hold.kind === "viewer");
			if (idle || overtime) return idle ? ("idle" as const) : ("uptime" as const);
			const block = await computerMeta(sql, computer, "block");
			return !block || (JSON.parse(block) as { endsAt: number }).endsAt <= now ? ("block" as const) : ("none" as const);
		});
		if (decision === "idle" || decision === "uptime") await sleepComputer(config, computer, decision);
		else if (decision === "block") {
			await settleBlock(config, computer);
			if (!(await reserveBlock(config, computer))) await sleepComputer(config, computer, "spending_limit");
		}
		if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "running")
			await keepAlive(config, computer);
	});
	await armComputer(config, computer);
}

/** Arms the computer's timer for its next due time, or removes it when the computer does not run. */
export async function armComputer(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	// A stored job is due now: nothing (a heartbeat, an open screen) may postpone it.
	const due = await inAccount(config, accountId, async (sql) =>
		(await computerMeta(sql, computer, "maintenance_job"))
			? clock(config)
			: nextDue(sql, computer, config.idleMs ?? IDLE_MS, clock(config)),
	);
	if (due === undefined) return config.jobs.remove(jobKeys.computerAlarm(computer));
	await config.jobs.add(
		"computer-alarm",
		{ computer },
		{ jobKey: jobKeys.computerAlarm(computer), runAt: new Date(Math.max(clock(config), due)) },
	);
}

/** A knightcode-env connection running as the bot's own OS user; the bot must hold the computer. */
export async function openComputerTransport(
	config: BotComputersConfig,
	computer: string,
	botId: string,
): Promise<Transport> {
	const { accountId } = parseComputerName(computer);
	if (!(await inAccount(config, accountId, (sql) => holdsComputer(sql, computer, botId))))
		throw new Error("the bot does not hold the computer");
	return config.provider(computer).transport(computer, await botUserFor(botId));
}

/**
 * `work` with the computer as the bot's own OS user, from any process (a coding run's start or stop, files another bot
 * sent); the bot must hold the computer. Its connection closes when the work returns.
 */
export async function onComputer<T>(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	work: (env: RemoteExecutionEnv) => Promise<T>,
): Promise<T> {
	const connection = new Connection({ transport: () => openComputerTransport(config, computer, botId) });
	const env = new RemoteExecutionEnv({
		connection,
		id: `computer:${computer}:${botId}`,
		cwd: `/home/${await botUserFor(botId)}`,
	});
	try {
		return await work(env);
	} finally {
		connection.close();
	}
}

/** Drives the bot's Chrome; the bot must hold the computer. */
export async function computerBrowser(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	request: BrowserRequest,
): Promise<BrowserResult> {
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return { error: "The computer is not running for this bot." };
	if (!provider.browser) return { error: "This computer has no browser." };
	if (request.action === "fill") return { error: "Fill logins with fillLogin." };
	// Reading the page is always fine; changing it waits while the owner has the screen.
	if (!READS_ONLY.has(request.action)) {
		const busy = await screenBusy(config, computer, botId);
		if (busy) return { error: busy };
	}
	// Home routing through the desktop app: the page comes over the owner's own connection.
	const routed =
		request.action === "navigate" && config.home
			? await homeFetch(config.home, parseComputerName(computer).accountId, request.url)
			: undefined;
	if (routed && !routed.ok) return { error: routed.error };
	stepped(config, computer, botId, browserStepLabel(request));
	const { pointer, ...result } = await provider.browser(computer, await botUserFor(botId), request, routed);
	if (pointer && request.action === "act")
		await pointed(config, computer, botId, pointer.x, pointer.y, /click$/.test(request.do));
	return withSignInNote(config, computer, botId, result);
}

/** When each bot was last told about a page's sign-in: a page it keeps working on says so again only after a while. */
const signInSaid = new Map<string, { key: string; at: number }>();
const SIGN_IN_AGAIN_MS = 10 * 60_000;

/**
 * A page that asks to sign in tells the bot what to do from the account's vault: fill the saved login for the site, or
 * hand the owner the screen to sign in themselves when there is none.
 */
async function withSignInNote(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	result: BrowserResult,
): Promise<BrowserResult> {
	const { signIn, ...rest } = result;
	if (!signIn || !result.url) return rest;
	let origin: string;
	try {
		origin = new URL(result.url).origin;
	} catch {
		return rest;
	}
	const key = `${origin} ${signIn}`;
	const said = signInSaid.get(`${computer} ${botId}`);
	const now = Date.now();
	if (said?.key === key && now - said.at < SIGN_IN_AGAIN_MS) return rest;
	signInSaid.set(`${computer} ${botId}`, { key, at: now });
	const items = await inAccount(config, parseComputerName(computer).accountId, (sql) => vaultList(sql)).catch(
		(error: unknown) => {
			console.error(`bot ${botId}: vault for a sign-in`, error);
			return [];
		},
	);
	return { ...rest, signInNote: signInNote(signIn, result.url, items) };
}

/** Browser requests that only read: they run while the owner has the screen. */
const READS_ONLY: ReadonlySet<BrowserRequest["action"]> = new Set([
	"snapshot",
	"location",
	"tabs",
	"downloads",
	"point",
	"screenshot",
]);

/**
 * Fills one card field of an approved purchase into the bot's checkout page: masked like a login, and the value never
 * comes back. Copied from the Worker's ComputerObject.fillCard.
 */
export async function computerFillCard(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	input: { ref: string; value: string; label: string },
): Promise<BrowserResult> {
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return { error: "The computer is not running for this bot." };
	if (!provider.browser) return { error: "This computer has no browser." };
	const busy = await screenBusy(config, computer, botId);
	if (busy) return { error: busy };
	const result = await provider.browser(computer, await botUserFor(botId), {
		action: "fill",
		ref: input.ref,
		secret: input.value,
	});
	if (result.error) return result;
	return { ...(result.url ? { url: result.url } : {}), snapshot: `Filled the ${input.label}.` };
}

/**
 * Fills a login field from the vault, on the server: only into a page on the item's own origin, so a look-alike site
 * gets nothing. The value is never returned, and the bridge masks the field.
 */
export async function computerFillLogin(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	input: { ref: string; itemId: string; field: string },
): Promise<BrowserResult> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return { error: "The computer is not running for this bot." };
	if (!provider.browser) return { error: "This computer has no browser." };
	const botUser = await botUserFor(botId);
	const item = (await inAccount(config, accountId, (sql) => vaultList(sql))).find(
		(candidate) => candidate.id === input.itemId && candidate.kind === "login",
	);
	if (!item) return { error: "No login with that id in the vault." };
	const busy = await screenBusy(config, computer, botId);
	if (busy) return { error: busy };
	const page = await provider.browser(computer, botUser, { action: "location" });
	if (!page.url || !originMatches(page.url, item.origin))
		return { error: `This page is not ${item.origin ?? "the login's site"}; the login was not filled.` };
	const revealed = await inAccount(config, accountId, (sql) =>
		vaultReveal(sql, config.kek, accountId, input.itemId, "fill"),
	);
	const value = loginField(revealed, input.field);
	if (value === undefined)
		return { error: `The login has no field "${input.field}". Its fields: ${(item.fields ?? []).join(", ")}.` };
	// A field holding the site's authenticator key fills the code it gives now, for the site's two-step check.
	const key = authenticatorKey(value, input.field);
	const secret = key ? await authenticatorCode(key) : value;
	const result = await provider.browser(computer, botUser, { action: "fill", ref: input.ref, secret });
	if (result.error) return result;
	return {
		...result,
		snapshot: key
			? `Filled the current one-time code from the ${input.field} of the vault item "${item.name}".`
			: `Filled the ${input.field} from the vault item "${item.name}".`,
	};
}

/** The bot's desktop; a screenshot identical to the bot's previous one comes back as `unchanged`. */
export async function computerDesktop(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	request: DesktopRequest,
): Promise<DesktopResult> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return { error: "The computer is not running for this bot." };
	if (!provider.desktop) return { error: "This computer has no desktop." };
	// A screenshot is only looking; anything else waits while the owner has the screen.
	if (request.action !== "screenshot") {
		const busy = await screenBusy(config, computer, botId);
		if (busy) return { error: busy };
	}
	stepped(config, computer, botId, desktopStepLabel(request));
	const result = await provider.desktop(computer, await botUserFor(botId), request);
	if ("x" in request && !result.error)
		await pointed(
			config,
			computer,
			botId,
			request.x,
			request.y,
			request.action === "click" || request.action === "double_click",
		);
	if (!result.image || (request.action === "screenshot" && request.always)) return result;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.image.data));
	const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	const key = `screenshot:${botId}`;
	const unchanged = await inAccount(config, accountId, async (sql) => {
		if ((await computerMeta(sql, computer, key)) === hash) return true;
		await setComputerMeta(sql, accountId, computer, key, hash);
		return false;
	});
	return unchanged ? { unchanged: true } : result;
}

/** What the owner and the bots see of the computer: its state, why it stopped, its holds, its newest save. */
export async function computerStatus(
	config: BotComputersConfig,
	computer: string,
): Promise<{ state: ComputerState; stoppedReason?: string; holds: number; savedGeneration?: number; step?: string }> {
	const { accountId } = parseComputerName(computer);
	const saved = await coordinatorOf(config, computer).latestCompleted();
	return inAccount(config, accountId, async (sql) => {
		const stoppedReason = await computerMeta(sql, computer, "stopped_reason");
		const step = await computerMeta(sql, computer, "step");
		return {
			state: await computerState(sql, computer),
			...(stoppedReason ? { stoppedReason } : {}),
			holds: (await holdsOf(sql, computer)).length,
			...(saved ? { savedGeneration: saved.generation } : {}),
			...(step ? { step } : {}),
		};
	});
}

/** The computer as the client shows it. */
export async function computerClientState(config: BotComputersConfig, computer: string): Promise<ClientComputerState> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const state = await computerState(sql, computer);
		const step = await computerMeta(sql, computer, "step");
		const job = await computerMeta(sql, computer, "maintenance_job");
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		const bots = new Set([...(await holdsOf(sql, computer)).map((hold) => hold.botId), ...Object.keys(controllers)]);
		const billing = await billingView(sql, accountId);
		const { rows } = await sql.query<{ generation: number; completed_at: string | null }>(
			"SELECT generation, completed_at FROM computer_saves WHERE computer = $1 AND state = 'completed' ORDER BY generation DESC LIMIT 1",
			[computer],
		);
		const saved = rows[0];
		return {
			status:
				state === "running"
					? "awake"
					: state === "maintenance"
						? "maintenance"
						: (await computerMeta(sql, computer, "stopped_reason")) === "stopped"
							? "off"
							: "sleeping",
			...(saved
				? { generation: saved.generation, ...(saved.completed_at ? { lastSavedAt: Number(saved.completed_at) } : {}) }
				: {}),
			screens: [...bots].map((botId) => ({ botId, controller: controllers[botId] ?? "bot" })),
			...(job
				? {
						job: {
							action: (JSON.parse(job) as { kind: NonNullable<ClientComputerState["job"]>["action"] }).kind,
							...(step ? { step } : {}),
						},
					}
				: {}),
			hoursUsed: billing.computerHours.used,
			hoursIncluded: billing.computerHours.included,
		};
	});
}

/** The owner takes the bot's screen (the bot pauses its desktop actions) or hands it back. */
export async function setComputerControl(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	take: boolean,
): Promise<ClientComputerState> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		controllers[botId] = take ? "user" : "bot";
		await setComputerMeta(sql, accountId, computer, "controllers", JSON.stringify(controllers));
		// Taking it counts as being on it: the minute before it goes back starts now.
		if (take) await setComputerMeta(sql, accountId, computer, controlSeenKey(botId), String(clock(config)));
		// A new turn in control: whether the bot waits on it starts over.
		if (take) await setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), undefined);
	});
	await screensRecheck(config, computer);
	return computerClientState(config, computer);
}

/**
 * Whether the bot tried its screen while the owner held it, since they took it; asking clears it, so the bot is told to
 * go on once when the owner hands the screen back.
 */
export async function controlWaited(config: BotComputersConfig, computer: string, botId: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const waited = (await computerMeta(sql, computer, controlWaitedKey(botId))) === "1";
		if (waited) await setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), undefined);
		return waited;
	});
}

/** What the bot hears when the owner hands back a screen it waited on. */
export const CONTROL_HANDED_BACK =
	"The owner handed your screen back. Look at it first (browser_snapshot or computer_screenshot): they may have changed it. Then go on with what you were doing.";

/**
 * A takeover is over (the owner answered its card, from the chat or the full view): the screen they took goes back to
 * the bot, and their open apps hear of it. Nothing when the bot already has it.
 */
export async function handBackControl(config: BotComputersConfig, computer: string, botId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const handed = await inAccount(config, accountId, async (sql) => {
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		if (controllers[botId] !== "user") return false;
		controllers[botId] = "bot";
		await setComputerMeta(sql, accountId, computer, "controllers", JSON.stringify(controllers));
		return true;
	});
	if (handed) await changed(config, computer);
}

/** Saves the workspace as a new generation, through the save coordinator. */
export async function saveComputer(config: BotComputersConfig, computer: string, job: string): Promise<void> {
	const coordinator = coordinatorOf(config, computer);
	await coordinator.save(await coordinator.acquire(job));
}

const inAccount = <T>(
	config: Pick<BotComputersConfig, "database">,
	accountId: string,
	work: (sql: Sql) => Promise<T>,
) => config.database.account(accountId, work);

const holds = (config: BotComputersConfig, computer: string, botId: string) =>
	inAccount(config, parseComputerName(computer).accountId, (sql) => holdsComputer(sql, computer, botId));

/** The steps of one computer in this process, chained, so a second acquisition waits for the first one's start. */
const chains = new Map<string, Promise<unknown>>();

/**
 * Runs `work` while this process alone works on the computer: in this process after any step already running here,
 * and across processes under the lease `computer:<name>`, waiting for another process's step to finish.
 */
async function locked<T>(config: BotComputersConfig, computer: string, work: () => Promise<T>): Promise<T> {
	const previous = chains.get(computer) ?? Promise.resolve();
	const run = previous
		.catch(() => undefined)
		.then(async () => {
			const deadline = clock(config) + LOCK_WAIT_MS;
			for (;;) {
				try {
					return await withLease(config.pool, `computer:${computer}`, { ttlMs: COMPUTER_LEASE_MS }, () => work());
				} catch (error) {
					if (!(error instanceof LeaseHeldError) || clock(config) > deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			}
		});
	chains.set(computer, run);
	try {
		return await run;
	} finally {
		if (chains.get(computer) === run) chains.delete(computer);
	}
}

/** True once the computer runs; false when its next block of time could not be reserved. */
async function ensureRunning(config: BotComputersConfig, computer: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "running") {
		if (await provider.reconnect(computer)) return true;
		// Stored state survives a lost machine; its holds do not keep a disk alive.
		await settleBlock(config, computer);
		await inAccount(config, accountId, async (sql) => {
			await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
			await setComputerMeta(sql, accountId, computer, "state", "stopped");
		});
	}
	if (!(await reserveBlock(config, computer))) {
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(sql, accountId, computer, "stopped_reason", "spending_limit"),
		);
		return false;
	}
	try {
		await start(config, computer, provider);
		return true;
	} catch (error) {
		// Stop a partial startup before returning its unused reservation; a failed bridge must not leave paid compute.
		try {
			await provider.stop(computer);
		} finally {
			await inAccount(config, accountId, async (sql) => {
				const block = await computerMeta(sql, computer, "block");
				if (block) await settle(sql, accountId, (JSON.parse(block) as { id: string }).id, 0);
				await setComputerMeta(sql, accountId, computer, "block", undefined);
			});
		}
		throw error;
	}
}

/**
 * Wakes the paused machine with its memory when the provider keeps one; otherwise starts from the newest completed
 * save: its snapshot when it matches, else a fresh machine filled from its archive (or empty).
 */
async function start(config: BotComputersConfig, computer: string, provider: ComputerProvider): Promise<void> {
	if (provider.resume && (await provider.resume(computer))) return awake(config, computer);
	const plan = await coordinatorOf(config, computer).restorePlan();
	if (plan.kind === "snapshot") {
		try {
			await provider.restoreSnapshot(computer, plan.handle);
			return awake(config, computer);
		} catch {
			// An expired or broken snapshot: the archive of the same generation is the truth.
		}
	}
	await provider.provision(computer);
	await fill(config, computer, provider, plan);
	await awake(config, computer);
}

/** Puts the newest save's workspace back on a fresh machine, then runs the owner's setup script. */
async function fill(
	config: BotComputersConfig,
	computer: string,
	provider: ComputerProvider,
	plan: RestorePlan,
): Promise<void> {
	const { accountId, botId } = parseComputerName(computer);
	const generation =
		plan.kind === "snapshot" ? plan.handle.generation : plan.kind === "archive" ? plan.generation : undefined;
	if (generation !== undefined)
		await provider.importWorkspace(computer, openWorkspace(config, accountId, generation, botId));
	const script = await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "setup_script"));
	if (script && provider.runSetup) {
		const result = await provider.runSetup(computer, script);
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(
				sql,
				accountId,
				computer,
				"setup_result",
				JSON.stringify({ code: result.code, output: result.output.slice(-4_000), at: clock(config) }),
			),
		);
	}
}

/** The computer is up; its two hours count from here. Open apps hear it, whoever woke it (a bot's run, say). */
async function awake(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		await setComputerMeta(sql, accountId, computer, "state", "running");
		await setComputerMeta(sql, accountId, computer, "stopped_reason", undefined);
		await setComputerMeta(sql, accountId, computer, "awake_since", String(clock(config)));
	});
	await changed(config, computer);
}

/**
 * Stops the computer: saved first unless it pauses with its memory (saving closes every browser, and the pause keeps
 * everything as it is), then its block settled, its holds dropped. Runs under the computer's lease.
 */
async function sleepComputer(config: BotComputersConfig, computer: string, reason: SleepReason): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!provider.keepsMemory)
		try {
			await saveComputer(config, computer, `sleep:${reason}`);
		} catch (error) {
			console.error(`computer ${computer}: save before sleep`, error);
		}
	await provider.stop(computer);
	await settleBlock(config, computer);
	await inAccount(config, accountId, async (sql) => {
		await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
		await setComputerMeta(sql, accountId, computer, "state", "stopped");
		await setComputerMeta(sql, accountId, computer, "stopped_reason", reason);
		await setComputerMeta(sql, accountId, computer, "awake_since", undefined);
	});
	await changed(config, computer);
}

async function reserveBlock(config: BotComputersConfig, computer: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const reservation = await reserveFor(sql, accountId, "computer", 1);
		if (reservation === "insufficient") return false;
		await setComputerMeta(
			sql,
			accountId,
			computer,
			"block",
			JSON.stringify({ id: reservation.id, endsAt: clock(config) + BLOCK_MS }),
		);
		return true;
	});
}

async function settleBlock(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		const block = await computerMeta(sql, computer, "block");
		if (!block) return;
		await settle(sql, accountId, (JSON.parse(block) as { id: string }).id, 1);
		await setComputerMeta(sql, accountId, computer, "block", undefined);
	});
}

/**
 * Moves the provider's own deadline (E2B's sandbox timeout). A machine the provider already stopped, at that deadline or
 * at its plan's lifetime, is put to sleep here too, so the next use wakes it instead of finding it gone.
 */
async function keepAlive(config: BotComputersConfig, computer: string): Promise<void> {
	const provider = config.provider(computer);
	if (!provider.keepAlive) return;
	try {
		if (!(await provider.keepAlive(computer))) await sleepComputer(config, computer, "provider");
	} catch (error) {
		// The next alarm tries again, well before the deadline.
		console.error(`computer ${computer}: keep-alive`, error);
	}
}

/** The computer's save coordinator: an upload exports the workspace, seals it, and records a snapshot when it can. */
function coordinatorOf(config: BotComputersConfig, computer: string): SaveCoordinator {
	const { accountId, botId } = parseComputerName(computer);
	const provider = config.provider(computer);
	const upload = async (lease: Lease) => {
		await saveWorkspace(config, accountId, lease.generation, provider.exportWorkspace(computer), botId);
		// The fast path for the next wake; the stored archive stays the truth.
		try {
			await coordinator.recordSnapshot(await provider.snapshot(computer, lease.generation));
		} catch {
			// No snapshot: the next wake restores the archive.
		}
	};
	const coordinator = new SaveCoordinator(config.database, accountId, computer, upload, () => clock(config));
	return coordinator;
}

/** Tells the owner's open apps where the bot's pointer went, so the screen preview can draw it. */
async function pointed(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	x: number,
	y: number,
	click: boolean,
): Promise<void> {
	await appendAccountEvent(config.pool, parseComputerName(computer).accountId, {
		kind: "cursor",
		botId,
		x,
		y,
		click,
	}).catch(() => undefined);
}

/**
 * Tells the owner's open apps what the bot is doing on its screen, so the screen can say it by the bot's pointer. Not
 * waited for: the bot's step never waits on the owner's apps.
 */
function stepped(config: BotComputersConfig, computer: string, botId: string, label: string | undefined): void {
	if (!label) return;
	void appendAccountEvent(config.pool, parseComputerName(computer).accountId, {
		kind: "screen-step",
		botId,
		label,
	}).catch(() => undefined);
}

/** The owner's open apps hear the computer's new state, and its open screens re-check it (asleep, they close). */
async function changed(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId, botId } = parseComputerName(computer);
	await screensRecheck(config, computer);
	try {
		await appendAccountEvent(config.pool, accountId, {
			kind: "computer",
			state: await computerClientState(config, computer),
			...(botId ? { botId } : {}),
		});
	} catch (error) {
		console.error(`computer ${computer}: state event`, error);
	}
}

/** The fanout topic a computer's open screens listen on, in whichever process serves them. */
export const computerTopic = (computer: string) => `computer:${computer}`;

/** Tells the computer's open screens to re-check their grant, the computer's state and who holds control. */
export async function screensRecheck(config: Pick<BotComputersConfig, "pool">, computer: string): Promise<void> {
	await publish(config.pool, { topic: computerTopic(computer) }).catch((error: unknown) =>
		console.error(`computer ${computer}: screens signal`, error),
	);
}

/** Revokes every screen URL issued for `botId` on the computer (all bots when omitted); open screens close. */
export async function revokeScreens(config: BotComputersConfig, computer: string, botId?: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) =>
		botId
			? sql.query("UPDATE computer_screens SET revoked = true WHERE computer = $1 AND bot_id = $2", [computer, botId])
			: sql.query("UPDATE computer_screens SET revoked = true WHERE computer = $1", [computer]),
	);
	await screensRecheck(config, computer);
}

/** A maintenance job as stored: `running` whether the computer ran when it began, `saved` once its save is done. */
type MaintenanceJob = { kind: MaintenanceKind; running: boolean; saved?: boolean };

/**
 * Starts Stop, Update, Recover or Reset as a stored job the computer's timer runs at once, holding off new runs while
 * it works; one job at a time. A job a lost process left part-way is run again by the timer, and a rerun after its
 * save does not save again.
 */
export async function startMaintenance(
	config: BotComputersConfig,
	computer: string,
	kind: MaintenanceKind,
): Promise<ClientComputerState> {
	const { accountId } = parseComputerName(computer);
	const started = await inAccount(config, accountId, async (sql) => {
		const running = (await computerState(sql, computer)) === "running";
		const job: MaintenanceJob = { kind, running };
		const { rowCount } = await sql.query(
			"INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $2, 'maintenance_job', $3) ON CONFLICT (computer, key) DO NOTHING",
			[accountId, computer, JSON.stringify(job)],
		);
		if (!rowCount) return false;
		await setComputerMeta(sql, accountId, computer, "state", "maintenance");
		return true;
	});
	if (started) {
		await armComputer(config, computer);
		await changed(config, computer);
	}
	return computerClientState(config, computer);
}

/** Runs the stored job under the computer's lease, then leaves the computer as the job says. */
async function runJob(config: BotComputersConfig, computer: string, { kind, running, saved }: MaintenanceJob) {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	const setMeta = (key: string, value: string | undefined) =>
		inAccount(config, accountId, (sql) => setComputerMeta(sql, accountId, computer, key, value));
	const markSaved = () =>
		setMeta("maintenance_job", JSON.stringify({ kind, running, saved: true } satisfies MaintenanceJob));
	// Steps are shown in order, each once stored.
	let steps = Promise.resolve();
	try {
		await setMeta("state", "maintenance");
		await runMaintenance(kind, {
			provider,
			id: computer,
			running: running && !saved,
			...(kind === "update" && !running && !saved && provider.resume
				? {
						wake: async () => {
							const woke = await provider.resume!(computer);
							// Nothing asleep to save: marked as past the save, so a rerun never takes the machine this job
							// builds next for one that holds unsaved work.
							if (!woke) await markSaved();
							return woke;
						},
					}
				: {}),
			save: async () => {
				await saveComputer(config, computer, `maintenance:${kind}`);
				await markSaved();
			},
			// Still in maintenance while the workspace goes back, so no viewer or run wakes the half-restored machine.
			restore: async () => fill(config, computer, provider, await coordinatorOf(config, computer).restorePlan()),
			progress: (step) => {
				steps = steps
					.then(() => setMeta("step", step))
					.then(() => changed(config, computer))
					.catch((error: unknown) => console.error(`computer ${computer}: job step`, error));
			},
		});
	} finally {
		await steps;
		// A computer that slept when the job began sleeps again once rebuilt: nothing else would stop the new machine.
		if (kind !== "stop" && !running)
			await provider
				.stop(computer)
				.catch((error: unknown) => console.error(`computer ${computer}: stop after job`, error));
		if (kind === "stop") await settleBlock(config, computer);
		await inAccount(config, accountId, async (sql) => {
			await setComputerMeta(sql, accountId, computer, "step", undefined);
			await setComputerMeta(sql, accountId, computer, "maintenance_job", undefined);
			await setComputerMeta(sql, accountId, computer, "state", kind !== "stop" && running ? "running" : "stopped");
			if (kind === "stop") {
				await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
				await setComputerMeta(sql, accountId, computer, "stopped_reason", "stopped");
				await setComputerMeta(sql, accountId, computer, "awake_since", undefined);
			}
		});
		// A screen left open would wake the stopped computer the next time its page is shown.
		if (kind === "stop") await revokeScreens(config, computer);
		if (kind !== "stop" && running) await awake(config, computer);
		else await changed(config, computer);
	}
}
