// The computer object (spec sections 7 and 16): one per user, named by the account id, shared by all of that user's
// bots. It starts the computer lazily when a bot needs it or the user opens a screen, holds a lease per bot run, user
// control and screen in view, and sleeps after 10 minutes with none of them (one idle timer for the whole computer).
// After two hours awake only a bot run or the user in control keeps it up. It reserves computer time in 5-minute
// blocks; a block it cannot reserve stops the computer, and chat keeps working. Every save goes through the save
// coordinator; the workspace is sealed by the user object with the user's data key.
import type { BotObject } from "../bot/bot-object.ts";
import type { ComputerState as ProtocolComputerState } from "@knightcode/bots-protocol";
import { isDeleted } from "../account/deletion.ts";
import type { Transport } from "@knightcode/env";
import { DurableObject } from "cloudflare:workers";
import type { Principal } from "../auth/session.ts";
import { randomToken } from "../auth/util.ts";
import type { Env } from "../env.ts";
import type { Reservation } from "../user/balance.ts";
import {
	type BrowserRequest,
	type BrowserResult,
	type DesktopRequest,
	type DesktopResult,
	loginField,
	originMatches,
} from "./browser-tools.ts";
import { BridgedComputerProvider } from "./bridged.ts";
import { CloudflareComputerProvider, CONTAINER_INACTIVITY_MS } from "./cloudflare.ts";
import { type E2BHandle, E2BComputerProvider } from "./e2b.ts";
import { type MaintenanceKind, runMaintenance } from "./maintenance.ts";
import { botUserFor, type CapabilityUrl, type ComputerProvider, FakeComputerProvider } from "./provider.ts";
import { type Lease, SaveCoordinator } from "./save-coordinator.ts";
import { InputRecorder, issueScreenToken, type ScreenGrant, type ScreenMode, verifyScreenToken, ViewOnlyFilter } from "./screens.ts";
import { parseComputerName } from "./identity.ts";
import { isScreenModule } from "./screen-assets.ts";
import { screenFailure, screenPage } from "./screen-page.ts";

export const IDLE_MS = 10 * 60_000;
export const BLOCK_MS = 5 * 60_000;
/** A lease not renewed for this long is dropped (a run that died without releasing). */
export const LEASE_TTL_MS = 15 * 60_000;
/** Awake this long, the computer sleeps unless a bot run or the user in control holds it; screens in view do not. */
export const MAX_AWAKE_MS = 2 * 60 * 60_000;

export type LeaseKind = "run" | "control" | "viewer";
export type ComputerState = "stopped" | "running" | "maintenance";

let clock: () => number = () => Date.now();
/** Tests only: the computer's clock (`undefined` restores the real one). */
export function setComputerClock(next: (() => number) | undefined): void {
	clock = next ?? (() => Date.now());
}

/** The fake computers, per account, when BOTS_COMPUTER_PROVIDER is "fake" (the Workers test pool runs no containers). */
export const fakeComputers = new Map<string, FakeComputerProvider>();

/** A maintenance job as stored: what it does and whether the computer ran before it. */
/** `saved`: the job's save is done, so a rerun goes straight to the rebuild (its machine may be fresh, not yet restored). */
type MaintenanceJob = { kind: MaintenanceKind; running: boolean; saved?: boolean };
/** How soon a stored maintenance job is checked on, in case the instance running it was lost. */
const JOB_WATCHDOG_MS = 5 * 60_000;

export class ComputerObject extends DurableObject<Env> {
	readonly #sql: SqlStorage;
	readonly #provider: ComputerProvider;
	readonly #coordinator: SaveCoordinator;

	/** This instance, as opposed to the object: it changes when the object resets (development tests wait on it). */
	readonly #instance = crypto.randomUUID();
	instanceId(): string {
		return this.#instance;
	}

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#sql = ctx.storage.sql;
		this.#sql.exec("CREATE TABLE IF NOT EXISTS computer_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		this.#sql.exec(
			"CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, expires_at INTEGER NOT NULL)",
		);
		this.#sql.exec("CREATE TABLE IF NOT EXISTS screens (nonce TEXT PRIMARY KEY, bot_id TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)");
		// E2B unless told otherwise: "cloudflare" runs the image in this object's container, "fake" in memory (tests).
		const kind = env.BOTS_COMPUTER_PROVIDER ?? "e2b";
		this.#provider =
			kind === "fake"
				? this.#fake()
				: kind === "cloudflare"
					? new CloudflareComputerProvider(ctx.container!, {
							bridgeToken: this.#bridgeToken(),
							screenUrl: (botId, mode) => this.#issueScreen(botId, mode),
							env: () => this.#bootEnv(),
						})
					: new E2BComputerProvider({
							apiKey: env.E2B_API_KEY,
							template: env.E2B_TEMPLATE ?? "knightcode-computer",
							...(env.E2B_API_URL ? { apiUrl: env.E2B_API_URL } : {}),
							bridgeToken: this.#bridgeToken(),
							screenUrl: (botId, mode) => this.#issueScreen(botId, mode),
							env: () => this.#bootEnv(),
							load: () => {
								const stored = this.#get("e2b_sandbox");
								return stored ? (JSON.parse(stored) as E2BHandle) : undefined;
							},
							save: (handle) => this.#set("e2b_sandbox", handle && JSON.stringify(handle)),
						});
		this.#coordinator = new SaveCoordinator(this.#sql, (lease) => this.#upload(lease), () => clock());
		const container = ctx.container;
		if (kind === "cloudflare" && container?.running)
			void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(CONTAINER_INACTIVITY_MS));
	}

	/** The account's fake computer; its screen URLs come from this object, as the real provider's do. */
	#fake(): FakeComputerProvider {
		const fake = fakeComputers.get(this.#key) ?? new FakeComputerProvider();
		fakeComputers.set(this.#key, fake);
		fake.screens = (_id, botId, mode) => this.#issueScreen(botId, mode);
		return fake;
	}

	/** This computer's own name: what its provider, its screens and its saved workspace are keyed by. */
	get #key(): string {
		return this.ctx.id.name ?? this.ctx.id.toString();
	}

	/** The account it belongs to (billing, the owner's settings, deletion). */
	get #account(): string {
		return parseComputerName(this.#key).accountId;
	}

	/** The one bot that runs here, when this is a bot's own computer; undefined for the account's shared one. */
	get #privateBot(): string | undefined {
		return parseComputerName(this.#key).botId;
	}

	#get(key: string): string | undefined {
		return this.#sql.exec<{ value: string }>("SELECT value FROM computer_meta WHERE key = ?", key).toArray()[0]?.value;
	}

	#set(key: string, value: string | undefined): void {
		if (value === undefined) this.#sql.exec("DELETE FROM computer_meta WHERE key = ?", key);
		else this.#sql.exec("INSERT OR REPLACE INTO computer_meta (key, value) VALUES (?, ?)", key, value);
	}

	#bridgeToken(): string {
		const existing = this.#get("bridge_token");
		if (existing) return existing;
		const token = randomToken(24);
		this.#set("bridge_token", token);
		return token;
	}

	get #state(): ComputerState {
		return (this.#get("state") as ComputerState | undefined) ?? "stopped";
	}

	#user() {
		return this.env.USER.get(this.env.USER.idFromName(this.#account));
	}

	/** What the computer starts with: the owner's time zone, so its clock and apps show their time. */
	#bootEnv(): Record<string, string> {
		const timeZone = this.#get("time_zone");
		return timeZone ? { TZ: timeZone } : {};
	}

	/** Reads the owner's time zone before a start; a computer starts without it rather than not at all. */
	async #rememberTimeZone(): Promise<void> {
		try {
			const { timeZone } = await this.#user().account();
			if (timeZone) this.#set("time_zone", timeZone);
		} catch (error) {
			console.error("computer time zone", error);
		}
	}

	#leases(): { id: string; bot_id: string; kind: LeaseKind; expires_at: number }[] {
		return this.#sql
			.exec<{ id: string; bot_id: string; kind: LeaseKind; expires_at: number }>("SELECT * FROM leases")
			.toArray();
	}

	/** What the user and the bots see of the computer. */
	status(): { state: ComputerState; stoppedReason?: string; leases: number; savedGeneration?: number; step?: string } {
		return {
			state: this.#state,
			...(this.#get("stopped_reason") ? { stoppedReason: this.#get("stopped_reason") } : {}),
			leases: this.#leases().length,
			...(this.#coordinator.latestCompleted() ? { savedGeneration: this.#coordinator.latestCompleted()!.generation } : {}),
			...(this.#get("step") ? { step: this.#get("step") } : {}),
		};
	}

	// ─── Leases and lifecycle ─────────────────────────────────────────────────

	/**
	 * Holds the computer for a bot run, user control or an open viewer, starting it first when it sleeps. Refused while
	 * maintenance runs, or when the next block of computer time cannot be reserved (the spending limit).
	 */
	async acquire(botId: string, kind: LeaseKind): Promise<{ leaseId: string } | { refused: "spending_limit" | "maintenance" }> {
		// Every use of the computer starts with a hold, so this is where a bot's own computer turns others away.
		if (this.#privateBot && botId !== this.#privateBot) throw new Error("This computer belongs to another bot.");
		if (this.#state === "maintenance") return { refused: "maintenance" };
		// One start or reconnect at a time: concurrent acquisitions share it and its reservation.
		this.#starting ??= this.#ensureRunning().finally(() => {
			this.#starting = undefined;
		});
		if (!(await this.#starting)) return { refused: "spending_limit" };
		const leaseId = `lease_${crypto.randomUUID()}`;
		this.#sql.exec(
			"INSERT INTO leases (id, bot_id, kind, expires_at) VALUES (?, ?, ?, ?)",
			leaseId,
			botId,
			kind,
			clock() + LEASE_TTL_MS,
		);
		this.#set("last_active", String(clock()));
		await this.#arm();
		return { leaseId };
	}

	async heartbeat(leaseId: string): Promise<boolean> {
		const found = this.#sql.exec("UPDATE leases SET expires_at = ? WHERE id = ? RETURNING id", clock() + LEASE_TTL_MS, leaseId).toArray();
		this.#set("last_active", String(clock()));
		return found.length > 0;
	}

	async release(leaseId: string): Promise<void> {
		this.#sql.exec("DELETE FROM leases WHERE id = ?", leaseId);
		this.#set("last_active", String(clock()));
		await this.#arm();
	}

	/**
	 * The owner changed the spending limit: a running computer stops now when the next block of time could not be had,
	 * instead of at the end of the block it holds (spec section 16: at the limit the computer stops).
	 */
	async budgetChanged(): Promise<void> {
		if (this.#state !== "running") return;
		const probe = await this.#user().reserve("computer", 1);
		if (probe === "insufficient") await this.#sleep("spending_limit");
		else await this.#user().settle((probe as Reservation).id, 0);
		await this.#arm();
	}

	/** Ten minutes; a development server may shorten it for its browser tests. */
	get #idleMs(): number {
		const dev = this.env.BOTS_DEV_SEED === "1" ? Number(this.env.BOTS_DEV_COMPUTER_IDLE_MS) : Number.NaN;
		return dev > 0 ? dev : IDLE_MS;
	}

	/** The start or reconnect in progress, shared by concurrent acquisitions. */
	#starting: Promise<boolean> | undefined;

	async #ensureRunning(): Promise<boolean> {
		if (this.#state === "running") {
			if (await this.#provider.reconnect(this.#key)) return true;
			// Stored state survives a lost container or a local Worker restart; its leases do not keep a disk alive.
			await this.#settleBlock();
			this.#sql.exec("DELETE FROM leases");
			this.#set("state", "stopped");
		}
		if (!(await this.#reserveBlock())) {
			this.#set("stopped_reason", "spending_limit");
			return false;
		}
		await this.#rememberTimeZone();
		try {
			await this.#start();
			return true;
		} catch (error) {
			// Stop a partial startup before returning its unused reservation; a failed bridge must not leave paid compute.
			try {
				await this.#provider.stop(this.#key);
			} finally {
				const block = this.#get("block");
				if (block) await this.#user().settle((JSON.parse(block) as { id: string }).id, 0);
				this.#set("block", undefined);
			}
			throw error;
		}
	}

	async #reserveBlock(): Promise<boolean> {
		const reservation = await this.#user().reserve("computer", 1);
		if (reservation === "insufficient") return false;
		this.#set("block", JSON.stringify({ id: (reservation as Reservation).id, endsAt: clock() + BLOCK_MS }));
		return true;
	}

	async #settleBlock(): Promise<void> {
		const block = this.#get("block");
		if (!block) return;
		await this.#user().settle((JSON.parse(block) as { id: string }).id, 1);
		this.#set("block", undefined);
	}

	/**
	 * Wakes the paused machine with its memory when the provider keeps one; otherwise starts from the newest completed
	 * save: its snapshot when it matches, else its archive, else a fresh computer.
	 */
	async #start(fresh = false): Promise<void> {
		// `fresh`: a maintenance job just provisioned a new machine, which only needs the saved workspace put back.
		if (!fresh && this.#provider instanceof E2BComputerProvider && (await this.#provider.resume(this.#key))) {
			this.#awake();
			return;
		}
		const plan = this.#coordinator.restorePlan();
		if (!fresh && plan.kind === "snapshot") {
			try {
				await this.#provider.restoreSnapshot(this.#key, plan.handle);
				this.#awake();
				return;
			} catch {
				// An expired or broken snapshot: the archive of the same generation is the truth.
			}
		}
		if (!fresh) await this.#provider.provision(this.#key);
		const generation = plan.kind === "snapshot" ? plan.handle.generation : plan.kind === "archive" ? plan.generation : undefined;
		if (generation !== undefined) {
			const stream = await this.#user().openWorkspace(generation, this.#privateBot);
			await this.#provider.importWorkspace(this.#key, readChunks(stream));
		}
		const script = this.#get("setup_script");
		if (script && this.#provider.runSetup) {
			const result = await this.#provider.runSetup(this.#key, script);
			this.#set("setup_result", JSON.stringify({ code: result.code, output: result.output.slice(-4_000), at: clock() }));
		}
		this.#awake();
	}

	/** The computer is up; its two hours count from here. Open apps hear it, whoever woke it (a bot's run, say). */
	#awake(): void {
		this.#set("state", "running");
		this.#set("stopped_reason", undefined);
		this.#set("awake_since", String(clock()));
		this.#changed();
	}

	/** When the computer woke; one that woke before this was recorded counts from now. */
	#awakeSince(now: number): number {
		const since = this.#get("awake_since");
		if (since) return Number(since);
		this.#set("awake_since", String(now));
		return now;
	}

	/** Saves (when nothing holds the computer, or before sleep) through the coordinator. */
	async #save(job: string): Promise<void> {
		const lease = this.#coordinator.acquire(job);
		await this.#coordinator.save(lease);
	}

	async #upload(lease: Lease): Promise<void> {
		const stream = toStream(this.#provider.exportWorkspace(this.#key));
		await this.#user().saveWorkspace(lease.generation, stream, this.#privateBot);
		// The fast path for the next wake; R2 stays the source of truth.
		try {
			this.#coordinator.recordSnapshot(await this.#provider.snapshot(this.#key, lease.generation));
		} catch {
			// No snapshot: the next wake restores the archive.
		}
	}

	/**
	 * Saves, then stops the computer; open blocks are settled, leases dropped and screens closed (an open one would wake
	 * it again the next time its page is shown). A machine that pauses with its memory is not saved first: saving closes
	 * every browser, and the pause keeps everything as it is. `provider`: the provider already stopped it.
	 */
	async #sleep(reason: "idle" | "spending_limit" | "uptime" | "provider"): Promise<void> {
		if (!(this.#provider instanceof E2BComputerProvider))
			try {
				await this.#save(`sleep:${reason}`);
			} catch (error) {
				console.error("computer save before sleep", error);
			}
		await this.#provider.stop(this.#key);
		await this.#settleBlock();
		this.#sql.exec("DELETE FROM leases");
		this.#set("state", "stopped");
		this.#set("stopped_reason", reason);
		this.#set("awake_since", undefined);
		this.revokeScreens();
		this.#changed();
	}

	async #arm(): Promise<void> {
		// A stored maintenance job keeps its watchdog until it finishes; a heartbeat must not keep pushing it back.
		if (this.#get("maintenance_job")) {
			if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + JOB_WATCHDOG_MS);
			return;
		}
		if (this.#state !== "running") return this.ctx.storage.deleteAlarm();
		const leases = this.#leases();
		const block = this.#get("block");
		const times = [
			...(block ? [(JSON.parse(block) as { endsAt: number }).endsAt] : []),
			...(leases.length === 0 ? [Number(this.#get("last_active") ?? clock()) + this.#idleMs] : []),
			...leases.map((lease) => lease.expires_at),
		];
		// Due times are on the computer's clock; the alarm is set that far from now.
		await this.ctx.storage.setAlarm(Date.now() + Math.max(0, Math.min(...times) - clock()));
	}

	/** Account deletion: the computer (and its snapshots) destroyed, then its storage and alarm. */
	/** Destroys the container and its snapshots; a failure throws, so deletion stops before anything is lost. */
	/** Whether this computer ever ran: a bot's own computer switched off keeps its machine until the account goes. */
	async everUsed(): Promise<boolean> {
		return this.#get("last_active") !== undefined;
	}

	async destroyForDeletion(): Promise<void> {
		await this.#provider.destroy(this.#key);
	}

	async purge(): Promise<void> {
		this.#deleted = true;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		// This instance's memory goes too: the next request meets a fresh object over the empty storage.
		setTimeout(() => {
			try {
				this.ctx.abort("purged");
			} catch {
				// The reset is under way; its unwinding is not an error.
			}
		}, 0);
	}
	#deleted = false;

	override async alarm(): Promise<void> {
		if (this.#deleted) return;
		if (await isDeleted(this.env.DB, this.#account)) return this.purge();
		// A maintenance job runs here, awaited, so the object stays alive until it ends. The alarm set first is the
		// watchdog: should this instance be lost part-way, it runs the job again.
		const stored = this.#get("maintenance_job");
		if (stored) {
			await this.ctx.storage.setAlarm(Date.now() + JOB_WATCHDOG_MS);
			await this.#runStoredJob(JSON.parse(stored) as MaintenanceJob).catch((error: unknown) => console.error("maintenance", error instanceof Error ? (error.stack ?? error.message) : error));
			return;
		}
		const now = clock();
		this.#renewLive(now);
		this.#sql.exec("DELETE FROM leases WHERE expires_at <= ?", now);
		if (this.#state === "running") {
			const leases = this.#leases();
			const idle = leases.length === 0 && now - Number(this.#get("last_active") ?? now) >= this.#idleMs;
			// Past its two hours only work keeps the computer up: a bot run, or the user in control.
			const overtime = now - this.#awakeSince(now) >= MAX_AWAKE_MS && leases.every((lease) => lease.kind === "viewer");
			const block = this.#get("block");
			const blockEnded = !block || (JSON.parse(block) as { endsAt: number }).endsAt <= now;
			if (idle || overtime) await this.#sleep(idle ? "idle" : "uptime");
			else if (blockEnded) {
				await this.#settleBlock();
				if (!(await this.#reserveBlock())) await this.#sleep("spending_limit");
			}
		}
		if (this.#state === "running") await this.#keepAlive();
		await this.#arm();
	}

	/**
	 * Moves the provider's own deadline, which it stops the machine at however busy (E2B's sandbox timeout). A machine
	 * the provider already stopped, at that deadline or at its plan's lifetime, is put to sleep here too, so the next
	 * use wakes it instead of finding it gone.
	 */
	async #keepAlive(): Promise<void> {
		if (!this.#provider.keepAlive) return;
		try {
			if (!(await this.#provider.keepAlive(this.#key))) await this.#sleep("provider");
		} catch (error) {
			// The next alarm tries again, well before the deadline.
			console.error("computer keep-alive", error);
		}
	}

	// ─── Shells ───────────────────────────────────────────────────────────────

	/** A knightcode-env connection running as the bot's own OS user; the bot must hold a lease. */
	async openTransport(botId: string): Promise<Transport> {
		if (this.#state !== "running") throw new Error("the computer is not running");
		if (!this.#leases().some((lease) => lease.bot_id === botId)) throw new Error("the bot does not hold the computer");
		const transport = await this.#provider.transport(this.#key, await botUserFor(botId));
		// While its command channel is open (a long command, say), the bot's hold does not lapse.
		this.#liveTransports.set(botId, (this.#liveTransports.get(botId) ?? 0) + 1);
		transport.onClose(() => {
			const left = (this.#liveTransports.get(botId) ?? 1) - 1;
			if (left > 0) this.#liveTransports.set(botId, left);
			else this.#liveTransports.delete(botId);
		});
		return transport;
	}

	/** Leases held by an open screen, and bots with an open command channel: renewed while they stay open. */
	readonly #liveScreens = new Set<string>();
	readonly #liveTransports = new Map<string, number>();

	/** Renews every hold a live connection keeps, and counts them as activity. */
	#renewLive(now: number): void {
		const screens = [...this.#liveScreens];
		const bots = [...this.#liveTransports.keys()];
		if (screens.length === 0 && bots.length === 0) return;
		const expires = now + LEASE_TTL_MS;
		for (const id of screens) this.#sql.exec("UPDATE leases SET expires_at = ? WHERE id = ?", expires, id);
		for (const botId of bots) this.#sql.exec("UPDATE leases SET expires_at = ? WHERE bot_id = ? AND kind = 'run'", expires, botId);
		this.#set("last_active", String(now));
	}

	#holds(botId: string): boolean {
		return this.#state === "running" && this.#leases().some((lease) => lease.bot_id === botId);
	}

	/** Drives the bot's Chrome; the bot must hold the computer. */
	async browser(botId: string, request: BrowserRequest): Promise<BrowserResult> {
		if (!this.#holds(botId)) return { error: "The computer is not running for this bot." };
		if (!this.#provider.browser) return { error: "This computer has no browser." };
		if (request.action === "fill") return { error: "Fill logins with fillLogin." };
		// Home routing through the desktop app: the page comes over the owner's own connection.
		const routed = request.action === "navigate" ? await this.#user().homeFetch(request.url) : undefined;
		if (routed && !routed.ok) return { error: routed.error };
		const { pointer, ...result } = await this.#provider.browser(this.#key, await botUserFor(botId), request, routed);
		if (pointer && request.action === "act") await this.#pointed(botId, pointer.x, pointer.y, request.do === "click");
		return result;
	}

	/** Tells the owner's apps where the bot's pointer went, so the screen preview can draw it. */
	async #pointed(botId: string, x: number, y: number, click: boolean): Promise<void> {
		await this.#user()
			.broadcast({ kind: "cursor", botId, x, y, click })
			.catch(() => undefined);
	}

	/**
	 * Fills a login field from the vault, on the server: only into a page on the item's own origin, so a look-alike
	 * site gets nothing. The value is never returned, and the bridge masks the field.
	 */
	async fillLogin(botId: string, ref: string, itemId: string, field: string): Promise<BrowserResult> {
		if (!this.#holds(botId)) return { error: "The computer is not running for this bot." };
		if (!this.#provider.browser) return { error: "This computer has no browser." };
		const botUser = await botUserFor(botId);
		const item = (await this.#user().vaultList()).find((candidate) => candidate.id === itemId && candidate.kind === "login");
		if (!item) return { error: "No login with that id in the vault." };
		const page = await this.#provider.browser(this.#key, botUser, { action: "location" });
		if (!page.url || !originMatches(page.url, item.origin))
			return { error: `This page is not ${item.origin ?? "the login's site"}; the login was not filled.` };
		const value = loginField(await this.#user().vaultReveal(itemId, "fill"), field);
		if (value === undefined) return { error: `The login has no field "${field}". Its fields: ${(item.fields ?? []).join(", ")}.` };
		const result = await this.#provider.browser(this.#key, botUser, { action: "fill", ref, secret: value });
		if (result.error) return result;
		return { ...result, snapshot: `Filled the ${field} from the vault item "${item.name}".` };
	}

	/**
	 * Fills one card field from a payment credential the bot object holds (never stored): masked like a login, into the
	 * bot's checkout page. The value never comes back.
	 */
	async fillCard(botId: string, ref: string, value: string, label: string): Promise<BrowserResult> {
		if (!this.#holds(botId)) return { error: "The computer is not running for this bot." };
		if (!this.#provider.browser) return { error: "This computer has no browser." };
		const result = await this.#provider.browser(this.#key, await botUserFor(botId), { action: "fill", ref, secret: value });
		if (result.error) return result;
		return { ...(result.url ? { url: result.url } : {}), snapshot: `Filled the ${label}.` };
	}

	/** The bot's desktop; a screenshot identical to the bot's previous one comes back as `unchanged`. */
	async desktop(botId: string, request: DesktopRequest): Promise<DesktopResult> {
		if (!this.#holds(botId)) return { error: "The computer is not running for this bot." };
		if (!this.#provider.desktop) return { error: "This computer has no desktop." };
		const result = await this.#provider.desktop(this.#key, await botUserFor(botId), request);
		if ("x" in request && !result.error)
			await this.#pointed(botId, request.x, request.y, request.action === "click" || request.action === "double_click");
		if (!result.image || (request.action === "screenshot" && request.always)) return result;
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.image.data));
		const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
		const key = `screenshot:${botId}`;
		if (this.#get(key) === hash) return { unchanged: true };
		this.#set(key, hash);
		return result;
	}

	// ─── Screens ──────────────────────────────────────────────────────────────

	async #issueScreen(botId: string, mode: ScreenMode): Promise<CapabilityUrl> {
		const { token, grant } = await issueScreenToken(
			this.env.SESSION_SECRET,
			{ accountId: this.#account, botId, mode, ...(this.#privateBot ? { computer: this.#key } : {}) },
			clock(),
		);
		this.#sql.exec("INSERT INTO screens (nonce, bot_id) VALUES (?, ?)", grant.nonce, botId);
		const origin = this.env.APP_ORIGIN ?? "https://bots.knightcode.dev";
		return { url: `${origin}/api/computer/screen/${token}`, expiresAt: grant.expiresAt };
	}

	/** A screen URL for the owner: view, or control (exclusive input, used for takeover). */
	async screenUrl(principal: Principal, botId: string, mode: ScreenMode): Promise<CapabilityUrl> {
		if (principal.accountId !== this.#account) throw new Error("unauthorized");
		if (this.#privateBot && botId !== this.#privateBot) throw new Error("This computer belongs to another bot.");
		return this.#provider.screen(this.#key, botId, mode);
	}

	/** The grant a screen token carries, if genuine, unexpired, this account's and not revoked. */
	async checkScreen(token: string): Promise<ScreenGrant | undefined> {
		const grant = await verifyScreenToken(this.env.SESSION_SECRET, token, clock());
		// This account's, and for this computer (a bot's own computer is named in its grants).
		if (!grant || grant.accountId !== this.#account || (grant.computer ?? grant.accountId) !== this.#key) return undefined;
		const row = this.#sql.exec<{ revoked: number }>("SELECT revoked FROM screens WHERE nonce = ?", grant.nonce).toArray()[0];
		return row && row.revoked === 0 ? grant : undefined;
	}

	/** Revokes every screen URL issued for `botId` (all bots when omitted); open connections close. */
	revokeScreens(botId?: string): void {
		if (botId) this.#sql.exec("UPDATE screens SET revoked = 1 WHERE bot_id = ?", botId);
		else this.#sql.exec("UPDATE screens SET revoked = 1");
		for (const [bot, sockets] of this.#screens)
			if (!botId || bot === botId) for (const socket of sockets) socket.close(4403, "revoked");
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const screen = /^\/api\/computer\/screen\/([^/]+)(?:\/assets\/(.+))?$/.exec(url.pathname);
		if (screen) {
			if (!screen[2] && request.headers.get("upgrade")?.toLowerCase() === "websocket")
				return this.#screenSocket(request, screen[1]!);
			if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
			const grant = await this.checkScreen(screen[1]!);
			if (!grant) return screenFailure("expired");
			if (screen[2]) {
				if (!isScreenModule(screen[2])) return new Response("not found", { status: 404 });
				if (this.#state !== "running") return new Response("computer asleep", { status: 409 });
				if (!(this.#provider instanceof BridgedComputerProvider)) return new Response("no screen modules", { status: 501 });
				// Read from the computer once, then from memory: each fetch is a round trip to the computer.
				let module = this.#screenModules.get(screen[2]);
				if (!module) {
					const response = await this.#provider.bridge(`/screen/${screen[2]}`);
					if (!response.ok) return new Response("not found", { status: response.status });
					module = { body: await response.arrayBuffer(), type: response.headers.get("content-type") ?? "text/javascript; charset=utf-8" };
					this.#screenModules.set(screen[2], module);
				}
				return new Response(module.body, {
					headers: { "content-type": module.type, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
				});
			}
			return this.#screenPage(url, grant);
		}
		// A bot object's shell: only reachable from this Worker's own objects (the Worker never forwards /env).
		const shell = /^\/env\/([^/]+)$/.exec(url.pathname);
		if (shell && this.#provider instanceof BridgedComputerProvider) {
			const botId = decodeURIComponent(shell[1]!);
			if (!this.#leases().some((lease) => lease.bot_id === botId)) return new Response("no lease", { status: 409 });
			return this.#provider.bridge(`/env?user=${encodeURIComponent(await botUserFor(botId))}`, { headers: { upgrade: "websocket" } });
		}
		return new Response("not found", { status: 404 });
	}

	/** Wakes before serving the viewer; its WebSocket takes over the temporary startup hold. */
	async #screenPage(url: URL, grant: ScreenGrant): Promise<Response> {
		let leaseId: string | undefined;
		try {
			const held = await this.acquire(grant.botId, grant.mode === "control" ? "control" : "viewer");
			if ("refused" in held) return screenFailure(held.refused);
			leaseId = held.leaseId;
			await this.#user().broadcast({ kind: "computer", state: await this.clientState(), ...(this.#privateBot ? { botId: this.#privateBot } : {}) });
			return screenPage(url, grant.mode);
		} catch (error) {
			console.error("computer screen startup", error);
			return screenFailure("unavailable");
		} finally {
			if (leaseId) await this.release(leaseId);
		}
	}

	/** Proxies a screen to the bot's VNC display; a view grant's input is filtered out on the way. */
	async #screenSocket(request: Request, token: string): Promise<Response> {
		const grant = await this.checkScreen(token);
		if (!grant) return new Response("expired", { status: 403 });
		if (!this.#provider.vnc) return new Response("no screen", { status: 501 });
		const kind = grant.mode === "control" ? "control" : "viewer";
		const held = await this.acquire(grant.botId, kind);
		if ("refused" in held) return new Response(held.refused, { status: 409 });
		const vnc = await this.#provider.vnc(this.#key, await botUserFor(grant.botId)).catch(async (error: unknown) => {
			await this.release(held.leaseId);
			throw error;
		});
		if (!vnc) {
			await this.release(held.leaseId);
			return new Response("screen unavailable", { status: 502 });
		}
		vnc.accept();
		const { 0: client, 1: server } = new WebSocketPair();
		server.accept();
		// Binary frames as bytes (the runtime's default is Blob, which the relay and the filters cannot read).
		vnc.binaryType = "arraybuffer";
		server.binaryType = "arraybuffer";
		const filter = grant.mode === "view" ? new ViewOnlyFilter() : undefined;
		// A view grant (only ever the owner's) takes input while the owner holds this bot's screen, so taking and handing
		// back control flips it on one live connection instead of opening another.
		const controlled = () => (JSON.parse(this.#get("controllers") ?? "{}") as Record<string, string>)[grant.botId] === "user";
		// The owner's input while a teaching session records this bot (what reaches the computer, read from its start).
		const recorder = new InputRecorder();
		const open = this.#screens.get(grant.botId) ?? new Set<WebSocket>();
		this.#screens.set(grant.botId, open.add(server));
		// A screen holds the computer while its page is in view (the page reports it; one opening counts as in view).
		// Out of view a viewer's hold goes at once, and the user in control keeps theirs until it lapses unrenewed: long
		// enough to fetch a code from another tab, not long enough for a forgotten one to keep a paid computer awake.
		let leaseId: string | undefined = held.leaseId;
		let closed = false;
		this.#liveScreens.add(leaseId);
		const seen = async (visible: boolean) => {
			if (closed) return;
			if (!visible) {
				if (!leaseId) return;
				this.#liveScreens.delete(leaseId);
				// The owner in control on a view screen keeps the hold like a control screen does.
				if (kind === "viewer" && !controlled()) {
					const id = leaseId;
					leaseId = undefined;
					await this.release(id);
				}
				return;
			}
			if (leaseId && (await this.heartbeat(leaseId))) {
				this.#liveScreens.add(leaseId);
				return;
			}
			const again = await this.acquire(grant.botId, kind);
			if (!("leaseId" in again)) return close();
			if (closed) return this.release(again.leaseId);
			leaseId = again.leaseId;
			this.#liveScreens.add(leaseId);
		};
		// Reports run one at a time, in order.
		let reports = Promise.resolve();
		const report = (work: () => Promise<void> | void) => {
			reports = reports.then(work).catch((error: unknown) => console.error("computer screen hold", error));
		};
		vnc.addEventListener("message", (event) => {
			try {
				server.send(event.data as ArrayBuffer);
			} catch {
				// The viewer is closing; its close handler releases the hold.
			}
		});
		server.addEventListener("message", (event) => {
			const data = event.data;
			// Text frames are the page's visibility reports (noVNC sends only binary ones), never input for the computer.
			if (typeof data === "string") {
				if (data === "visible" || data === "hidden") report(() => seen(data === "visible"));
				return;
			}
			const bytes = new Uint8Array(data as ArrayBuffer);
			// A view grant's input is dropped unless the owner holds control; a message no viewer sends closes it.
			const allowed = filter ? filter.feed(bytes, controlled()) : bytes;
			if (allowed === undefined) return close();
			if (allowed.length === 0) return;
			const events = recorder.feed(allowed);
			const recording = this.#recording.get(grant.botId);
			if (recording) {
				recording.recorder = recorder;
				for (const event of events) this.#recordStep(grant.botId, recording, event);
			}
			vnc.send(allowed);
		});
		const close = () => {
			if (closed) return;
			closed = true;
			open.delete(server);
			if (leaseId) this.#liveScreens.delete(leaseId);
			vnc.close(1000, "viewer left");
			server.close(1000, "screen closed");
			// After any report still under way, which may have just taken a new hold.
			report(() => (leaseId ? this.release(leaseId) : undefined));
		};
		vnc.addEventListener("close", close);
		vnc.addEventListener("error", close);
		server.addEventListener("close", close);
		server.addEventListener("error", close);
		return new Response(null, { status: 101, webSocket: client });
	}

	// ─── Teaching ─────────────────────────────────────────────────────────────

	/** Teaching sessions in progress, per bot: steps go to the bot in order, each with a screenshot and the page. */
	readonly #recording = new Map<string, { sessionId: string; chain: Promise<void>; recorder?: InputRecorder }>();

	/** The bot's teaching session started: the owner's input on its control screen is recorded from now on. */
	startRecording(botId: string, sessionId: string): void {
		this.#recording.set(botId, { sessionId, chain: Promise.resolve() });
	}

	/** The session stopped: text typed since the last step is recorded, and every step has reached the bot. */
	async stopRecording(botId: string): Promise<void> {
		const recording = this.#recording.get(botId);
		if (!recording) return;
		for (const event of recording.recorder?.flush() ?? []) this.#recordStep(botId, recording, event);
		this.#recording.delete(botId);
		await recording.chain;
	}

	#recordStep(botId: string, recording: { sessionId: string; chain: Promise<void> }, event: Parameters<BotObject["recordStepFromComputer"]>[2]): void {
		recording.chain = recording.chain.then(async () => {
			const botUser = await botUserFor(botId);
			const shot = await this.#provider.desktop?.(this.#account, botUser, { action: "screenshot" }).catch(() => undefined);
			const page = await this.#provider.browser?.(this.#account, botUser, { action: "snapshot" }).catch(() => undefined);
			await this.env.BOT.get(this.env.BOT.idFromName(botId))
				.recordStepFromComputer(this.#account, recording.sessionId, event, shot?.image?.data, page?.snapshot)
				.catch((error: unknown) => console.error("teach step", error));
		});
	}

	/** Open screen connections per bot, so revoking closes them. */
	readonly #screens = new Map<string, Set<WebSocket>>();
	/** noVNC's modules as the computer served them (the same for every computer from one image). */
	readonly #screenModules = new Map<string, { body: ArrayBuffer; type: string }>();

	// ─── Maintenance and setup ────────────────────────────────────────────────

	/**
	 * Stop, Update, Recover or Reset, as one job that holds off new runs and reports its steps. The job is stored and the
	 * alarm runs it now (see alarm()): a promise left running after this call is not work the object stays alive for, and
	 * an Update run that way lost its save mid-stream. If the instance dies part-way anyway (a deploy, say), the alarm
	 * runs the job again; a rerun after the save does not save again.
	 */
	async maintain(principal: Principal, kind: MaintenanceKind): Promise<void> {
		if (principal.accountId !== this.#account) throw new Error("unauthorized");
		if (this.#get("maintenance_job")) return;
		const job: MaintenanceJob = { kind, running: this.#state === "running" };
		this.#set("maintenance_job", JSON.stringify(job));
		this.#set("state", "maintenance");
		await this.ctx.storage.setAlarm(Date.now());
	}

	/** The job running in this instance, shared by everyone waiting on it. */
	#job: Promise<void> | undefined;

	#runStoredJob(job: MaintenanceJob): Promise<void> {
		this.#job ??= this.#runJob(job).finally(() => {
			this.#job = undefined;
		});
		return this.#job;
	}

	async #runJob({ kind, running, saved }: MaintenanceJob): Promise<void> {
		this.#set("state", "maintenance");
		await this.#rememberTimeZone();
		const provider = this.#provider;
		try {
			await runMaintenance(kind, {
				provider,
				id: this.#key,
				running: running && !saved,
				...(kind === "update" && !running && !saved && provider instanceof E2BComputerProvider
					? {
							wake: async () => {
								const woke = await provider.resume(this.#key);
								// Nothing asleep to save: marked as past the save, so a rerun never takes the machine this job
								// builds next for one that holds unsaved work.
								if (!woke) this.#set("maintenance_job", JSON.stringify({ kind, running, saved: true } satisfies MaintenanceJob));
								return woke;
							},
						}
					: {}),
				save: async () => {
					await this.#save(`maintenance:${kind}`);
					this.#set("maintenance_job", JSON.stringify({ kind, running, saved: true } satisfies MaintenanceJob));
				},
				// Still in maintenance while the workspace goes back, so no viewer or run wakes the half-restored machine.
				restore: () => this.#start(true),
				progress: (step) => {
					this.#set("step", step);
					this.#changed();
				},
			});
		} finally {
			this.#set("step", undefined);
			this.#set("maintenance_job", undefined);
			if (kind === "stop" || this.#state === "maintenance") {
				this.#set("state", kind === "stop" ? "stopped" : running ? "running" : "stopped");
				if (kind === "stop") {
					await this.#settleBlock();
					this.#sql.exec("DELETE FROM leases");
					this.#set("stopped_reason", "stopped");
					this.#set("awake_since", undefined);
					// A screen left open would wake the stopped computer the next time its page is shown.
					this.revokeScreens();
				}
			}
			await this.#arm();
			this.#changed();
		}
	}

	/** Shows the computer's new state in the owner's open apps (a job's steps, its end, sleep). */
	#changed(): void {
		void this.clientState()
			.then((state) => this.#user().broadcast({ kind: "computer", state, ...(this.#privateBot ? { botId: this.#privateBot } : {}) }))
			.catch((error: unknown) => console.error("computer state", error));
	}

	// ─── The client's view ────────────────────────────────────────────────────

	/** The computer as the client shows it. */
	async clientState(): Promise<ProtocolComputerState> {
		const state = this.#state;
		const step = this.#get("step");
		const job = this.#get("maintenance_job");
		const controllers = JSON.parse(this.#get("controllers") ?? "{}") as Record<string, "bot" | "user">;
		const bots = new Set([...this.#leases().map((lease) => lease.bot_id), ...Object.keys(controllers)]);
		const billing = await this.#user().billing();
		const saved = this.#coordinator.latestCompleted();
		return {
			status: state === "running" ? "awake" : state === "maintenance" ? "maintenance" : this.#get("stopped_reason") === "stopped" ? "off" : "sleeping",
			...(saved ? { generation: saved.generation, ...(saved.completedAt ? { lastSavedAt: saved.completedAt } : {}) } : {}),
			screens: [...bots].map((botId) => ({ botId, controller: controllers[botId] ?? "bot" })),
			...(job ? { job: { action: (JSON.parse(job) as MaintenanceJob).kind as ProtocolComputerState["job"] extends infer J ? J extends { action: infer A } ? A : never : never, ...(step ? { step } : {}) } } : {}),
			hoursUsed: billing.computerHours.used,
			hoursIncluded: billing.computerHours.included,
		};
	}

	/** The owner takes the bot's screen (the bot pauses its desktop actions) or hands it back. */
	async setControl(botId: string, take: boolean): Promise<ProtocolComputerState> {
		const controllers = JSON.parse(this.#get("controllers") ?? "{}") as Record<string, "bot" | "user">;
		controllers[botId] = take ? "user" : "bot";
		this.#set("controllers", JSON.stringify(controllers));
		return this.clientState();
	}

	/** Starts a maintenance job from the client; its progress shows in the computer's state. */
	async startMaintenance(action: MaintenanceKind): Promise<ProtocolComputerState> {
		await this.maintain({ accountId: this.#account } as Principal, action);
		return this.clientState();
	}

	setupScript(): string {
		return this.#get("setup_script") ?? "";
	}

	/** Whether this is a bot's own computer (the API tags its state with the bot). */
	privateBot(): string | undefined {
		return this.#privateBot;
	}

	/** Types a value the owner entered into the bot's focused field, without the bot ever reading it. */
	async protectedInput(botId: string, value: string): Promise<void> {
		if (!this.#holds(botId)) throw new Error("The computer is not running for this bot.");
		if (!this.#provider.desktop) throw new Error("This computer has no desktop.");
		await this.#provider.desktop(this.#key, await botUserFor(botId), { action: "type", text: value });
	}

	/** The owner's setup script, run as root on every fresh start and after Update. */
	setSetupScript(principal: Principal, script: string): void {
		if (principal.accountId !== this.#account) throw new Error("unauthorized");
		this.#set("setup_script", script.slice(0, 100_000) || undefined);
	}
}

async function* readChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		yield value;
	}
}

/** A byte stream, the only kind RPC carries reliably (a plain one lost its end, or the connection, mid-save). */
function toStream(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
	const iterator = source[Symbol.asyncIterator]();
	return new ReadableStream({
		type: "bytes",
		async pull(controller) {
			try {
				for (;;) {
					const next = await iterator.next();
					if (next.done) return controller.close();
					// A byte stream refuses empty chunks.
					if (next.value.byteLength > 0) return controller.enqueue(next.value);
				}
			} catch (error) {
				controller.error(error);
			}
		},
	});
}
