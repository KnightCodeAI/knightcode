// The owner's own screen through the KnightCode desktop app: my_screen shows it, my_screen_act clicks, types, presses
// keys and scrolls on it, then shows it again. Both run as commands through the desktop's command link (the same one
// run_on_my_computer uses), so the desktop asks the owner before the first one of a session and needs no new build:
// each call is one PowerShell script, sent encoded so nothing in it is read by the shell. Windows only for now; on
// another system the tools say so. Coordinates are the screenshot's pixels; the script scales them to the screen.
// Before each step the script looks at the app it would land in (the window under a click or scroll, the app in front
// for typing and keys) and stops in front of a terminal or script host, system settings or a security prompt, a
// password manager, or the KnightCode app itself, where a bot could answer its own requests; and in front of any app
// the owner listed in Settings, read again before each step.
import type { ExecResult } from "@knightcode/bots-core/desktop";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, bool, lit, num, obj, opt, str, union } from "@knightcode/schema";

/** The widest screenshot sent to the model; a wider screen is scaled down, and clicks scaled back up. */
const SHOT_WIDTH = 1366;
const ACTIONS_MAX = 20;
const TYPED_MAX = 1_000;

/** Apps a bot's steps stop in front of, by Windows process name (lower case), and what each is. */
export const KEPT_OUT_APPS: readonly (readonly [RegExp, string])[] = [
	[/^(knightcode|electron)$/, "the KnightCode app"],
	[
		/^(cmd|powershell|powershell_ise|pwsh|windowsterminal|wt|conhost|openconsole|wsl|wslhost|bash|mintty|wezterm-gui|alacritty)$/,
		"a terminal",
	],
	[/^(wscript|cscript|mshta|rundll32|regsvr32|pythonw?[\d.]*|node)$/, "an app that runs scripts or commands"],
	[
		/^(taskmgr|regedit|mmc|control|systemsettings|consent|credentialuibroker|logonui|lockapp|sechealthui|securityhealthsystray|gpedit|msconfig|services|quickassist|msra|mstsc|perfmon|resmon|eventvwr|useraccountcontrolsettings|netplwiz)$/,
		"system settings or a security prompt",
	],
	[
		/^(1password|bitwarden|keepass|keepassxc|lastpass|dashlane|keeper.*|enpass|nordpass|roboform.*|protonpass|proton pass)$/,
		"a password manager",
	],
	[/^(ledger live|exodus|electrum.*|trezor suite|.*wallet.*)$/, "a crypto wallet"],
];

/**
 * Apps a bot may look at and scroll on the owner's screen but not click, type or press keys in: a click or a keystroke
 * there could open any site signed in as the owner, or run a command.
 */
export const VIEW_ONLY_APPS: readonly (readonly [RegExp, string])[] = [
	[
		/^(chrome|msedge|firefox|brave|opera|vivaldi|arc|librewolf|zen|chromium|iexplore|waterfox|thorium)$/,
		"a web browser (use your own computer's browser for websites)",
	],
	[
		/^(code|code - insiders|cursor|windsurf|zed|devenv|idea64|pycharm64|webstorm64|rider64|clion64|goland64|phpstorm64|rubymine64|datagrip64|sublime_text)$/,
		"a code editor that can run commands",
	],
];

/** What an app the owner listed is called when a step stops in front of it. */
export const OWNER_KEPT_OUT = "an app the owner keeps bots out of";

/** What `process` is when a bot's steps stop in front of it (`own`: the owner's list); undefined for any other app. */
export function keptOutApp(process: string, own: readonly string[] = []): string | undefined {
	const name = process.trim().toLowerCase();
	return (
		KEPT_OUT_APPS.find(([pattern]) => pattern.test(name))?.[1] ?? (own.includes(name) ? OWNER_KEPT_OUT : undefined)
	);
}

/** What `process` is when a bot may only look at it (VIEW_ONLY_APPS); undefined for any other app. */
export function viewOnlyApp(process: string): string | undefined {
	const name = process.trim().toLowerCase();
	return VIEW_ONLY_APPS.find(([pattern]) => pattern.test(name))?.[1];
}

/** One step on the owner's screen. */
export type ScreenAction =
	| { kind: "click"; x: number; y: number; button?: "left" | "right"; double?: boolean }
	| { kind: "type"; text: string }
	| { kind: "key"; key: string; modifiers?: ("ctrl" | "shift" | "alt")[] }
	| { kind: "scroll"; x: number; y: number; amount: number }
	| { kind: "wait"; ms: number };

/**
 * The two tools; `exec` runs a command on the owner's computer in `session`, and `keptOut` reads the apps the owner
 * keeps bots out of (process names, as the account holds them).
 */
export function myScreenTools(
	exec: (session: string, command: string) => Promise<ExecResult>,
	keptOut: () => Promise<readonly string[]> = async () => [],
): ToolRegistration[] {
	const session = crypto.randomUUID();
	let windows: boolean | undefined;
	const onWindows = async () => {
		// cmd answers "Windows_NT"; a POSIX shell leaves %OS% as it is.
		if (windows === undefined) {
			const probe = await exec(session, "echo %OS%");
			if (!probe.ok) return probe;
			windows = probe.output.includes("Windows_NT");
		}
		return windows;
	};
	const look = async (prelude: string) => {
		const system = await onWindows();
		if (typeof system !== "boolean") return said(system.error, true);
		if (!system) return said("Using the screen works on Windows computers for now; here use run_on_my_computer.", true);
		const result = await exec(session, powershell(`${prelude}\n${SHOT}`, await keptOut()));
		// A step that stopped in front of a kept-out app says so, whichever way the shell reported it.
		const stopped = /STOPPED: ([^\r\n]*)/.exec(result.ok ? result.output : result.error);
		if (stopped) return said(stopped[1]!, true);
		if (!result.ok) return said(result.error, true);
		// stderr follows stdout in the output, so the size line is found, not assumed to be last.
		const lines = result.output.split(/\r?\n/);
		const at = lines.findIndex((line) => /^\d+x\d+ \d+x\d+$/.test(line.trim()));
		const size = at >= 0 ? lines[at]!.trim() : undefined;
		const data = at >= 0 ? lines[at + 1]?.trim() : undefined;
		if (!size || !data) return said(`The screen could not be read: ${result.output.slice(0, 500)}`, true);
		const [screen, image] = size.split(" ");
		return {
			output: [
				{
					type: "text" as const,
					text: `The owner's screen (${screen}), shown at ${image}; give positions in these pixels.`,
				},
				{ type: "image" as const, data, mimeType: "image/jpeg" },
			],
		};
	};
	return [
		defineTool({
			name: "my_screen",
			description:
				"See the owner's own computer screen (the main display) through the KnightCode desktop app. The owner is asked before the first use; it fails when their computer is offline.",
			deferred: true,
			parameters: obj({}),
			execute: () => look(""),
		}) as ToolRegistration,
		defineTool({
			name: "my_screen_act",
			description: `Act on the owner's own screen, then see it again: up to ${ACTIONS_MAX} steps in order. click (x, y in the last my_screen picture's pixels; button, double), type (text into what has focus), key (enter, tab, escape, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1-f12 or one letter; modifiers ctrl, shift, alt), scroll (at x, y; amount: positive up, negative down), wait (ms). Look with my_screen first. Steps stop in front of a terminal, system settings or a security prompt, a password manager, a crypto wallet, the KnightCode app or an app the owner keeps bots out of; in a web browser or a code editor you may only look and scroll. Ask the owner to do those.`,
			deferred: true,
			parameters: obj({
				actions: arr(
					obj({
						kind: union([lit("click"), lit("type"), lit("key"), lit("scroll"), lit("wait")]),
						x: opt(num()),
						y: opt(num()),
						button: opt(union([lit("left"), lit("right")])),
						double: opt(bool()),
						text: opt(str()),
						key: opt(str()),
						modifiers: opt(arr(union([lit("ctrl"), lit("shift"), lit("alt")]))),
						amount: opt(num()),
						ms: opt(num()),
					}),
				),
			}),
			execute: async ({ actions }) => {
				let script: string;
				try {
					script = actScript(actions as ScreenAction[]);
				} catch (error) {
					return said(error instanceof Error ? error.message : String(error), true);
				}
				return look(script);
			},
		}) as ToolRegistration,
	];
}

const said = (text: string, isError = false) => ({
	output: [{ type: "text" as const, text }],
	...(isError ? { isError: true } : {}),
});

/** A PowerShell script as one command: encoded (UTF-16LE base64), so cmd reads none of it. */
function powershell(script: string, own: readonly string[]): string {
	const encoded = Buffer.from(`${setup(own)}\n${script}`, "utf16le").toString("base64");
	return `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

/** A PowerShell single-quoted string. */
const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** A regular expression that matches `name` exactly. */
const exactly = (name: string) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;

/**
 * Real screen pixels (not DPI-scaled ones), the screen's size, the screenshot's scale, and the kept-out apps check:
 * the built-in ones, then the owner's (`own`).
 */
const setup = (own: readonly string[]) => `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace KC -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(int flags, int dx, int dy, int data, int extra);
[StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(P p);
[DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
'@
[void][KC.U]::SetProcessDPIAware()
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$s = [Math]::Min(1.0, ${SHOT_WIDTH} / $b.Width)
function At($x, $y) { [void][KC.U]::SetCursorPos([int]($b.X + $x / $s), [int]($b.Y + $y / $s)) }
$Kept = @(${[
	...KEPT_OUT_APPS.map(([pattern, what]) => [pattern.source, what] as const),
	...own.map((name) => [exactly(name), OWNER_KEPT_OUT] as const),
]
	.map(([pattern, what]) => `@(${quoted(pattern)}, ${quoted(what)})`)
	.join(", ")})
$View = @(${VIEW_ONLY_APPS.map(([pattern, what]) => `@(${quoted(pattern.source)}, ${quoted(what)})`).join(", ")})
function AppOf($h) { $id = [uint32]0; [void][KC.U]::GetWindowThreadProcessId($h, [ref]$id); try { (Get-Process -Id $id -ErrorAction Stop).ProcessName.ToLower() } catch { '' } }
function Check($name, $look) { foreach ($k in $Kept) { if ($name -match $k[0]) { throw "STOPPED: $($k[1]) ($name) would get this step, and bots do not act there. Ask the owner to do it." } }; if (-not $look) { foreach ($k in $View) { if ($name -match $k[0]) { throw "STOPPED: $($k[1]) ($name) would get this step, and bots only look at it, or scroll it, on the owner's screen. Ask the owner to do it." } } } }
function Guard { Check (AppOf ([KC.U]::GetForegroundWindow())) $false }
function GuardAt($x, $y, $look = $false) { $p = New-Object 'KC.U+P'; $p.X = [int]($b.X + $x / $s); $p.Y = [int]($b.Y + $y / $s); Check (AppOf ([KC.U]::GetAncestor([KC.U]::WindowFromPoint($p), 2))) $look }`;

/** The screen as a JPEG at most SHOT_WIDTH wide: "<screen> <image>" sizes, then the base64. */
const SHOT = `Start-Sleep -Milliseconds 300
$full = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($full)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$w = [int]($b.Width * $s); $h = [int]($b.Height * $s)
$shot = New-Object System.Drawing.Bitmap $full, $w, $h
$m = New-Object System.IO.MemoryStream
$shot.Save($m, [System.Drawing.Imaging.ImageFormat]::Jpeg)
"$($b.Width)x$($b.Height) $($w)x$($h)"
[Convert]::ToBase64String($m.ToArray())`;

const KEYS: Record<string, string> = {
	enter: "{ENTER}",
	tab: "{TAB}",
	escape: "{ESC}",
	backspace: "{BACKSPACE}",
	delete: "{DEL}",
	up: "{UP}",
	down: "{DOWN}",
	left: "{LEFT}",
	right: "{RIGHT}",
	home: "{HOME}",
	end: "{END}",
	pageup: "{PGUP}",
	pagedown: "{PGDN}",
	space: " ",
};
const MODIFIERS = { ctrl: "^", shift: "+", alt: "%" } as const;

/** Text for SendKeys: its special characters braced, so they are typed as they are. */
const sendKeysText = (text: string) =>
	text.replace(/[+^%~(){}[\]]/g, (char) => `{${char}}`).replace(/\r?\n/g, "{ENTER}");

/** The steps as PowerShell lines; throws, saying what is wrong, for a step that cannot be done. */
export function actScript(actions: readonly ScreenAction[]): string {
	if (actions.length === 0 || actions.length > ACTIONS_MAX) throw new Error(`Give 1 to ${ACTIONS_MAX} steps.`);
	// A scroll only looks: it may land in a view-only app; a click may not.
	const point = (action: { x?: number; y?: number }, look = false) => {
		if (!Number.isFinite(action.x) || !Number.isFinite(action.y)) throw new Error("A click or scroll needs x and y.");
		const at = `${Math.round(action.x!)} ${Math.round(action.y!)}`;
		// The window under the point is the one the click or scroll lands in.
		return `GuardAt ${at}${look ? " $true" : ""}; At ${at}`;
	};
	const lines: string[] = [];
	for (const action of actions) {
		switch (action.kind) {
			case "click": {
				const [down, up] = action.button === "right" ? [0x08, 0x10] : [0x02, 0x04];
				lines.push(point(action));
				for (let n = 0; n < (action.double ? 2 : 1); n++)
					lines.push(`[KC.U]::mouse_event(${down}, 0, 0, 0, 0); [KC.U]::mouse_event(${up}, 0, 0, 0, 0)`);
				break;
			}
			case "type": {
				const text = action.text ?? "";
				if (!text || text.length > TYPED_MAX) throw new Error(`Type 1 to ${TYPED_MAX} characters at a time.`);
				lines.push("Guard", `[System.Windows.Forms.SendKeys]::SendWait(${quoted(sendKeysText(text))})`);
				break;
			}
			case "key": {
				const name = (action.key ?? "").toLowerCase();
				const code =
					KEYS[name] ??
					(/^f([1-9]|1[0-2])$/.test(name) ? `{${name.toUpperCase()}}` : /^[a-z0-9]$/.test(name) ? name : undefined);
				if (!code) throw new Error(`${action.key} is not a key these steps press.`);
				// Ctrl+Esc opens Start and Ctrl+Shift+Esc Task Manager: Windows' own tools, which bots stay out of.
				if (name === "escape" && action.modifiers?.includes("ctrl"))
					throw new Error("That shortcut opens Windows' own tools; ask the owner to do that step.");
				const held = (action.modifiers ?? []).map((modifier) => MODIFIERS[modifier]).join("");
				lines.push("Guard", `[System.Windows.Forms.SendKeys]::SendWait(${quoted(held ? `${held}(${code})` : code)})`);
				break;
			}
			case "scroll":
				lines.push(
					point(action, true),
					`[KC.U]::mouse_event(0x0800, 0, 0, ${Math.round((action.amount ?? -3) * 120)}, 0)`,
				);
				break;
			case "wait":
				lines.push(`Start-Sleep -Milliseconds ${Math.min(Math.max(Math.round(action.ms ?? 500), 0), 10_000)}`);
				break;
		}
		lines.push("Start-Sleep -Milliseconds 80");
	}
	return lines.join("\n");
}
