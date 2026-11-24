// Computer screens, takeover and maintenance on Node (node-runtime.md section 11.16), against a real Postgres (skipped
// without BOTS_TEST_DATABASE_URL) and the in-memory fake provider, whose VNC server completes the handshake. From the
// Worker's computer.test.ts: the screen URL, viewer page, module and filter cases, the maintenance cases (review 3.19,
// the watchdog, a job's step, a rerun after its save, Update) and the cases a screen holds (in and out of view, the
// owner in control, Stop, two hours awake). The computer object's calls became bots-adapters' computers and screens on
// a test clock; a screen's socket is driven through its session (the browser's side is a recording client), and one
// case opens the page and socket through the server. A screen in view renews its hold every five real minutes; on the
// test clock its visibility reports renew it.
import {
	acquireComputer,
	type BotComputersConfig,
	computerAlarm,
	computerClientState,
	computerStatus,
	createScreens,
	heartbeatHold,
	releaseHold,
	revokeScreens,
	type Screens,
	setComputerControl,
	startMaintenance,
} from "@knightcode/bots-adapters";
import { FakeComputerProvider } from "@knightcode/bots-adapters/testing";
import { balance, grantCredits, unitCost } from "@knightcode/bots-core/billing";
import { setComputerMeta, ViewOnlyFilter } from "@knightcode/bots-core/computers";
import { Teaching } from "@knightcode/bots-core/skills";
import { type Fanout, openFanout, scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Sql } from "@knightcode/bots-ports";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { accountWithBot, type ApiHarness, openApiHarness } from "./support/api-harness.ts";

const MINUTE = 60_000;

describe.skipIf(!testServerUrl)("computer screens and maintenance", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let fanout: Fanout;
	let config: BotComputersConfig;
	let screens: Screens;
	let now = Date.now();
	/** One fake machine per computer, shared by the server and the test's own computers. */
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};
	/** The jobs the test's computers asked for, by key. */
	const jobs = new Map<string, Date | undefined>();

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ computerProvider: fakeOf });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 6 });
		fanout = await openFanout({ connectionString: harness.database.runtimeUrl });
		config = {
			pool,
			database: scopedDatabase(pool),
			jobs: {
				add: async (_name, _payload, options) => void jobs.set(options?.jobKey ?? "", options?.runAt),
				remove: async (key) => void jobs.delete(key),
			},
			storage: started.composition.storage,
			kek: started.composition.kek,
			provider: fakeOf,
			now: () => now,
		};
		screens = createScreens({ computers: config, secret: "screen-test-secret", origin: front, fanout });
	}, 180_000);

	beforeEach(() => {
		now = Date.now();
	});

	afterAll(async () => {
		await fanout?.close();
		await pool?.end();
		await harness?.close();
	});

	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	/** A fresh account (its id names its shared computer) with `cents` of credit. */
	const account = async (name: string, cents: number) => {
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ byBot: { [name]: "ok" } }) });
		const made = await accountWithBot(front, name);
		if (cents > 0) await inAccount(made.accountId, (sql) => grantCredits(sql, made.accountId, cents, `grant-${crypto.randomUUID()}`));
		return made;
	};
	const acquire = async (computer: string, botId: string) => {
		const result = await acquireComputer(config, computer, botId, "run");
		if (!("holdId" in result)) throw new Error(`refused: ${result.refused}`);
		return result.holdId;
	};
	const alarm = (computer: string) => computerAlarm(config, computer);
	const credits = (accountId: string) => inAccount(accountId, (sql) => balance(sql, accountId));
	const holds = async (computer: string) => (await computerStatus(config, computer)).holds;
	const tokenOf = (url: string) => url.split("/").pop()!;
	const until = (check: () => Promise<boolean> | boolean) => expect.poll(check, { timeout: 10_000 }).toBe(true);
	const setMeta = (computer: string, key: string, value: string) => inAccount(computer, (sql) => setComputerMeta(sql, computer, computer, key, value));

	/** A screen connection as the viewer page opens one (the page itself reports its visibility on it). */
	const openScreen = async (computer: string, botId: string, mode: "view" | "control") => {
		const { url } = await screens.issue(computer, botId, mode);
		const opening = await screens.open(tokenOf(url));
		if ("status" in opening) throw new Error(`the screen did not open (${opening.status})`);
		let closed = false;
		const received: Uint8Array[] = [];
		const session = opening.attach({ send: (data) => void received.push(data), close: () => void (closed = true) });
		return { session, received, closed: () => closed };
	};

	describe("screen URLs and the viewer", () => {
		it("expires screen URLs, revokes them, and never lets a view send input", async () => {
			const { accountId: computer } = await account("Screener", 0);
			const view = await screens.issue(computer, "b1", "view");
			const token = tokenOf(view.url);
			expect((await screens.check(token))?.grant).toMatchObject({ botId: "b1", mode: "view" });
			// A token changed to name another account is not genuine.
			const [payload, signature] = token.split(".");
			const forged = JSON.parse(Buffer.from(payload!, "base64url").toString()) as Record<string, unknown>;
			const other = `${Buffer.from(JSON.stringify({ ...forged, accountId: "acct-other" })).toString("base64url")}.${signature}`;
			expect(await screens.check(other)).toBeUndefined();

			now += 5 * MINUTE + 1;
			expect(await screens.check(token)).toBeUndefined();
			expect(await screens.open(token)).toEqual({ status: 403, reason: "expired" });

			const control = await screens.issue(computer, "b1", "control");
			expect((await screens.check(tokenOf(control.url)))?.grant).toMatchObject({ mode: "control" });
			await revokeScreens(config, computer, "b1");
			expect(await screens.check(tokenOf(control.url))).toBeUndefined();

			// A viewer's messages: the RFB handshake and pixel requests pass; keys, pointer and clipboard do not.
			const viewer = () => {
				const filter = new ViewOnlyFilter();
				expect(filter.feed(rfb("RFB 003.008\n"))).toHaveLength(12);
				expect(filter.feed(new Uint8Array([1, 1]))).toHaveLength(2);
				return filter;
			};
			const request = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
			expect(viewer().feed(new Uint8Array(request))).toEqual(new Uint8Array(request));
			// A pixel request split across frames passes once whole.
			const split = viewer();
			expect(split.feed(new Uint8Array(request.slice(0, 4)))).toHaveLength(0);
			expect(split.feed(new Uint8Array(request.slice(4)))).toEqual(new Uint8Array(request));
			// Input while only watching is dropped, the connection kept: a click sent just after Stop must not end the stream.
			const inputs = [
				[5, 1, 0, 10, 0, 10],
				[4, 1, 0, 0, 0, 0, 0, 65],
				[6, 0, 0, 0, 0, 0, 0, 1, 120],
			];
			for (const input of inputs) expect(viewer().feed(new Uint8Array(input))).toHaveLength(0);
			// Review 3.6: a key event riding in the same frame as a valid pixel request does not get through.
			expect(viewer().feed(new Uint8Array([...request, 4, 1, 0, 0, 0, 0, 0, 65]))).toEqual(new Uint8Array(request));
			// Nor does one hidden in the handshake's frame.
			expect(new ViewOnlyFilter().feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1, 4, 1, 0, 0, 0, 0, 0, 65]))).toHaveLength(14);
			// While the owner holds control the same connection passes input, split across frames or not.
			const controlled = viewer();
			for (const input of inputs) expect(controlled.feed(new Uint8Array(input), true)).toEqual(new Uint8Array(input));
			expect(controlled.feed(new Uint8Array([5, 1, 0]), true)).toHaveLength(0);
			expect(controlled.feed(new Uint8Array([10, 0, 10]), true)).toEqual(new Uint8Array([5, 1, 0, 10, 0, 10]));
			// A message no viewer sends still ends the connection.
			expect(viewer().feed(new Uint8Array([99, 0, 0, 0]))).toBeUndefined();
		});

		it("a noVNC view negotiates pixels without triggering forbidden clipboard or control exchanges", () => {
			const filter = new ViewOnlyFilter();
			filter.feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1]));
			// noVNC offers ExtendedClipboard even in viewOnly mode. Fence and ContinuousUpdates also require extra replies.
			const offer = new Uint8Array([2, 0, 0, 5, 0, 0, 0, 0, 0xc0, 0xa1, 0xe5, 0xce, 0xff, 0xff, 0xfe, 0xc8, 0, 0, 0, 7, 0xff, 0xff, 0xfe, 0xc7]);
			const pixels = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
			expect(filter.feed(offer.slice(0, 7))).toHaveLength(0);
			expect(filter.feed(new Uint8Array([...offer.slice(7), ...pixels]))).toEqual(new Uint8Array([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 7, ...pixels]));
			// Negotiation is narrowed, not the input policy: clipboard data still does not get through while watching.
			expect(filter.feed(new Uint8Array([6, 0, 0, 0, 0, 0, 0, 1, 120]))).toHaveLength(0);
		});

		it("opening a screen serves a viewer and wakes the computer without leaking a hold", async () => {
			const { accountId: computer } = await account("Pager", 100);
			expect((await computerClientState(config, computer)).status).toBe("sleeping");
			const view = await screens.issue(computer, "b1", "view");
			const response = await screens.page(tokenOf(view.url), new URL(view.url));
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
			expect(await response.text()).toContain(`${new URL(view.url).pathname}/assets/core/rfb-bundle.js`);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 0 });
			expect((await credits(computer)).reserved).toBe(unitCost("computer"));
		});

		it("reopening a screen restarts a lost machine instead of trusting stored running state", async () => {
			const { accountId: computer } = await account("Reopener", 100);
			const view = await screens.issue(computer, "b1", "view");
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(200);
			await fakeOf(computer).stop(computer);
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(200);
			expect(fakeOf(computer).running).toBe(true);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 0 });
			expect(await credits(computer)).toMatchObject({ spent: unitCost("computer"), reserved: unitCost("computer") });
		});

		it("a failed screen startup refunds its reservation and shows a retryable error", async () => {
			const { accountId: computer } = await account("Failer", 100);
			const view = await screens.issue(computer, "b1", "view");
			const provider = fakeOf(computer);
			const provision = provider.provision;
			provider.provision = async (id) => {
				await provision.call(provider, id);
				throw new Error("container unavailable");
			};
			try {
				const response = await screens.page(tokenOf(view.url), new URL(view.url));
				// 503, not 502: proxies in front (Cloudflare's tunnel) replace a 502 page with their own.
				expect(response.status).toBe(503);
				expect(await response.text()).toContain("Try again");
				expect((await credits(computer)).reserved).toBe(0);
				expect(provider.running).toBe(false);
				expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
			} finally {
				provider.provision = provision;
			}
		});

		it("an unfunded screen shows a spending-limit error instead of a blank frame", async () => {
			const { accountId: computer } = await account("Unfunded", 0);
			const view = await screens.issue(computer, "b1", "view");
			const response = await screens.page(tokenOf(view.url), new URL(view.url));
			expect(response.status).toBe(409);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(await response.text()).toContain("computer time");
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
		});

		it("revoked screen capabilities cannot load the viewer or its assets", async () => {
			const { accountId: computer } = await account("Revoked", 100);
			const view = await screens.issue(computer, "b1", "view");
			await revokeScreens(config, computer, "b1");
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(403);
			expect((await screens.asset(tokenOf(view.url), "core/rfb.js")).status).toBe(403);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
			expect((await credits(computer)).reserved).toBe(0);
		});

		it("screen assets cannot reach paths outside the noVNC modules", async () => {
			const { accountId: computer } = await account("Assets", 0);
			const view = await screens.issue(computer, "b1", "view");
			for (const path of ["etc/passwd", "core/%2e%2e%2f%2e%2e%2fetc/passwd.js", "core/rfb.js?file=/etc/passwd"]) {
				const response = await screens.asset(tokenOf(view.url), path);
				// Query strings cannot change the asset selected; an asleep computer must not serve modules either.
				expect([404, 409]).toContain(response.status);
			}
			expect((await credits(computer)).reserved).toBe(0);
		});

		it("serves the screen through the server: the route's URL, the viewer page, and the socket's VNC handshake", async () => {
			const { accountId: computer, client, bot } = await account("Wired", 100);
			const issued = await client.post("/api/computer/screen", { botId: bot.id, mode: "view" });
			expect(issued.status).toBe(200);
			const issuedUrl = ((await issued.json()) as { url: string }).url;
			// The URL points at the site (APP_ORIGIN); the test reaches the same path on the server itself.
			expect(issuedUrl.startsWith(`${harness.origin}/api/computer/screen/`)).toBe(true);
			const url = `${front}${new URL(issuedUrl).pathname}`;
			const page = await fetch(url);
			expect(page.status).toBe(200);
			expect(await page.text()).toContain("rfb-bundle.js");
			const socket = new WebSocket(url.replace(/^http/, "ws"));
			const greeting = await new Promise<string>((resolve, reject) => {
				socket.on("message", (data) => resolve(Buffer.from(data as Buffer).toString()));
				socket.on("error", reject);
			});
			expect(greeting).toBe("RFB 003.008\n");
			expect(fakeOf(computer).calls.some((call) => call.startsWith(`vnc:${computer}:`))).toBe(true);
			socket.close();
			// The socket's hold goes with it.
			await until(async () => (await holds(computer)) === 0);
			// A revoked URL's socket is refused before the upgrade.
			await revokeScreens(config, computer);
			const refused = new WebSocket(url.replace(/^http/, "ws"));
			const status = await new Promise<number>((resolve) => refused.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0)));
			expect(status).toBe(403);
		}, 30_000);
	});

	describe("maintenance", () => {
		it("review 3.19: a maintenance job a lost process left part-way is finished by the alarm, not left stuck", async () => {
			const { accountId: computer } = await account("Stuck", 1_000);
			// What a lost process mid-job leaves behind: the job stored, the computer in maintenance.
			await setMeta(computer, "state", "maintenance");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "stop", running: false }));
			expect(await acquireComputer(config, computer, "b1", "run")).toEqual({ refused: "maintenance" });
			await alarm(computer);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
			expect(await acquireComputer(config, computer, "b1", "run")).toMatchObject({ holdId: expect.any(String) });
		});

		it("a stored job is due at once: a heartbeat or a released hold never postpones it", async () => {
			const { accountId: computer } = await account("Watchdog", 1_000);
			const first = await acquire(computer, "b1");
			const second = await acquire(computer, "b2");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: true }));
			await heartbeatHold(config, computer, first);
			await releaseHold(config, computer, second);
			expect(jobs.get(`computer-alarm:${computer}`)?.getTime()).toBe(now);
		});

		it("a running job reports its step, and no step before the first", async () => {
			const { accountId: computer } = await account("Stepper", 1_000);
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: false }));
			expect((await computerClientState(config, computer)).job).toEqual({ action: "update" });
			await setMeta(computer, "step", "Rebuilding on the current image");
			expect((await computerClientState(config, computer)).job).toEqual({ action: "update", step: "Rebuilding on the current image" });
		});

		it("a maintenance job rerun after its save rebuilds without saving again, so a fresh machine never replaces the save", async () => {
			const { accountId: computer } = await account("Rerun", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			fake.calls.length = 0;
			// What a process lost after the save leaves behind: the job stored as saved.
			await setMeta(computer, "state", "maintenance");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: true, saved: true }));
			await alarm(computer);
			expect(fake.calls).toContain(`destroy:${computer}`);
			expect(fake.calls).not.toContain(`export:${computer}`);
			expect((await computerStatus(config, computer)).state).toBe("running");
		});

		it("Update rebuilds the computer once on the current image and puts the saved workspace back", async () => {
			const { accountId: computer } = await account("Updater", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			fake.calls.length = 0;
			expect((await startMaintenance(config, computer, "update")).status).toBe("maintenance");
			// The job runs at once on the computer's timer.
			expect(jobs.get(`computer-alarm:${computer}`)?.getTime()).toBe(now);
			await alarm(computer);
			const rebuilt = fake.calls.slice(fake.calls.indexOf(`destroy:${computer}`));
			// One new machine, filled from the save; not the old machine's snapshot, nor a second machine.
			expect(rebuilt.filter((call) => call.startsWith("provision")).length).toBe(1);
			expect(rebuilt).toContain(`import:${computer}`);
			expect(rebuilt.some((call) => call.startsWith("restore-snapshot"))).toBe(false);
			expect((await computerStatus(config, computer)).state).toBe("running");
			expect((await computerClientState(config, computer)).job).toBeUndefined();
		});

		it("Update of a sleeping computer leaves the rebuilt machine asleep", async () => {
			const { accountId: computer } = await account("Sleeper", 1_000);
			await releaseHold(config, computer, await acquire(computer, "b1"));
			now += 10 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			await startMaintenance(config, computer, "update");
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
		});

		it("runs from the route: one job at a time, shown as the computer's state", async () => {
			const { client } = await account("Routed", 1_000);
			const started = await client.post("/api/computer/maintenance", { action: "reset" });
			expect(started.status).toBe(200);
			expect(await started.json()).toMatchObject({ status: "maintenance", job: { action: "reset" } });
			const again = await client.post("/api/computer/maintenance", { action: "stop" });
			expect(await again.json()).toMatchObject({ job: { action: "reset" } });
		});
	});

	describe("awake only while used", () => {
		it("a screen out of sight stops holding the computer, which sleeps ten idle minutes later and closes the screen", async () => {
			const { accountId: computer } = await account("Hidden", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			expect(await holds(computer)).toBe(1);
			screen.session.message("hidden");
			await until(async () => (await holds(computer)) === 0);
			expect(screen.closed()).toBe(false);
			now += 10 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			// A screen left open on an asleep computer could otherwise wake it the next time its tab is shown.
			await until(() => screen.closed());
		});

		it("a screen back in view holds the computer again, and keeps it awake while it stays in view", async () => {
			const { accountId: computer } = await account("Shown", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			screen.session.message("hidden");
			await until(async () => (await holds(computer)) === 0);
			screen.session.message("visible");
			await until(async () => (await holds(computer)) === 1);
			for (let minute = 0; minute < 30; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			screen.session.closed();
		});

		it("the owner in control keeps the computer while the tab is hidden, until the hold's time runs out", async () => {
			const { accountId: computer } = await account("Controller", 1_000);
			const screen = await openScreen(computer, "b1", "control");
			screen.session.message("hidden");
			// Nothing to observe yet (the hold stays); give the report time to arrive before the alarms below.
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(await holds(computer)).toBe(1);
			for (let minute = 0; minute < 10; minute += 5) {
				now += 5 * MINUTE;
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			// Fifteen minutes on, the hold lapses unrenewed, and nothing has used the computer since.
			now += 5 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
		});

		it("a view passes input only while the owner holds control, on the same connection", async () => {
			const { accountId: computer } = await account("Taker", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			const fake = fakeOf(computer);
			screen.session.message(rfb("RFB 003.008\n"));
			screen.session.message(new Uint8Array([1]));
			screen.session.message(new Uint8Array([1]));
			const click = new Uint8Array([5, 1, 0, 10, 0, 10]);
			fake.vncReceived.length = 0;
			screen.session.message(click);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(fake.vncReceived).toHaveLength(0);
			// The owner takes the screen (the route's work); the open screen hears it.
			await setComputerControl(config, computer, "b1", true);
			await until(() => {
				screen.session.message(click);
				return fake.vncReceived.length > 0;
			});
			screen.session.closed();
		});

		it("Stop closes open screens, so one shown again cannot wake the computer the owner stopped", async () => {
			const { accountId: computer } = await account("Stopper", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			await startMaintenance(config, computer, "stop");
			await alarm(computer);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
			await until(() => screen.closed());
			expect(await computerClientState(config, computer)).toMatchObject({ status: "off" });
		});

		it("after two hours awake, a screen in view no longer keeps the computer up", async () => {
			const { accountId: computer } = await account("Watcher", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute < 120; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			now += 5 * MINUTE;
			await renewInView(computer, screen);
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "uptime", holds: 0 });
		});

		it("the owner in control keeps the computer past two hours", async () => {
			const { accountId: computer } = await account("Keeper", 1_000);
			const screen = await openScreen(computer, "b1", "control");
			for (let minute = 5; minute <= 125; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			screen.session.closed();
		});

		it("a computer woken again after its two hours ran out gets two new hours", async () => {
			const { accountId: computer } = await account("Again", 1_000);
			const first = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute <= 120; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, first);
				await alarm(computer);
			}
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "uptime" });
			const second = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute <= 60; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, second);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			second.session.closed();
		}, 60_000);
	});

	describe("teaching by showing", () => {
		it("records the owner's demonstration on the control screen, drafts a skill from it, and forgets it once saved", async () => {
			const { client, accountId: computer, bot } = await account("Teacher", 1_000);
			const screen = await openScreen(computer, bot.id, "control");
			const started = await client.post(`/api/bots/${bot.id}/teach`, { goal: "open this week's report" });
			const { sessionId } = (await started.json()) as { sessionId: string };
			// As noVNC sends them: the handshake, a click (press and release), then "Q3" typed with no step after it.
			const send = (bytes: number[]) => screen.session.message(new Uint8Array(bytes));
			send([...rfb("RFB 003.008\n")]);
			send([1]);
			send([1]);
			send([5, 1, 0, 20, 0, 30, 5, 0, 0, 20, 0, 30]);
			for (const char of "Q3") send([4, 1, 0, 0, 0, 0, 0, char.charCodeAt(0)]);
			const recorded = async () =>
				(
					await harness.database.query<{ steps: number; typing: string }>(
						"SELECT (SELECT COUNT(*)::int FROM teach_steps WHERE session_id = $1) AS steps, typing FROM teach_sessions WHERE id = $1",
						[sessionId],
					)
				).rows[0];
			await expect.poll(recorded, { timeout: 10_000 }).toEqual({ steps: 1, typing: "Q3" });

			await harness.script(['{"name": "Open the report", "description": "weekly", "content": "1. Click Reports"}']);
			const stopped = await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {});
			expect(await stopped.json()).toEqual({ name: "Open the report", description: "weekly", content: "1. Click Reports" });
			// The steps the model drafted from: the click, then the typed text the screen kept until the stop.
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] };
			const asked = requests.findLast((request) => request.user.includes("open this week's report"))!.user;
			expect(asked).toContain("click at 20,30");
			expect(asked).toContain('type "Q3"');
			screen.session.closed();

			// The draft is a card in the chat; saving it deletes the recording.
			const card = (await harness.database.query<{ id: string }>("SELECT id FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'skill-draft'", [bot.id])).rows[0]!;
			expect((await client.post(`/api/bots/${bot.id}/entries/${card.id}/save-skill`, { name: "Open the report", description: "weekly", content: "1. Click Reports" })).status).toBe(200);
			expect((await harness.database.query("SELECT 1 FROM teach_sessions WHERE bot_id = $1", [bot.id])).rowCount).toBe(0);
		}, 60_000);

		it("a stop right after the owner's last input still drafts from every step they showed", async () => {
			const { client, accountId: computer, bot } = await account("Quick Teacher", 1_000);
			const screen = await openScreen(computer, bot.id, "control");
			const { sessionId } = (await (await client.post(`/api/bots/${bot.id}/teach`, { goal: "export the list" })).json()) as { sessionId: string };
			const send = (bytes: number[]) => screen.session.message(new Uint8Array(bytes));
			send([...rfb("RFB 003.008\n")]);
			send([1]);
			send([1]);
			send([5, 1, 1, 44, 0, 80, 5, 0, 1, 44, 0, 80]);
			for (const char of "Q3") send([4, 1, 0, 0, 0, 0, 0, char.charCodeAt(0)]);
			send([4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
			// Stopped at once: the steps still being recorded are part of the draft.
			await harness.script(['{"name": "Export", "description": "weekly", "content": "1. Export"}']);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {})).status).toBe(200);
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] };
			const asked = requests.findLast((request) => request.user.includes("export the list"))!.user;
			expect(asked).toContain("click at 300,80");
			expect(asked).toContain('type "Q3"');
			expect(asked).toContain("press Enter");
			screen.session.closed();
		}, 60_000);

		it("never stores protected input, and a discarded recording is gone without a draft", async () => {
			const { client, accountId, bot } = await account("Shower", 0);
			const { sessionId } = (await (await client.post(`/api/bots/${bot.id}/teach`, { goal: "sign in" })).json()) as { sessionId: string };
			const kept = await inAccount(accountId, (sql) =>
				new Teaching(sql, accountId, bot.id).recordStep(sessionId, { kind: "protected-input", target: "Password", value: "hunter2" } as never),
			);
			expect(kept).toBe(false);
			expect((await harness.database.query("SELECT 1 FROM teach_steps WHERE session_id = $1", [sessionId])).rowCount).toBe(0);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/discard`, {})).status).toBe(200);
			expect((await harness.database.query("SELECT 1 FROM teach_sessions WHERE id = $1", [sessionId])).rowCount).toBe(0);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {})).status).toBe(404);
		}, 60_000);
	});

	/** The page in view, five minutes on: its report renews the hold, as the screen's own timer does in real time. */
	async function renewInView(computer: string, screen: Awaited<ReturnType<typeof openScreen>>) {
		if (screen.closed()) return;
		screen.session.message("visible");
		await until(async () => {
			const { rows } = await inAccount(computer, (sql) =>
				sql.query<{ expires: string | null }>("SELECT max(expires_at) AS expires FROM computer_holds WHERE computer = $1", [computer]),
			);
			return Number(rows[0]?.expires ?? 0) >= now + 10 * MINUTE;
		});
	}
});

function rfb(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}
