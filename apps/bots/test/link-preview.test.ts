// apps/bots/test/link-preview.test.ts
import { expect, it } from "vitest";
import { decodeEntities } from "../src/api/threads.ts";

it("decodes the entities pages use in titles and descriptions", () => {
	expect(decodeEntities("Join the world&#39;s most widely adopted &amp; trusted &#x2014; &quot;platform&quot;")).toBe(
		"Join the world's most widely adopted & trusted — \"platform\"",
	);
	expect(decodeEntities("&bogus; &#0; stays")).toBe("&bogus; &#0; stays");
});

it("serves site icons to signed-in users only, and never from private hosts", async () => {
	const { SELF } = await import("cloudflare:test");
	const { sessionCookie } = await import("./helpers.ts");
	expect((await SELF.fetch("https://bots.test/api/favicon/github.com")).status).toBe(401);
	const cookie = await sessionCookie();
	for (const host of ["localhost", "127.0.0.1", "10.0.0.1"])
		expect((await SELF.fetch(`https://bots.test/api/favicon/${host}`, { headers: { cookie } })).status).toBe(404);
	expect((await SELF.fetch("https://bots.test/api/favicon/a_b", { headers: { cookie } })).status).toBe(404);
});
