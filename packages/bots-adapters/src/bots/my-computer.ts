// run_on_my_computer (spec section 14): a shell command on the owner's own computer through the KnightCode desktop
// app, which asks the owner before the first command of a session. Copied from the Worker's BotObject
// (#myComputerTool); the command goes through the relay to whichever process holds the desktop's socket.
import { redactSecrets } from "@knightcode/bots-core/memory";
import type { ExecResult } from "@knightcode/bots-core/desktop";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";

/** The tool; `exec` runs a command in `session` (one per build of the tools, so the desktop asks again later). */
export function myComputerTool(exec: (session: string, command: string) => Promise<ExecResult>): ToolRegistration {
	const session = crypto.randomUUID();
	return defineTool({
		name: "run_on_my_computer",
		description:
			"Run a shell command on the owner's own computer through the KnightCode desktop app. The owner is asked before the first command; it fails when the computer is offline.",
		deferred: true,
		parameters: obj({ command: str() }),
		execute: async (args) => {
			const result = await exec(session, args.command);
			const text = result.ok
				? `exit ${result.exitCode}\n${redactSecrets(result.output).slice(0, 20_000)}`
				: result.error;
			return {
				output: [{ type: "text" as const, text }],
				...(result.ok && result.exitCode === 0 ? {} : { isError: true }),
			};
		},
	}) as ToolRegistration;
}
