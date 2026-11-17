// The store keeps a bot's file list current: a file the bot makes arrives as bot activity, not as a file event.
import type { ApiClient, ServerEvent } from "@knightcode/bots-protocol";
import { expect, it } from "vitest";
import type { ThreadSocket } from "../src/state/socket.ts";
import { BotsStore } from "../src/state/store.ts";

it("reloads a loaded file list when its bot has new activity", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	let loads = 0;
	const store = new BotsStore({} as ApiClient, socket);
	const key = "files:b1:bot-output";
	store.read(key, async () => ({ files: Array.from({ length: loads++ }) }));
	await Promise.resolve();
	expect(loads).toBe(1);
	emit({ kind: "bot-activity", botId: "b1", preview: "hello.txt", at: 1 } as ServerEvent);
	expect(loads).toBe(2);
	// Another bot's activity leaves this list alone, and a list nobody loaded is not fetched.
	emit({ kind: "bot-activity", botId: "b2", preview: "x", at: 2 } as ServerEvent);
	expect(loads).toBe(2);
});

it("reloads a loaded memory list when its bot has new activity (a note it saved, maybe waiting for the owner)", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	let loads = 0;
	const store = new BotsStore({} as ApiClient, socket);
	store.read("notes:b1", async () => ({ notes: Array.from({ length: loads++ }) }));
	emit({ kind: "bot-activity", botId: "b1", preview: "I drafted a note", at: 1 } as ServerEvent);
	expect(loads).toBe(2);
});

it("reloads every bot's loaded skill list when skills change, so each `/` menu shows a new skill", () => {
	const socket = { onEvent: () => () => {} } as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const loads: string[] = [];
	for (const key of ["skills:all", "skills:b1", "skills:b2", "notes:b1"])
		store.read(key, async () => void loads.push(key));
	loads.length = 0;
	store.reloadAll("skills:");
	expect(loads.sort()).toEqual(["skills:all", "skills:b1", "skills:b2"]);
});
