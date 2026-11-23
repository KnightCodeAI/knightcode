// The E2B provider against an in-memory E2B. A sandbox's deadline is fixed when it is set: work inside the sandbox does
// not move it, and a sandbox that reaches it pauses. From the Worker's e2b-computer.test.ts, case by case; the handle is
// stored by the caller, so a rebuild meanwhile comes from another process's provider over the same store.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type E2BHandle, E2BComputerProvider } from "../src/providers/computer/e2b/index.ts";

const MINUTE = 60_000;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("a sandbox nobody refreshes pauses within ten minutes, so a lost computer object stops paying soon", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	await vi.advanceTimersByTimeAsync(10 * MINUTE + 1_000);
	expect(e2b.state()).toBe("paused");
});

it("each refresh moves the deadline, so a computer in use keeps running past it", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	for (let minute = 0; minute < 30; minute += 5) {
		await vi.advanceTimersByTimeAsync(5 * MINUTE);
		expect(await e2b.provider.keepAlive("account")).toBe(true);
	}
	expect(e2b.state()).toBe("running");
});

it("a sandbox E2B paused on its own is reported, and kept for the next wake", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	const sandbox = e2b.handle()!.sandboxId;
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(await e2b.provider.keepAlive("account")).toBe(false);
	expect(e2b.handle()?.sandboxId).toBe(sandbox);
	expect(await e2b.provider.resume("account")).toBe(true);
	expect(e2b.state()).toBe("running");
});

it("a sandbox that pauses as it is refreshed is reported, not taken for a failed request", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	e2b.pauseOnRefresh = 409;
	expect(await e2b.provider.keepAlive("account")).toBe(false);
	expect(e2b.handle()).toBeDefined();
});

it("a deleted sandbox is reported and forgotten, so the next wake starts a new one", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	e2b.sandboxes.clear();
	expect(await e2b.provider.keepAlive("account")).toBe(false);
	expect(e2b.handle()).toBeUndefined();
	expect(await e2b.provider.resume("account")).toBe(false);
});

it("a refresh refused for a running sandbox is an error, not a lost computer", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	e2b.failRefresh = 503;
	await expect(e2b.provider.keepAlive("account")).rejects.toThrow("503");
	expect(e2b.handle()).toBeDefined();
	expect(e2b.state()).toBe("running");
});

it("a refresh that finds its sandbox gone forgets only that sandbox, not a newer one stored meanwhile", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	const old = e2b.handle()!.sandboxId;
	// Update rebuilt the computer in another process while the refresh was on its way.
	e2b.beforeInfo = async () => {
		e2b.beforeInfo = undefined;
		e2b.sandboxes.delete(old);
		await e2b.otherProcess().provision("account");
	};
	expect(await e2b.provider.keepAlive("account")).toBe(false);
	expect(e2b.handle()).toBeDefined();
	expect(e2b.handle()!.sandboxId).not.toBe(old);
});

it("reconnect moves the deadline, and reports a sandbox E2B paused on its own", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	await vi.advanceTimersByTimeAsync(8 * MINUTE);
	expect(await e2b.provider.reconnect("account")).toBe(true);
	await vi.advanceTimersByTimeAsync(8 * MINUTE);
	expect(e2b.state()).toBe("running");
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(await e2b.provider.reconnect("account")).toBe(false);
});

it("a long setup script keeps its sandbox awake until it ends, and no longer", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	const setup = e2b.hold("/setup");
	const result = e2b.provider.runSetup("account", "apt-get install -y everything");
	await vi.advanceTimersByTimeAsync(40 * MINUTE);
	expect(e2b.state()).toBe("running");
	setup.finish(Response.json({ code: 0, output: "" }));
	expect(await result).toEqual({ code: 0, output: "" });
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(e2b.state()).toBe("paused");
});

it("putting a large workspace back keeps its sandbox awake until it ends", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	const imported = e2b.hold("/import");
	const done = e2b.provider.importWorkspace("account", chunks([new Uint8Array([1, 2, 3])]));
	await vi.advanceTimersByTimeAsync(40 * MINUTE);
	expect(e2b.state()).toBe("running");
	imported.finish(new Response(null, { status: 204 }));
	await done;
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(e2b.state()).toBe("paused");
});

it("saving a large workspace keeps its sandbox awake while it streams, and no longer", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	let send!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start: (controller) => void (send = controller) });
	e2b.hold("/export").finish(new Response(body));
	const reader = e2b.provider.exportWorkspace("account")[Symbol.asyncIterator]();
	send.enqueue(new Uint8Array([1]));
	expect((await reader.next()).value).toEqual(new Uint8Array([1]));
	// The bridge is still packing the rest.
	const rest = reader.next();
	await vi.advanceTimersByTimeAsync(40 * MINUTE);
	expect(e2b.state()).toBe("running");
	send.close();
	expect((await rest).done).toBe(true);
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(e2b.state()).toBe("paused");
});

it("a save the reader abandons stops keeping its sandbox awake", async () => {
	const e2b = e2bRuntime();
	await e2b.provider.provision("account");
	e2b
		.hold("/export")
		.finish(new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([1])) })));
	const reader = e2b.provider.exportWorkspace("account")[Symbol.asyncIterator]();
	await reader.next();
	await reader.return?.();
	await vi.advanceTimersByTimeAsync(11 * MINUTE);
	expect(e2b.state()).toBe("paused");
});

it("a start that fails removes the machine it made, so the next start begins clean", async () => {
	const e2b = e2bRuntime();
	e2b.refuseBootstrap = 403;
	await expect(e2b.provider.provision("account")).rejects.toThrow("refused its token");
	// Nothing left running, and nothing stored for a wake to resume as if it held the workspace.
	expect(e2b.sandboxes.size).toBe(0);
	expect(e2b.handle()).toBeUndefined();
	expect(await e2b.provider.resume("account")).toBe(false);
	e2b.refuseBootstrap = undefined;
	await e2b.provider.provision("account");
	expect(e2b.sandboxes.size).toBe(1);
	expect(e2b.state()).toBe("running");
});

// ─── The in-memory E2B ──────────────────────────────────────────────────────

type Sandbox = { state: "running" | "paused"; deadline: number };

function e2bRuntime() {
	const sandboxes = new Map<string, Sandbox>();
	const held = new Map<string, { response: Promise<Response>; finish(response: Response): void }>();
	let stored: E2BHandle | undefined;
	let made = 0;
	function newProvider() {
		return new E2BComputerProvider({
			apiKey: "test-e2b-key",
			template: "knightcode-computer",
			apiUrl: "https://api.e2b.test",
			bridgeToken: async () => "test-bridge-token",
			load: async () => stored,
			save: async (handle) => void (stored = handle),
		});
	}
	const runtime = {
		sandboxes,
		/** A status the next refresh answers with after pausing its sandbox (it paused as the refresh arrived). */
		pauseOnRefresh: undefined as number | undefined,
		/** A status every refresh fails with while its sandbox keeps running (an E2B outage). */
		failRefresh: undefined as number | undefined,
		/** A status the bridge refuses its token with (a machine that never comes up properly). */
		refuseBootstrap: undefined as number | undefined,
		/** Runs before a sandbox's details are read. */
		beforeInfo: undefined as (() => Promise<void>) | undefined,
		handle: () => stored,
		/** The stored sandbox's state, as E2B would report it now. */
		state(): Sandbox["state"] | "gone" {
			const sandbox = stored && sandboxes.get(stored.sandboxId);
			return sandbox ? settle(sandbox).state : "gone";
		},
		/** Holds the bridge's answer to `path` until the test finishes it. */
		hold(path: string) {
			let finish!: (response: Response) => void;
			const response = new Promise<Response>((resolve) => (finish = resolve));
			const entry = { response, finish };
			held.set(path, entry);
			return entry;
		},
		provider: newProvider(),
		/** A provider for the same computer in another process: the same stored handle, its own cache. */
		otherProcess: () => newProvider(),
	};
	const settle = (sandbox: Sandbox) => {
		if (sandbox.state === "running" && Date.now() >= sandbox.deadline) sandbox.state = "paused";
		return sandbox;
	};
	const until = (seconds: number) => Date.now() + seconds * 1_000;
	const empty = (status: number) => new Response(null, { status });
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init.method ?? "GET";
		const bridge = /^8080-(.+)\.e2b\.test$/.exec(url.host);
		if (bridge) {
			const sandbox = sandboxes.get(bridge[1]!);
			if (!sandbox || settle(sandbox).state !== "running") return new Response("sandbox not running", { status: 502 });
			if (url.pathname === "/bootstrap" && runtime.refuseBootstrap) return empty(runtime.refuseBootstrap);
			if (url.pathname === "/health" || url.pathname === "/bootstrap") return empty(200);
			if (init.body instanceof ReadableStream) await new Response(init.body).arrayBuffer();
			return held.get(url.pathname)?.response ?? empty(404);
		}
		if (url.host !== "api.e2b.test") throw new Error(`unexpected request to ${url}`);
		const body = typeof init.body === "string" ? (JSON.parse(init.body) as { timeout?: number }) : {};
		if (method === "POST" && url.pathname === "/v2/sandboxes") {
			const id = `sbx${++made}`;
			sandboxes.set(id, { state: "running", deadline: until(body.timeout!) });
			return Response.json({ sandboxID: id, domain: "e2b.test", trafficAccessToken: "traffic" }, { status: 201 });
		}
		const route = /^\/(?:v2\/)?sandboxes\/([^/]+)(?:\/(connect|timeout|pause))?$/.exec(url.pathname);
		if (!route) throw new Error(`unexpected E2B call ${method} ${url.pathname}`);
		const [, id, action] = route as unknown as [string, string, string | undefined];
		if (method === "GET" && runtime.beforeInfo) await runtime.beforeInfo();
		const sandbox = sandboxes.get(id);
		if (!sandbox) return Response.json({ code: 404, message: `sandbox ${id} not found` }, { status: 404 });
		settle(sandbox);
		if (method === "DELETE") {
			sandboxes.delete(id);
			return empty(204);
		}
		if (method === "GET") return Response.json({ sandboxID: id, state: sandbox.state });
		if (action === "connect") {
			Object.assign(sandbox, { state: "running", deadline: until(body.timeout!) });
			return Response.json({ sandboxID: id, domain: "e2b.test", trafficAccessToken: "traffic" });
		}
		if (action === "pause") {
			if (sandbox.state === "paused") return empty(409);
			sandbox.state = "paused";
			return empty(204);
		}
		if (runtime.failRefresh) return empty(runtime.failRefresh);
		if (runtime.pauseOnRefresh) {
			sandbox.state = "paused";
			return empty(runtime.pauseOnRefresh);
		}
		if (sandbox.state !== "running")
			return Response.json({ code: 404, message: `sandbox ${id} not found` }, { status: 404 });
		sandbox.deadline = until(body.timeout!);
		return empty(204);
	});
	return runtime;
}

async function* chunks(parts: Uint8Array[]): AsyncIterable<Uint8Array> {
	yield* parts;
}
