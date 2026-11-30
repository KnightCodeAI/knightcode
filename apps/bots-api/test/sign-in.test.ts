// Signing in: email codes (throttled, every guess counted), sockets from the desktop app's origin, and a personal
// install's closed sign-ups.
import type { OutgoingMail } from "@knightcode/bots-ports";
import { testServerUrl } from "@knightcode/bots-db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type ApiHarness, browser, linkGitHub, openApiHarness, signInWithGitHub } from "./support/api-harness.ts";

const json = async <T>(response: Response) => (await response.json()) as T;

const OWNER = "owner@example.com";

describe.skipIf(!testServerUrl)("sign-in", () => {
	let harness: ApiHarness;
	let open = "";
	let closed = "";
	const mail: OutgoingMail[] = [];
	const codeFor = (address: string) => /(\d{6})/.exec(mail.filter((sent) => sent.to === address).at(-1)!.text)![1]!;

	beforeAll(async () => {
		harness = await openApiHarness();
		const channels = { mail: { send: async (message: OutgoingMail) => void mail.push(message) } };
		open = (await harness.start({ channels })).base;
		closed = (await harness.start({ channels, signups: { open: false, ownerEmail: OWNER } })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	it("throttles email codes and counts every guess, even concurrent ones", async () => {
		const client = browser(open);
		const address = `${crypto.randomUUID()}@example.com`;
		expect((await client.post("/auth/email", { email: address })).status).toBe(200);
		expect((await client.post("/auth/email", { email: address })).status).toBe(429);
		const code = codeFor(address);
		const wrong = code === "000000" ? "111111" : "000000";
		// Six concurrent wrong guesses use up the five tries; the right code no longer works.
		const guesses = await Promise.all(Array.from({ length: 6 }, () => client.post("/auth/email/verify", { email: address, code: wrong })));
		expect(guesses.map((guess) => guess.status)).toEqual(Array(6).fill(401));
		expect((await client.post("/auth/email/verify", { email: address, code })).status).toBe(401);
		const { rows } = await harness.database.query<{ attempts: number }>("SELECT attempts FROM email_codes WHERE email = $1", [address]);
		expect(rows[0]?.attempts).toBe(5);
	});

	it("lists the account's signed-in devices and signs out one, or every other, but never this one", async () => {
		type Device = { id: string; name: string; current: boolean };
		const address = `${crypto.randomUUID()}@example.com`;
		const signIn = async () => {
			const client = browser(open);
			expect((await client.post("/auth/email", { email: address })).status).toBe(200);
			expect((await client.post("/auth/email/verify", { email: address, code: codeFor(address) })).status).toBe(200);
			return client;
		};
		const laptop = await signIn();
		await harness.database.query("DELETE FROM email_codes WHERE email = $1", [address]);
		const phone = await signIn();
		await harness.database.query("DELETE FROM email_codes WHERE email = $1", [address]);
		const tablet = await signIn();
		const devices = async (client: ReturnType<typeof browser>) => (await json<{ devices: Device[] }>(await client.get("/api/account/devices"))).devices;
		const seen = await devices(laptop);
		expect(seen).toHaveLength(3);
		expect(seen.filter((device) => device.current)).toHaveLength(1);
		const mine = seen.find((device) => device.current)!;
		// This one is signed out with Sign out, not from the list.
		expect((await laptop.delete(`/api/account/devices/${mine.id}`)).status).toBe(404);
		const phoneId = (await devices(phone)).find((device) => device.current)!.id;
		expect((await laptop.delete(`/api/account/devices/${phoneId}`)).status).toBe(200);
		expect((await phone.get("/api/account")).status).toBe(401);
		expect(await devices(laptop)).toHaveLength(2);
		expect(await json<{ signedOut: number }>(await laptop.post("/api/account/devices/sign-out-others", {}))).toEqual({ signedOut: 1 });
		expect((await tablet.get("/api/account")).status).toBe(401);
		expect((await laptop.get("/api/account")).status).toBe(200);
		const log = (await json<{ events: { text: string }[] }>(await laptop.get("/api/security-events"))).events.map((event) => event.text);
		expect(log).toContain("Signed out 1 other device");
		expect(log.some((text) => text.startsWith("Signed out "))).toBe(true);
	});

	it("accepts the desktop app's sockets from its origin, and still refuses another site's cookie changes", async () => {
		const socket = new WebSocket(`${open.replace(/^http/, "ws")}/api/bots/b-desktop/socket`, { headers: { origin: "app://knightcode" } });
		await new Promise((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		socket.close();
		const forged = await fetch(`${open}/api/vault`, { method: "POST", headers: { origin: "https://evil.example" } });
		expect(forged.status).toBe(403);
	});

	it("with sign-ups closed, makes an account only for the owner and lets existing accounts in", async () => {
		const accounts = async () => Number((await harness.database.query<{ n: string }>("SELECT count(*) AS n FROM accounts")).rows[0]!.n);
		const before = await accounts();

		// A stranger is sent no code, and their GitHub sign-in makes no account.
		const stranger = `${crypto.randomUUID()}@example.com`;
		const refused = await browser(closed).post("/auth/email", { email: stranger });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ error: "signups_closed" });
		expect(mail.some((sent) => sent.to === stranger)).toBe(false);
		expect(await signInWithGitHub(browser(closed))).toBe("/signin?error=signups_closed");
		expect(await accounts()).toBe(before);

		// The owner's address makes the one account.
		const owner = browser(closed);
		expect((await owner.post("/auth/email", { email: OWNER })).status).toBe(200);
		expect((await owner.post("/auth/email/verify", { email: OWNER, code: codeFor(OWNER) })).status).toBe(200);
		expect(await accounts()).toBe(before + 1);

		// Accounts made while sign-ups were open still sign in, by code and with GitHub, and no new one is made.
		const member = `${crypto.randomUUID()}@example.com`;
		const made = await json<{ accountId: string }>(await browser(open).post("/__dev/session", { email: member }));
		expect(await signInWithGitHub(browser(open))).toBe("/handle?next=%2F");
		const returning = browser(closed);
		expect((await returning.post("/auth/email", { email: member })).status).toBe(200);
		expect((await returning.post("/auth/email/verify", { email: member, code: codeFor(member) })).status).toBe(200);
		expect((await json<{ id: string }>(await returning.get("/api/account"))).id).toBe(made.accountId);
		expect(await signInWithGitHub(browser(closed))).toBe("/handle?next=%2F");
		expect(await accounts()).toBe(before + 3);
	});

	it("links a GitHub sign-in to the signed-in account from settings, whatever its email, and never moves one", async () => {
		// The emulator has one GitHub user: start with it opening no account.
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		const owner = browser(open);
		const { accountId } = await json<{ accountId: string }>(await owner.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` }));
		const methods = async (client: ReturnType<typeof browser>) =>
			(await json<{ methods: { kind: string }[] }>(await client.get("/api/account/sign-in"))).methods.map((method) => method.kind);
		expect(await methods(owner)).not.toContain("github");
		// Linked from settings, the owner lands back there, still signed in to their account, which now has GitHub.
		expect(await linkGitHub(owner)).toBe("/settings/account");
		expect((await json<{ id: string }>(await owner.get("/api/account"))).id).toBe(accountId);
		expect(await methods(owner)).toContain("github");
		const events = (await json<{ events: { text: string }[] }>(await owner.get("/api/security-events"))).events.map((event) => event.text);
		expect(events).toContain("Linked GitHub sign-in to your account");
		// Signing in with GitHub now opens that account, though the GitHub email is not the account's.
		const later = browser(open);
		expect(await signInWithGitHub(later)).toBe("/handle?next=%2F");
		expect((await json<{ id: string }>(await later.get("/api/account"))).id).toBe(accountId);
		// Another account cannot take it.
		const other = browser(open);
		await other.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` });
		expect(await linkGitHub(other)).toBe("/settings/account?link_error=elsewhere&link=github");
		expect(await methods(other)).not.toContain("github");
		// Linking needs a signed-in account, and another site cannot start it.
		expect((await browser(open).submit("/auth/github/link")).headers.get("location")).toBe("/signin");
		const forged = await fetch(`${open}/auth/github/link`, { method: "POST", headers: { origin: "https://evil.example", cookie: owner.cookie() }, redirect: "manual" });
		expect(forged.status).toBe(403);
	});
});
