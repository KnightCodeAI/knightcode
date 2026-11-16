import { AssistantEntry, type EntryRecord, type LiveState, UserEntry } from "@knightcode/durable";
import { expect, it } from "vitest";
import { runningActivity } from "../src/bot/socket.ts";

const user = { kind: UserEntry.kind, model: [{ role: "user", content: "go" }] } as unknown as EntryRecord;
const calls = (...list: { id: string; name: string; arguments?: Record<string, unknown> }[]) =>
	({ kind: AssistantEntry.kind, model: [{ role: "assistant", content: list.map((call) => ({ type: "toolCall", ...call })) }] }) as unknown as EntryRecord;
const running = (callId: string, name: string) => ({ tools: [{ callId, name, status: "running" }] }) as unknown as LiveState;

it("shows the status the bot set this run over the running tool", () => {
	const entries = [user, calls({ id: "a", name: "set_status", arguments: { status: "resuming the load" } }), calls({ id: "b", name: "web_search" })];
	expect(runningActivity(running("b", "web_search"), entries)).toBe("Resuming the load");
});

it("forgets a status from an earlier run", () => {
	const entries = [calls({ id: "a", name: "set_status", arguments: { status: "old work" } }), user, calls({ id: "b", name: "web_search" })];
	expect(runningActivity(running("b", "web_search"), entries)).toBe("Digging around");
	expect(runningActivity({} as LiveState, entries)).toBeUndefined();
});
