// browser_run in a real QuickJS sandbox: a program's page calls go through the bot's own tools (so their checks apply),
// a failed step throws where the program can catch it, a step that waits for the owner stops the program and ends the
// turn, the step limit holds, and the program reaches nothing but its page object.
import { loadQuickJSWasm } from "@knightcode/codemode";
import { InlineCodemodeSandbox } from "@knightcode/codemode/portable";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str } from "@knightcode/schema";
import { describe, expect, it } from "vitest";
import { END_TURN } from "../src/actions/action-tools.ts";
import { BROWSER_RUN_STEPS, browserRunTool, findRef } from "../src/computers/browser-run.ts";

const PAGE =
	'URL: https://shop.example/\nTitle: Shop\nElements:\n[11] searchbox "Search products"\n[12] button "Search"';

/** Stand-ins for the bot's browser tools, recording each call. */
function tools(
	answer: (
		name: string,
		args: Record<string, unknown>,
	) => { text: string; isError?: boolean; control?: typeof END_TURN } = () => ({ text: PAGE }),
) {
	const calls: string[] = [];
	const make = (name: string): ToolRegistration =>
		defineTool({
			name,
			description: name,
			parameters: obj({ url: opt(str()), ref: opt(str()), do: opt(str()), text: opt(str()), action: opt(str()) }),
			execute: async (args) => {
				calls.push(`${name} ${JSON.stringify(args)}`);
				const { text, isError, control } = answer(name, args as Record<string, unknown>);
				return {
					output: [{ type: "text" as const, text }],
					...(isError ? { isError } : {}),
					...(control ? { control } : {}),
				};
			},
		}) as ToolRegistration;
	const held = {
		browser_navigate: make("browser_navigate"),
		browser_snapshot: make("browser_snapshot"),
		browser_act: make("browser_act"),
		browser_page: make("browser_page"),
	};
	const run = browserRunTool(
		() => held,
		(globals) => new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), globals }),
	);
	const execute = async (script: string) =>
		(await (
			run.execute as (
				args: unknown,
				...rest: unknown[]
			) => Promise<{ output: { text: string }[]; isError?: boolean; control?: unknown }>
		)({ script }, undefined, undefined)) ?? { output: [] };
	return { calls, execute };
}

describe("browser_run", () => {
	it("runs a program's page calls through the bot's tools and gives back its value", async () => {
		const { calls, execute } = tools();
		const result = await execute(`
			await page.open("https://shop.example/");
			const box = await page.find("search products");
			await page.type(box, "lamp");
			await page.press(box, "Enter");
			console.log("searched");
			return { box, tabs: (await page.tabs()).length > 0 };
		`);
		expect(result.isError).toBeUndefined();
		expect(calls).toEqual([
			'browser_navigate {"url":"https://shop.example/"}',
			'browser_act {"ref":"11","do":"type","text":"lamp"}',
			'browser_act {"ref":"11","do":"press","text":"Enter"}',
			'browser_page {"action":"tabs"}',
		]);
		expect(result.output[0]!.text).toContain("Ran 4 page calls.");
		expect(result.output[0]!.text).toContain("searched");
		expect(result.output[0]!.text).toContain('"box": "11"');
	});

	it("ends with the page when the program returns nothing", async () => {
		const { execute } = tools();
		const result = await execute(`await page.open("https://shop.example/");`);
		expect(result.output[0]!.text).toContain("The page now:");
		expect(result.output[0]!.text).toContain("Search products");
	});

	it("throws a failed step where the program can catch it, and stops at one it does not", async () => {
		const { calls, execute } = tools((name) =>
			name === "browser_act"
				? { text: "That ref is from an older version of the page.", isError: true }
				: { text: PAGE },
		);
		const caught = await execute(`
			try { await page.click("99"); } catch (error) { return "caught: " + error.message; }
		`);
		expect(caught.output[0]!.text).toContain("caught: That ref is from an older version");
		const stopped = await execute(
			`await page.open("https://shop.example/"); await page.click("99"); await page.open("https://never.example/");`,
		);
		expect(stopped.isError).toBe(true);
		expect(stopped.output[0]!.text).toContain("The program stopped");
		expect(calls.some((call) => call.includes("never.example"))).toBe(false);
	});

	it("stops at a step that waits for the owner and ends the turn", async () => {
		const { calls, execute } = tools((name) =>
			name === "browser_navigate" && calls.length > 1
				? { text: "The owner was asked to let you keep using the computer.", control: END_TURN }
				: { text: PAGE },
		);
		const result = await execute(`
			await page.open("https://shop.example/");
			await page.open("https://shop.example/cart");
			await page.open("https://shop.example/never");
		`);
		expect(result.control).toBe(END_TURN);
		expect(result.output[0]!.text).toContain("The owner was asked");
		expect(calls.some((call) => call.includes("/never"))).toBe(false);
	});

	it("holds the step limit", async () => {
		const { calls, execute } = tools();
		const result = await execute(`for (;;) await page.view();`);
		expect(result.isError).toBe(true);
		expect(result.output[0]!.text).toContain(`More than ${BROWSER_RUN_STEPS} page calls`);
		expect(calls).toHaveLength(BROWSER_RUN_STEPS);
	});

	it("reaches nothing but its page object", async () => {
		const { execute } = tools();
		const result = await execute(`return [typeof fetch, typeof process, typeof require, typeof setTimeout].join(",");`);
		expect(result.output[0]!.text).toContain("undefined,undefined,undefined,undefined");
	});
});

it("finds a ref by part of an element's name, in any case", () => {
	expect(findRef(PAGE, "SEARCH PRO")).toBe("11");
	expect(findRef(PAGE, "button")).toBeNull();
	expect(findRef(PAGE, "")).toBeNull();
});
