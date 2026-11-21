// The public-only transport (node-runtime.md decision 20): the guarded fetch checks a name before the request, and this
// transport checks it again as the connection opens, so a name that answers with a private address the second time
// (DNS rebinding) is refused before any byte is sent. Hosts the owner allowed (the development MCP emulator) are
// reached as they are. Covers the carry-over of decision 12.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { guardedFetch } from "@knightcode/bots-core/connectors";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addressCheckedLookup, publicOnlyFetch } from "../src/network/public-fetch.ts";

let server: Server;
let port = 0;
let hits = 0;

beforeAll(async () => {
	server = createServer((_request, response) => {
		hits++;
		response.end("reached");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

it("refuses a name that resolves to a public address when checked and to a private one when connecting", async () => {
	hits = 0;
	// The guarded fetch's check sees a public address; the connection's own lookup gets loopback, as a rebinding DNS
	// server would answer the second time.
	const transport = publicOnlyFetch([], async () => [{ address: "127.0.0.1", family: 4 }]);
	await expect(
		guardedFetch(
			`http://rebind.example:${port}/`,
			{},
			{ allowPrivate: [], resolve: async () => ["93.184.216.34"], fetch: transport },
		),
	).rejects.toThrow();
	expect(hits).toBe(0);
	// Without the transport the same request reaches the private service: the gap this closes.
	const open = await guardedFetch(
		`http://rebind.example:${port}/`,
		{},
		{
			allowPrivate: [],
			resolve: async () => ["93.184.216.34"],
			fetch: publicOnlyFetch(["rebind.example"], async () => [{ address: "127.0.0.1", family: 4 }]),
		},
	);
	expect(await open.text()).toBe("reached");
	expect(hits).toBe(1);
});

it("reaches an allowed private host, and names the refused address", async () => {
	const transport = publicOnlyFetch([`127.0.0.1:${port}`]);
	expect(await (await transport(new URL(`http://127.0.0.1:${port}/`), {})).text()).toBe("reached");
	const answers = await new Promise<{ error: Error | null }>((resolve) =>
		addressCheckedLookup(async () => [{ address: "10.0.0.5", family: 4 }], [])(
			"internal.example",
			{ all: true },
			(error) => resolve({ error }),
		),
	);
	expect(answers.error?.message).toMatch(/internal\.example \(10\.0\.0\.5\) is a private address/);
	// Every address counts: one private answer among public ones is refused too.
	const mixed = await new Promise<{ error: Error | null }>((resolve) =>
		addressCheckedLookup(
			async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "169.254.169.254", family: 4 },
			],
			[],
		)("mixed.example", {}, (error) => resolve({ error })),
	);
	expect(mixed.error?.message).toMatch(/169\.254\.169\.254/);
});
