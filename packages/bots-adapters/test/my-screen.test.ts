// The owner's screen through the desktop app: steps become one PowerShell script (coordinates scaled from the
// screenshot, text typed literally), a system that is not Windows is told so, and the screenshot is read from output
// that has stderr after it.
import { describe, expect, it } from "vitest";
import { actScript, keptOutApp, myScreenTools, viewOnlyApp } from "../src/bots/my-screen.ts";

type Tool = {
	name: string;
	execute(args: unknown): Promise<{ output: { type: string; text?: string; data?: string }[]; isError?: boolean }>;
};
const toolsWith = (answer: (command: string) => string) => {
	const commands: string[] = [];
	const tools = myScreenTools(async (_session, command) => {
		commands.push(command);
		return { ok: true, output: answer(command), exitCode: 0 };
	}) as unknown as Tool[];
	return { look: tools[0]!, act: tools[1]!, commands };
};
const decoded = (command: string) => Buffer.from(command.split("-EncodedCommand ")[1]!, "base64").toString("utf16le");

describe("steps as a script", () => {
	it("clicks at the screenshot's pixels, scaled to the screen, and types text literally", () => {
		const script = actScript([
			{ kind: "click", x: 100.4, y: 50, double: true },
			{ kind: "click", x: 10, y: 20, button: "right" },
			{ kind: "type", text: "50% off {now} (it's 'fine')\nnext" },
			{ kind: "key", key: "S", modifiers: ["ctrl", "shift"] },
			{ kind: "key", key: "enter" },
			{ kind: "scroll", x: 5, y: 6, amount: -2 },
			{ kind: "wait", ms: 99_999 },
		]);
		expect(script).toContain(
			"At 100 50\n[KC.U]::mouse_event(2, 0, 0, 0, 0); [KC.U]::mouse_event(4, 0, 0, 0, 0)\n[KC.U]::mouse_event(2",
		);
		expect(script).toContain("At 10 20\n[KC.U]::mouse_event(8, 0, 0, 0, 0); [KC.U]::mouse_event(16, 0, 0, 0, 0)");
		// SendKeys' own characters are braced, a quote doubled for PowerShell, a newline pressed as Enter.
		expect(script).toContain("SendWait('50{%} off {{}now{}} {(}it''s ''fine''{)}{ENTER}next')");
		expect(script).toContain("SendWait('^+(s)')");
		expect(script).toContain("SendWait('{ENTER}')");
		expect(script).toContain("At 5 6\n[KC.U]::mouse_event(0x0800, 0, 0, -240, 0)");
		expect(script).toContain("Start-Sleep -Milliseconds 10000");
	});

	it("refuses steps it cannot do, saying why", () => {
		expect(() => actScript([])).toThrow(/1 to 20 steps/);
		expect(() => actScript([{ kind: "click" } as never])).toThrow(/needs x and y/);
		expect(() => actScript([{ kind: "type", text: "" }])).toThrow(/1 to 1000/);
		expect(() => actScript([{ kind: "key", key: "windows" }])).toThrow(/not a key/);
		// Start and Task Manager are Windows' own tools.
		expect(() => actScript([{ kind: "key", key: "escape", modifiers: ["ctrl", "shift"] }])).toThrow(
			/Windows' own tools/,
		);
		expect(() => actScript([{ kind: "key", key: "escape", modifiers: ["ctrl"] }])).toThrow(/Windows' own tools/);
		expect(() => actScript([{ kind: "key", key: "escape" }])).not.toThrow();
	});

	it("checks the app each step would land in: under a click or scroll, in front for typing and keys", () => {
		const script = actScript([
			{ kind: "click", x: 1, y: 2 },
			{ kind: "type", text: "hi" },
			{ kind: "key", key: "enter" },
			{ kind: "scroll", x: 3, y: 4, amount: 1 },
			{ kind: "wait", ms: 10 },
		]);
		expect(script.split("\n").filter((line) => /^(Guard|GuardAt )/.test(line))).toEqual([
			"GuardAt 1 2; At 1 2",
			"Guard",
			"Guard",
			// A scroll only looks: it may land in a view-only app.
			"GuardAt 3 4 $true; At 3 4",
		]);
	});
});

describe("apps bots stay out of", () => {
	it("names a terminal, a script host, system tools and prompts, a password manager and the KnightCode app", () => {
		expect(keptOutApp("KnightCode")).toBe("the KnightCode app");
		expect(keptOutApp("WindowsTerminal")).toBe("a terminal");
		expect(keptOutApp("pwsh")).toBe("a terminal");
		expect(keptOutApp("pythonw3.12")).toBe("an app that runs scripts or commands");
		expect(keptOutApp("consent")).toBe("system settings or a security prompt");
		expect(keptOutApp("CredentialUIBroker")).toBe("system settings or a security prompt");
		expect(keptOutApp("1Password")).toBe("a password manager");
		for (const app of ["chrome", "msedge", "excel", "notepad", "explorer", "winword", "slack"])
			expect(keptOutApp(app), app).toBeUndefined();
	});
});

it("keeps bots out of crypto wallets, and lets them only look at and scroll browsers and code editors", () => {
	expect(keptOutApp("Exodus")).toBe("a crypto wallet");
	expect(keptOutApp("Ledger Live")).toBe("a crypto wallet");
	expect(viewOnlyApp("chrome")).toMatch(/a web browser/);
	expect(viewOnlyApp("Code")).toBe("a code editor that can run commands");
	expect(viewOnlyApp("notepad")).toBeUndefined();
	expect(keptOutApp("chrome")).toBeUndefined();
});

describe("the tools", () => {
	it("sends one encoded PowerShell script and reads the screenshot from output with stderr after it", async () => {
		const { look, act, commands } = toolsWith((command) =>
			command.startsWith("echo") ? "Windows_NT\r\n" : "1920x1080 1366x768\r\nQUJD\r\n#< CLIXML\r\n<Objs/>",
		);
		const seen = await look.execute({});
		expect(seen.output).toEqual([
			{ type: "text", text: "The owner's screen (1920x1080), shown at 1366x768; give positions in these pixels." },
			{ type: "image", data: "QUJD", mimeType: "image/jpeg" },
		]);
		await act.execute({ actions: [{ kind: "click", x: 1, y: 2 }] });
		// The system is asked once; each script goes encoded, so the shell reads none of it.
		expect(commands.filter((command) => command.startsWith("echo"))).toHaveLength(1);
		expect(commands.at(-1)).toMatch(
			/^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/,
		);
		expect(decoded(commands.at(-1)!)).toContain("At 1 2");
	});

	it("says which app stopped a step, whichever way the shell reports it", async () => {
		const stop = "STOPPED: a terminal (cmd) would get this step, and bots do not act there. Ask the owner to do it.";
		const { act } = toolsWith((command) => (command.startsWith("echo") ? "Windows_NT" : `${stop}\r\nAt line:9 char:1`));
		expect(await act.execute({ actions: [{ kind: "type", text: "dir" }] })).toEqual({
			isError: true,
			output: [{ type: "text", text: stop.slice("STOPPED: ".length) }],
		});
	});

	it("stops in front of the apps the owner keeps bots out of, read again before each step", async () => {
		expect(keptOutApp("Slack", ["slack"])).toBe("an app the owner keeps bots out of");
		expect(keptOutApp("slack-helper", ["slack"])).toBeUndefined();
		// The built-in reason wins for an app on both lists.
		expect(keptOutApp("cmd", ["cmd"])).toBe("a terminal");
		const lists = [["slack"], ["slack", "my app.v2+"]];
		const commands: string[] = [];
		const [look, act] = myScreenTools(
			async (_session, command) => {
				commands.push(command);
				return {
					ok: true,
					output: command.startsWith("echo") ? "Windows_NT" : "1920x1080 1366x768\nQUJD",
					exitCode: 0,
				};
			},
			async () => lists.shift() ?? [],
		) as unknown as Tool[];
		await look!.execute({});
		await act!.execute({ actions: [{ kind: "click", x: 1, y: 2 }] });
		const [first, second] = commands.filter((command) => !command.startsWith("echo")).map(decoded);
		expect(first).toContain("@('^slack$', 'an app the owner keeps bots out of')");
		expect(first).not.toContain("my app");
		// A name is matched as written: its dots and plus are not patterns.
		expect(second).toContain("@('^my app\\.v2\\+$', 'an app the owner keeps bots out of')");
	});

	it("says so on a computer that is not Windows", async () => {
		const { look } = toolsWith(() => "%OS%\n");
		expect(await look.execute({})).toMatchObject({
			isError: true,
			output: [{ text: expect.stringMatching(/Windows computers for now/) }],
		});
	});
});
