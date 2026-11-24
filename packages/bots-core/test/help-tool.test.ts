// From the Worker's tools.test.ts: the help tool answers product questions from the bundled help documents.
import { expect, it } from "vitest";
import { HELP_DOCS } from "../src/help/help-docs.ts";
import { helpTool } from "../src/help/help-tool.ts";

it("answers product questions from the bundled help documents", async () => {
	expect(Object.keys(HELP_DOCS)).toContain("approvals");
	const result = (await helpTool(HELP_DOCS).execute(
		{ topic: "approvals" } as never,
		undefined as never,
		undefined as never,
	)) as {
		output: { text: string }[];
	};
	expect(result.output[0]!.text).toContain("# Approvals");
});
