// A bot that keeps making the same call with the same result is stopped; anything that changes starts the count again.
import type { ToolRegistration } from "@knightcode/durable";
import { expect, it } from "vitest";
import { isQuiet } from "../src/bot/socket.ts";
import { REPEAT_LIMIT, RepeatGuard } from "../src/tools/repeat-guard.ts";

function counted(answer: () => string) {
	let runs = 0;
	const tool = {
		name: "bash",
		description: "",
		parameters: {},
		execute: async () => {
			runs += 1;
			return { output: [{ type: "text", text: answer() }] };
		},
	} as unknown as ToolRegistration;
	return { tool, runs: () => runs };
}
const call = async (tool: ToolRegistration, args: unknown) =>
	(await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };

it("refuses the same call once it has given the same result three times, without running it", async () => {
	const guard = new RepeatGuard();
	const { tool, runs } = counted(() => "nothing yet");
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < REPEAT_LIMIT; round++) expect((await call(wrapped, { command: "ls", cwd: "/x" })).isError).toBeUndefined();
	// Key order does not make it a different call.
	const refused = await call(wrapped, { cwd: "/x", command: "ls" });
	expect(refused.isError).toBe(true);
	expect(refused.output[0]!.text).toMatch(/same result each time/);
	expect(runs()).toBe(REPEAT_LIMIT);
	expect((await call(wrapped, { command: "ls", cwd: "/x" })).output[0]!.text).toMatch(/Stop calling it/);
	// A different call goes through and clears the count; so does a new run.
	expect((await call(wrapped, { command: "pwd" })).isError).toBeUndefined();
	expect((await call(wrapped, { command: "ls", cwd: "/x" })).isError).toBeUndefined();
	guard.reset();
	expect(runs()).toBe(REPEAT_LIMIT + 2);
});

it("counts a call that fails by throwing, as reading a missing file does", async () => {
	const guard = new RepeatGuard();
	let runs = 0;
	const tool = {
		name: "read",
		description: "",
		parameters: {},
		execute: async () => {
			runs += 1;
			throw new Error("ENOENT: no such file or directory");
		},
	} as unknown as ToolRegistration;
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < REPEAT_LIMIT; round++) await expect(call(wrapped, { path: "/missing" })).rejects.toThrow(/ENOENT/);
	const refused = await call(wrapped, { path: "/missing" });
	expect(refused.isError).toBe(true);
	expect(refused.output[0]!.text).toMatch(/same result each time/);
	expect(runs).toBe(REPEAT_LIMIT);
});

it("lets a call repeat while its result keeps changing (waiting for a page to load)", async () => {
	const guard = new RepeatGuard();
	let tick = 0;
	const { tool, runs } = counted(() => `loading ${tick++}`);
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < 8; round++) expect((await call(wrapped, { ref: "page" })).isError).toBeUndefined();
	expect(runs()).toBe(8);
});

it("reads PASS as the bot staying quiet, and nothing else", () => {
	expect(["PASS", " PASS.\n", "pass", "PASS on that one", "I will pass"].map(isQuiet)).toEqual([true, true, false, false, false]);
});
