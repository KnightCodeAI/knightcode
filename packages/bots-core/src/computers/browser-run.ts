// browser_run: a short JavaScript program that drives the bot's browser in one call, for a known sequence (search, open
// the first result, read it) or a loop (page through results, collect every row). It runs in a QuickJS sandbox (no
// network, files, timers or modules): its only capability is the `page` object, and every page call is the same checked
// tool call the bot could make itself (browser_navigate, browser_act, browser_page, browser_snapshot), so the site check,
// the computer check and the computer card all apply to each step. A step that waits for the owner stops the program
// and ends the turn, as the tool call would; a failed step throws in the program, which may catch it.
import type { CodemodeTool, InlineCodemodeSandbox } from "@knightcode/codemode/portable";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { END_TURN } from "../actions/action-tools.ts";
import { obj, str } from "@knightcode/schema";

/** Page calls one program may make. */
export const BROWSER_RUN_STEPS = 40;
/** How long one program may run, page calls included. */
export const BROWSER_RUN_MS = 120_000;
/** The most of a program's output and value the bot is shown. */
const RUN_OUTPUT_CHARS = 12_000;

export const BROWSER_RUN_DESCRIPTION = `Run a short JavaScript program that drives your browser in one call: a known sequence (search, open a result, read it) or a loop (page through results, collect rows). The code is the body of an async function with a page object; there is no network, files or timers. Each page call returns the page as text, as the tool would: await page.open(url), page.view(), page.read({offset?, selector?}), page.click(ref), page.doubleClick(ref), page.type(ref, text), page.press(ref, key), page.select(ref, value), page.check(ref), page.uncheck(ref), page.hover(ref), page.drag(ref, toRef), page.scroll("down"|"up"), page.fill(ref, vaultItem, field), page.wait({text?, url?, ms?}), page.evaluate(expression), page.back(), page.tabs(), page.switchTab(id), page.newTab(url). await page.find(name) gives the ref of the element in the latest view whose name contains name (or null). A failed step throws; steps before it stay done. Log with console.log; return a value to get only it, or nothing to get the final page. At most ${BROWSER_RUN_STEPS} page calls and ${BROWSER_RUN_MS / 1000} s.`;

/** The tools a program's page calls go through, as the bot holds them (checks and guards applied). */
export type BrowserRunTools = Partial<
	Record<"browser_navigate" | "browser_snapshot" | "browser_act" | "browser_page", ToolRegistration>
>;

type ToolResult = { output?: { type: string; text?: string }[]; isError?: boolean; control?: unknown };

/** The text of a tool's result. */
const textOf = (result: ToolResult) =>
	(result.output ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

/**
 * The tool. `sandbox` makes a fresh QuickJS sandbox for one program with the given page functions; `tools` are the
 * bot's own browser tools (as checked and guarded), which each page call runs.
 */
export function browserRunTool(
	tools: () => BrowserRunTools,
	sandbox: (globals: CodemodeTool[]) => InlineCodemodeSandbox,
): ToolRegistration {
	return defineTool({
		name: "browser_run",
		description: BROWSER_RUN_DESCRIPTION,
		// Loaded through tool_search, which the abilities section names.
		deferred: true,
		parameters: obj({ script: str({ description: "The program: the body of an async function using page" }) }),
		execute: async ({ script }) => {
			const held = tools();
			let steps = 0;
			let latest = "";
			let waits: ToolResult | undefined;
			const stop = new AbortController();
			const step = async (name: keyof BrowserRunTools, args: Record<string, unknown>) => {
				if (++steps > BROWSER_RUN_STEPS)
					throw new Error(`More than ${BROWSER_RUN_STEPS} page calls in one program; return what you have.`);
				const tool = held[name];
				if (!tool) throw new Error(`${name} is not available to you now.`);
				const result =
					(await (tool.execute as (args: unknown, ...rest: unknown[]) => Promise<ToolResult>)(
						args,
						undefined,
						undefined,
					)) ?? {};
				if (result.control === END_TURN) {
					waits = result;
					stop.abort();
					throw new Error("Stopped: a step waits for the owner.");
				}
				const text = textOf(result);
				if (result.isError) throw new Error(text || "The step failed.");
				if (/^URL: /m.test(text)) latest = text;
				return text;
			};
			const act = (doing: string) => (ref: string, extra?: Record<string, unknown>) =>
				step("browser_act", { ref: String(ref), do: doing, ...extra });
			const fn = (name: string, run: (args: unknown[]) => Promise<unknown> | unknown, spread = true): CodemodeTool => ({
				name: `page.${name}`,
				spread,
				execute: (args) => run(args as unknown[]),
			});
			const globals: CodemodeTool[] = [
				fn("open", ([url]) => step("browser_navigate", { url: String(url) })),
				fn("view", () => step("browser_snapshot", {})),
				fn("read", ([options]) => step("browser_page", { action: "read", ...((options ?? {}) as object) })),
				fn("click", ([ref]) => act("click")(String(ref))),
				fn("doubleClick", ([ref]) => act("double_click")(String(ref))),
				fn("hover", ([ref]) => act("hover")(String(ref))),
				fn("check", ([ref]) => act("check")(String(ref))),
				fn("uncheck", ([ref]) => act("uncheck")(String(ref))),
				fn("type", ([ref, text]) => act("type")(String(ref), { text: String(text ?? "") })),
				fn("press", ([ref, key]) => act("press")(String(ref), { text: String(key ?? "Enter") })),
				fn("select", ([ref, value]) => act("select")(String(ref), { text: String(value ?? "") })),
				fn("drag", ([ref, to]) => act("drag")(String(ref), { to: String(to) })),
				fn("scroll", ([direction]) => act("scroll")("page", { text: String(direction ?? "down") })),
				fn("fill", ([ref, vaultItem, field]) =>
					act("type")(String(ref), { vaultItem: String(vaultItem), field: String(field) }),
				),
				fn("wait", ([options]) => step("browser_page", { action: "wait", ...((options ?? {}) as object) })),
				fn("evaluate", ([expression]) => step("browser_page", { action: "evaluate", script: String(expression) })),
				fn("back", () => step("browser_navigate", { url: "back" })),
				fn("tabs", () => step("browser_page", { action: "tabs" })),
				fn("switchTab", ([id]) => step("browser_page", { action: "switch", tab: String(id) })),
				fn("newTab", ([url]) => step("browser_page", { action: "new_tab", url: String(url) })),
				fn("find", ([name]) => findRef(latest, String(name ?? ""))),
			];
			const box = sandbox(globals);
			try {
				const result = await box.execute(script, { signal: stop.signal, timeoutMs: BROWSER_RUN_MS });
				// The step that asked the owner ends the turn, as its own call would have.
				if (waits)
					return {
						output: [{ type: "text" as const, text: `${steps - 1} page calls ran before this one.\n${textOf(waits)}` }],
						control: END_TURN,
					};
				const said = result.output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
				const head = `Ran ${steps} page call${steps === 1 ? "" : "s"}.`;
				if (!result.ok) {
					const failed = `${head} The program stopped: ${result.error.message}${said ? `\nIts log:\n${said}` : ""}${latest ? `\n\nThe page now:\n${latest}` : ""}`;
					return { output: [{ type: "text" as const, text: cut(failed) }], isError: true };
				}
				const value =
					result.value === undefined
						? undefined
						: typeof result.value === "string"
							? result.value
							: JSON.stringify(result.value, null, 1);
				const shown = [
					head,
					said && `Log:\n${said}`,
					value !== undefined ? `Returned:\n${value}` : latest && `The page now:\n${latest}`,
				]
					.filter(Boolean)
					.join("\n\n");
				return { output: [{ type: "text" as const, text: cut(shown) }] };
			} finally {
				await box.close();
			}
		},
	}) as ToolRegistration;
}

const cut = (text: string) => (text.length > RUN_OUTPUT_CHARS ? `${text.slice(0, RUN_OUTPUT_CHARS)}\n…(cut)` : text);

/** The ref of the first element in a page view whose name contains `name` (any case), or null. */
export function findRef(view: string, name: string): string | null {
	const wanted = name.trim().toLowerCase();
	if (!wanted) return null;
	for (const line of view.split("\n")) {
		const match = /^\s*\[(\d+)\]\s+\S+\s+"([^"]*)"/.exec(line);
		if (match && match[2]!.toLowerCase().includes(wanted)) return match[1]!;
	}
	return null;
}
