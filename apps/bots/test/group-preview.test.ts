// apps/bots/test/group-preview.test.ts
// A group's sidebar row shows its latest message; a group with none shows nothing under its name.
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { listGroups } from "../src/api/groups.ts";
import { signedInPrincipal } from "./helpers.ts";

it("lists each group with its latest message's text", async () => {
	const owner = await signedInPrincipal();
	const add = (id: string) =>
		env.DB.prepare("INSERT INTO groups (id, account_id, name, lead_bot, members, created_at) VALUES (?, ?, ?, 'a', '[\"a\",\"b\"]', 1)")
			.bind(id, owner.accountId, id)
			.run();
	await add("gp-quiet");
	await add("gp-chatty");
	for (const [seq, text] of [[1, "first"], [2, "latest"]] as const)
		await env.DB.prepare("INSERT INTO group_messages (group_id, seq, author, text, at) VALUES ('gp-chatty', ?, 'user', ?, ?)").bind(seq, text, seq).run();
	const groups = await listGroups(env, owner);
	expect(groups.find((g) => g.id === "gp-chatty")?.preview).toBe("latest");
	expect(groups.find((g) => g.id === "gp-quiet")).not.toHaveProperty("preview");
});
