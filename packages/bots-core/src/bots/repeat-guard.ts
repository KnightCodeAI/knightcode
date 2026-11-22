// Stops a bot going round in circles: the same tool call with the same arguments that keeps giving the same result is
// refused after a few rounds, with a message that tells the model to change course. A different call, or the same call
// with a new result (a page that finally loaded), starts the count again. The count lives for one run. Copied from the
// Worker's tools/repeat-guard.ts unchanged.
import type { ToolRegistration } from "@knightcode/durable";

/** Identical calls with identical results that run before the next one is refused. */
export const REPEAT_LIMIT = 3;
/** Refusals in a row after which the bot is told to stop and report instead of trying again. */
const GIVE_UP_AFTER = 2;

export class RepeatGuard {
	#last: { key: string; result: string; count: number; refused: number } | undefined;

	/** A new run starts with a clean count. */
	reset(): void {
		this.#last = undefined;
	}

	wrap(tool: ToolRegistration): ToolRegistration {
		const execute = tool.execute as (...args: unknown[]) => Promise<{ output?: unknown; isError?: boolean }>;
		return {
			...tool,
			execute: (async (...args: unknown[]) => {
				const key = `${tool.name}\n${stable(args[0])}`;
				const last = this.#last;
				if (last && last.key === key && last.count >= REPEAT_LIMIT) {
					last.refused += 1;
					const text =
						last.refused >= GIVE_UP_AFTER
							? `Not run: ${tool.name} has been refused ${last.refused} times for repeating. Stop calling it. Tell the owner what you tried and what is blocking you.`
							: `Not run: you made this exact ${tool.name} call ${last.count} times and got the same result each time. Repeating it will not change anything. Try a different approach, or tell the owner what is blocking you.`;
					return { output: [{ type: "text", text }], isError: true };
				}
				const count = (signature: string) => {
					if (this.#last && this.#last.key === key && this.#last.result === signature) this.#last.count += 1;
					else this.#last = { key, result: signature, count: 1, refused: 0 };
				};
				let result: Awaited<ReturnType<typeof execute>>;
				try {
					result = await execute(...args);
				} catch (error) {
					// A tool that fails by throwing (a missing file) is the commonest loop: its error is its result.
					count(`error:${error instanceof Error ? error.message : String(error)}`.slice(0, 20_000));
					throw error;
				}
				count(stable(result?.output).slice(0, 20_000));
				return result;
			}) as ToolRegistration["execute"],
		} as ToolRegistration;
	}
}

/** JSON with object keys in order, so the same arguments always read the same. */
function stable(value: unknown): string {
	return (
		JSON.stringify(value, (_key, inner: unknown) =>
			inner && typeof inner === "object" && !Array.isArray(inner)
				? Object.fromEntries(
						Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
					)
				: inner,
		) ?? ""
	);
}
