// A bot's screen in the owner's browser (spec section 7): a short-lived, revocable capability URL that serves the noVNC
// viewer, its modules, and a WebSocket proxied to the bot's VNC display. The screen holds the computer while its page is
// in view (the page reports it); a view grant's input is dropped unless the owner holds control. Revoking, sleeping,
// Stop and a control change reach every open screen through the fanout topic `computer:<name>`, in whichever process
// serves it. Copied from the Worker's ComputerObject (#issueScreen, checkScreen, revokeScreens, #screenPage,
// #screenSocket and the screen modules); its edges changed: a grant's nonce is a `computer_screens` row, holds are the
// computers' (bots-adapters' computers.ts), and a visible screen renews its own hold (the Worker's alarm did; on Node
// the alarm runs in another process). While the bot is being taught, the owner's input is recorded as teaching
// steps (teaching.ts).
import {
	botUserFor,
	type CapabilityUrl,
	computerMeta,
	computerName,
	computerState,
	InputRecorder,
	isScreenModule,
	issueScreenToken,
	parseComputerName,
	type ScreenGrant,
	type ScreenMode,
	screenFailure,
	screenPage,
	verifyScreenToken,
	ViewOnlyFilter,
	type VncChannel,
} from "@knightcode/bots-core/computers";
import type { Fanout } from "@knightcode/bots-db";
import {
	acquireComputer,
	type BotComputersConfig,
	computerClock,
	CONTROL_CHECK_IN_MS,
	controlCheckIn,
	computerTopic,
	heartbeatHold,
	releaseHold,
} from "./computers.ts";
import { noteTeachingWork, recordTeaching } from "./teaching.ts";

/** What the screens run on: the computers, the signing secret and site for their URLs, and the process's fanout. */
export interface ScreensConfig {
	computers: BotComputersConfig;
	secret: string;
	/** The site the URLs point at (APP_ORIGIN). */
	origin: string;
	fanout: Pick<Fanout, "subscribe" | "onReconnect">;
}

/** The browser's side of an open screen: bytes to it, and closing it. */
export interface ScreenClient {
	send(data: Uint8Array): void;
	close(code: number, reason: string): void;
}

/** An open screen as the socket server drives it. */
export interface ScreenSession {
	/** A frame from the browser: its visibility reports (text) or the viewer's RFB bytes. */
	message(data: string | Uint8Array): void;
	closed(): void;
}

/** A screen's WebSocket before the upgrade: refused with a status, or ready to attach to the upgraded socket. */
export type ScreenOpening = { status: number; reason: string } | { attach(client: ScreenClient): ScreenSession };

/** The screens of one process. */
export interface Screens {
	/** A screen URL for the owner: view, or control (exclusive input, used for takeover). */
	issue(computer: string, botId: string, mode: ScreenMode): Promise<CapabilityUrl>;
	/** The grant a token carries, if genuine, unexpired and not revoked, with the computer it is for. */
	check(token: string): Promise<{ grant: ScreenGrant; computer: string } | undefined>;
	/** The viewer page: it wakes the computer first, so a failed start shows a readable error instead of a blank frame. */
	page(token: string, url: URL): Promise<Response>;
	/** One of noVNC's modules, behind the same capability. */
	asset(token: string, path: string): Promise<Response>;
	/** Checks a screen's WebSocket and takes its hold before the upgrade. */
	open(token: string): Promise<ScreenOpening>;
}

/** How often a screen in view renews its hold: well inside the hold's fifteen minutes. */
const RENEW_MS = 5 * 60_000;

/** The screens of this process. */
export function createScreens(config: ScreensConfig): Screens {
	const { computers } = config;
	// noVNC's modules as a computer served them: the same for every computer from one image.
	const modules = new Map<string, { body: ArrayBuffer; type: string }>();
	const check: Screens["check"] = async (token) => {
		const grant = await verifyScreenToken(config.secret, token, computerClock(computers));
		if (!grant) return undefined;
		// This account's, and for this computer (a bot's own computer is named in its grants).
		const computer = grant.computer ?? computerName(grant.accountId);
		return (await revoked(computers, grant, computer)) ? undefined : { grant, computer };
	};
	return {
		check,
		issue: async (computer, botId, mode) => {
			const { accountId, botId: privateBot } = parseComputerName(computer);
			if (privateBot && botId !== privateBot) throw new Error("This computer belongs to another bot.");
			const { token, grant } = await issueScreenToken(
				config.secret,
				{ accountId, botId, mode, ...(privateBot ? { computer } : {}) },
				computerClock(computers),
			);
			await computers.database.account(accountId, (sql) =>
				sql.query("INSERT INTO computer_screens (nonce, account_id, computer, bot_id) VALUES ($1, $2, $3, $4)", [
					grant.nonce,
					accountId,
					computer,
					botId,
				]),
			);
			return { url: `${config.origin}/api/computer/screen/${token}`, expiresAt: grant.expiresAt };
		},
		page: async (token, url) => {
			const checked = await check(token);
			if (!checked) return screenFailure("expired");
			const { grant, computer } = checked;
			let holdId: string | undefined;
			try {
				const held = await acquireComputer(computers, computer, grant.botId, holdKind(grant.mode));
				if ("refused" in held) return screenFailure(held.refused);
				holdId = held.holdId;
				return screenPage(url, grant.mode);
			} catch (error) {
				console.error("computer screen startup", error);
				return screenFailure("unavailable");
			} finally {
				// The page's WebSocket takes its own hold; this one only woke the computer.
				if (holdId) await releaseHold(computers, computer, holdId);
			}
		},
		asset: async (token, path) => {
			const checked = await check(token);
			if (!checked) return screenFailure("expired");
			if (!isScreenModule(path)) return new Response("not found", { status: 404 });
			const { computer } = checked;
			const { accountId } = parseComputerName(computer);
			if ((await computers.database.account(accountId, (sql) => computerState(sql, computer))) !== "running")
				return new Response("computer asleep", { status: 409 });
			const provider = computers.provider(computer);
			if (!provider.screenModule) return new Response("no screen modules", { status: 501 });
			// Read from the computer once, then from memory: each fetch is a round trip to the computer.
			let module = modules.get(path);
			if (!module) {
				module = await provider.screenModule(computer, path);
				if (!module) return new Response("not found", { status: 404 });
				modules.set(path, module);
			}
			return new Response(module.body, {
				headers: {
					"content-type": module.type,
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"x-content-type-options": "nosniff",
				},
			});
		},
		open: (token) => openScreen(config, check, token),
	};
}

const holdKind = (mode: ScreenMode) => (mode === "control" ? "control" : "viewer");

/** Whether the grant was revoked (or never issued for this computer). An open screen outlives its URL's five minutes. */
async function revoked(computers: BotComputersConfig, grant: ScreenGrant, computer: string): Promise<boolean> {
	const { rows } = await computers.database.account(grant.accountId, (sql) =>
		sql.query<{ revoked: boolean }>("SELECT revoked FROM computer_screens WHERE nonce = $1 AND computer = $2", [
			grant.nonce,
			computer,
		]),
	);
	return !rows[0] || rows[0].revoked;
}

async function openScreen(config: ScreensConfig, check: Screens["check"], token: string): Promise<ScreenOpening> {
	const { computers } = config;
	const checked = await check(token);
	if (!checked) return { status: 403, reason: "expired" };
	const { grant, computer } = checked;
	const provider = computers.provider(computer);
	if (!provider.vnc) return { status: 501, reason: "no screen" };
	const kind = holdKind(grant.mode);
	const held = await acquireComputer(computers, computer, grant.botId, kind);
	if ("refused" in held) return { status: 409, reason: held.refused };
	const vnc = await provider.vnc(computer, await botUserFor(grant.botId)).catch(async (error: unknown) => {
		await releaseHold(computers, computer, held.holdId);
		throw error;
	});
	if (!vnc) {
		await releaseHold(computers, computer, held.holdId);
		return { status: 502, reason: "screen unavailable" };
	}
	// Who holds the screen now, so input sent the moment the screen opens is not dropped as a viewer's.
	const { accountId } = parseComputerName(computer);
	const controllers = JSON.parse(
		(await computers.database.account(accountId, (sql) => computerMeta(sql, computer, "controllers"))) ?? "{}",
	) as Record<string, string>;
	const controlled = controllers[grant.botId] === "user";
	return { attach: (client) => attachScreen(config, grant, computer, held.holdId, vnc, client, controlled) };
}

/** The open screen: VNC bytes both ways, its hold kept while in view, closed when its grant or computer goes. */
function attachScreen(
	config: ScreensConfig,
	grant: ScreenGrant,
	computer: string,
	firstHold: string,
	vnc: VncChannel,
	client: ScreenClient,
	controlledAtOpen = false,
): ScreenSession {
	const { computers } = config;
	const { accountId } = parseComputerName(computer);
	const kind = holdKind(grant.mode);
	const filter = grant.mode === "view" ? new ViewOnlyFilter() : undefined;
	// A view grant (only ever the owner's) takes input while the owner holds this bot's screen, so taking and handing
	// back control flips it on one live connection instead of opening another. Re-read when the computer signals.
	let controlled = controlledAtOpen;
	let holdId: string | undefined = firstHold;
	let visible = true;
	let closed = false;
	// The owner's input as teaching steps (what reaches the computer, read from its start), recorded in order.
	const recorder = new InputRecorder();
	let typed = "";
	let teaching = Promise.resolve();
	// Reports and re-checks run one at a time, in order.
	let reports = Promise.resolve();
	const report = (work: () => Promise<void> | void) => {
		reports = reports.then(work).catch((error: unknown) => console.error("computer screen hold", error));
	};
	const close = () => {
		if (closed) return;
		closed = true;
		unsubscribe();
		stopReconnects();
		clearInterval(renewal);
		clearInterval(checkIns);
		vnc.close();
		client.close(1000, "screen closed");
		// After any report still under way, which may have just taken a new hold.
		report(() => (holdId ? releaseHold(computers, computer, holdId) : undefined));
	};
	const recheck = async () => {
		if (closed) return;
		const running = await computers.database.account(
			accountId,
			async (sql) => (await computerState(sql, computer)) === "running",
		);
		if (!running || (await revoked(computers, grant, computer))) return close();
		const controllers = JSON.parse(
			(await computers.database.account(accountId, (sql) => computerMeta(sql, computer, "controllers"))) ?? "{}",
		) as Record<string, string>;
		controlled = controllers[grant.botId] === "user";
	};
	// Out of view a viewer's hold goes at once, and the owner in control keeps theirs until it lapses unrenewed: long
	// enough to fetch a code from another tab, not long enough for a forgotten one to keep a paid computer awake.
	const seen = async (shown: boolean) => {
		if (closed) return;
		visible = shown;
		if (!shown) {
			if (holdId && kind === "viewer" && !controlled) {
				const id = holdId;
				holdId = undefined;
				await releaseHold(computers, computer, id);
			}
			return;
		}
		if (holdId && (await heartbeatHold(computers, computer, holdId))) return;
		const again = await acquireComputer(computers, computer, grant.botId, kind);
		if (!("holdId" in again)) return close();
		if (closed) return releaseHold(computers, computer, again.holdId);
		holdId = again.holdId;
	};
	const unsubscribe = config.fanout.subscribe(computerTopic(computer), () => report(recheck));
	const stopReconnects = config.fanout.onReconnect(() => report(recheck));
	const renewal = setInterval(
		() =>
			report(async () => {
				if (visible && holdId) await heartbeatHold(computers, computer, holdId);
			}),
		RENEW_MS,
	);
	// The owner in control, with this screen in view: they are still on it, so the bot keeps waiting.
	const checkIn = () =>
		report(async () => {
			if (visible && controlled) await controlCheckIn(computers, computer, grant.botId);
		});
	const checkIns = setInterval(checkIn, CONTROL_CHECK_IN_MS);
	report(recheck);
	vnc.onMessage((data) => {
		if (!closed) client.send(data);
	});
	vnc.onClose(close);
	return {
		message: (data) => {
			if (closed) return;
			// Text frames are the page's visibility reports (noVNC sends only binary ones), never input for the computer.
			if (typeof data === "string") {
				if (data === "visible" || data === "hidden") {
					report(() => seen(data === "visible"));
					if (data === "visible") checkIn();
				}
				return;
			}
			// A view grant's input is dropped unless the owner holds control; a message no viewer sends closes it.
			const allowed = filter ? filter.feed(data, controlled) : data;
			if (allowed === undefined) return close();
			if (allowed.length === 0) return;
			const events = recorder.feed(allowed);
			if (events.length > 0 || recorder.typing !== typed) {
				const typing = (typed = recorder.typing);
				// ponytail: a control screen's keystroke looks up the bot's session; cache it if screens get busy.
				teaching = teaching
					.then(() => recordTeaching(computers, computer, grant.botId, events, typing))
					.catch((error: unknown) => console.error("teaching step", error));
				noteTeachingWork(grant.botId, teaching);
			}
			vnc.send(allowed);
		},
		closed: close,
	};
}
