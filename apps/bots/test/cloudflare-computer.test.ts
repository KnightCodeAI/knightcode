// The native container lifetime is a boundary: without an inactivity timeout the platform kills an idle object.
import { expect, it } from "vitest";
import { CloudflareComputerProvider } from "../src/computer/cloudflare.ts";

it("a provisioned container survives object inactivity until the computer's own idle alarm", async () => {
	const runtime = nativeRuntime();
	await runtime.provider.provision("account");
	runtime.idleFor(10 * 60_000);
	expect(await runtime.provider.reconnect("account")).toBe(true);
});

it("reconnecting after an object restart restores the container inactivity timeout", async () => {
	const runtime = nativeRuntime();
	await runtime.provider.provision("account");
	runtime.restartObject();
	expect(await runtime.provider.reconnect("account")).toBe(true);
	runtime.idleFor(60_000);
	expect(await runtime.provider.reconnect("account")).toBe(true);
});

it("a snapshot-restored container survives object inactivity too", async () => {
	const runtime = nativeRuntime();
	await runtime.provider.restoreSnapshot("account", { id: "snapshot", generation: 1, createdAt: 0 });
	runtime.idleFor(10 * 60_000);
	expect(await runtime.provider.reconnect("account")).toBe(true);
});

it("a live container with an unavailable bridge is not reported lost", async () => {
	const runtime = nativeRuntime();
	await runtime.provider.provision("account");
	runtime.interruptHealth();
	await expect(runtime.provider.reconnect("account")).rejects.toThrow("bridge");
});

function nativeRuntime() {
	let running = false;
	let timeout = 0;
	let healthy = true;
	// Models only the native lifetime and health boundary; the Workers test pool cannot run Docker.
	const container = {
		get running() {
			return running;
		},
		start() {
			running = true;
			timeout = 0;
		},
		async destroy() {
			running = false;
		},
		async setInactivityTimeout(duration: number | bigint) {
			timeout = Number(duration);
		},
		getTcpPort() {
			return { fetch: async () => new Response(healthy ? "ok" : "unavailable", { status: healthy ? 200 : 503 }) };
		},
	};
	return {
		provider: new CloudflareComputerProvider(container as unknown as Container, {
			bridgeToken: "test-bridge-token",
			screenUrl: async () => ({ url: "https://bots.example/screen", expiresAt: Date.now() + 60_000 }),
		}),
		idleFor(duration: number) {
			if (duration >= timeout) running = false;
		},
		restartObject() {
			timeout = 0;
		},
		interruptHealth() {
			healthy = false;
		},
	};
}
