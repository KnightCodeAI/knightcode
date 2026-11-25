// The owner's screen through the desktop app: steps become one PowerShell script (coordinates scaled from the
// screenshot, text typed literally), a system that is not Windows is told so, and the screenshot is read from output
// that has stderr after it.
import { describe, expect, it } from "vitest";
import { actScript, myScreenTools } from "../src/bots/my-screen.ts";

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
	});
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

	it("says so on a computer that is not Windows", async () => {
		const { look } = toolsWith(() => "%OS%\n");
		expect(await look.execute({})).toMatchObject({
			isError: true,
			output: [{ text: expect.stringMatching(/Windows computers for now/) }],
		});
	});
});
