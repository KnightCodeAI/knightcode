// A browser tab that drops its connection reports close code 1006, which may not be sent back: closing must not throw.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";

it("closes a dropped socket without throwing", async () => {
	await runInDurableObject(env.BOT.get(env.BOT.idFromName("socket-close")), (instance: BotObject) => {
		for (const code of [1005, 1006, 1015]) {
			const [, server] = Object.values(new WebSocketPair());
			server!.accept();
			expect(() => instance.webSocketClose(server!, code)).not.toThrow();
		}
	});
});
