// The live view the bot socket sends: it keeps what it has seen when durable's window slides past it.
import type { ConversationView } from "@knightcode/durable";
import { describe, expect, it } from "vitest";
import { LiveView } from "../src/threads/index.ts";

describe("live view", () => {
	it("keeps every message it has seen when durable's window slides", () => {
		const entry = (id: number) => ({
			id,
			conversationId: 1,
			kind: "knightcode.user",
			model: [{ role: "user", content: `message ${id}`, timestamp: id }],
		});
		const view = (from: number, to: number, before?: number) =>
			({
				conversation: {},
				entries: Array.from({ length: to - from + 1 }, (_, i) => entry(from + i)),
				...(before === undefined ? {} : { before }),
				docs: {},
			}) as unknown as ConversationView;
		const live = new LiveView(async () => ({ items: [], next: undefined }) as never);
		live.update(view(1, 60));
		// The window trims to the newest 50 of 1..110: messages 1..60 must stay.
		live.update(view(61, 110, 60));
		expect(live.view.entries.map((e) => e.id)).toEqual(Array.from({ length: 110 }, (_, i) => String(i + 1)));
	});
});
