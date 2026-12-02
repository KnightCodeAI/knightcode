// Helpers (spec section 11): short-lived parallel workers a bot starts. Each shows as a card (Running, Completed,
// Failed). A helper is a child conversation owned by the tool call, with no memory or chat of its own and none of the
// bot-management or bot-messaging tools; it inherits the parent's provenance (section 24). Copied from the Worker's
// team/helpers.ts unchanged.
import { configure, defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str } from "@knightcode/schema";
import { FLEET_TOOL_NAMES } from "./fleet.ts";

/** Tools a helper never gets: management, messaging other bots, starting more helpers, and memory writes. */
export const HELPER_EXCLUDED = new Set([
	...FLEET_TOOL_NAMES,
	"message_bot",
	"start_helper",
	"save_note",
	"site_note",
	"forget_note",
	"my_routines",
	"update_bot",
]);

/** The parent's tools a helper keeps. */
export const helperTools = (tools: readonly ToolRegistration[]) =>
	tools.filter((tool) => !HELPER_EXCLUDED.has(tool.name));

export interface HelperRole {
	name: string;
	description: string;
	instructions: string;
}

/** The task as the helper gets it: with the named preset's instructions in front, or a refusal naming the presets there are. */
export function helperTask(
	task: string,
	presetName: string | undefined,
	presets: readonly HelperRole[],
): { task: string } | { error: string } {
	if (!presetName?.trim()) return { task };
	const preset = presets.find((candidate) => candidate.name.toLowerCase() === presetName.trim().toLowerCase());
	if (!preset)
		return {
			error: presets.length
				? `There is no helper preset "${presetName}". The presets are: ${presets.map((candidate) => candidate.name).join(", ")}.`
				: "There are no helper presets. Start the helper with a task alone.",
		};
	return {
		task: `You are working as the "${preset.name}" helper. Follow these instructions for the task below.\n\n${preset.instructions}\n\nYour task:\n${task}`,
	};
}

/** The helper's card in the chat: posted running, changed in place when it ends. */
export type HelperCardUpdate = (
	helperId: string,
	card: { title: string; state: "running" | "completed" | "failed"; result?: string },
) => Promise<void>;

export function startHelperTool(deps: {
	tools: () => readonly ToolRegistration[];
	inherit(childKey: string): Promise<void>;
	presets?: () => Promise<readonly HelperRole[]>;
	card?: HelperCardUpdate;
}) {
	return defineTool({
		name: "start_helper",
		description:
			"Hand a self-contained task to a short-lived helper and get its answer back. `preset` gives the helper one of the owner's helper presets as its role (list_abilities names them).",
		parameters: obj({ task: str(), preset: opt(str({ description: "The name of a helper preset" })) }),
		replay: "safe",
		execute: async (args, api, context) => {
			const given = helperTask(args.task, args.preset, args.preset ? ((await deps.presets?.()) ?? []) : []);
			if ("error" in given) return { output: [{ type: "text" as const, text: given.error }], isError: true };
			const removed = deps.tools().filter((tool) => HELPER_EXCLUDED.has(tool.name));
			const childId = await api.commit(async (tx) => {
				// The ownership index remembers the child, so a rerun reuses it.
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				if (existing !== undefined) return existing.id;
				const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
				await configure(tx, created.id, { tools: { remove: removed } });
				return created.id;
			}, context);
			await deps.inherit(String(childId));
			const title = (args.preset ? `${args.preset}: ${args.task}` : args.task).slice(0, 200);
			const card = (state: "running" | "completed" | "failed", result?: string) =>
				deps.card?.(String(childId), { title, state, ...(result ? { result: result.slice(0, 2000) } : {}) });
			await api.details({ helper: String(childId), status: "running" }, context);
			await card("running");
			const child = await api.conversation(childId, context);
			if (!child) {
				await card("failed");
				return { output: [{ type: "text" as const, text: "The helper could not start." }], isError: true };
			}
			let text: string;
			try {
				const submission = await child.submit(
					{ type: "input", content: given.task, requestId: `helper:${api.taskId}` },
					context,
				);
				const settled = await submission.wait(context);
				await api.details(
					{ helper: String(childId), status: settled.status === "done" ? "completed" : "failed" },
					context,
				);
				if (settled.status !== "done" || settled.type !== "input") {
					await card("failed");
					return { output: [{ type: "text" as const, text: "The helper did not finish." }], isError: true };
				}
				// A tool's handle on the child can submit but not read history; the answer entry is read by id.
				const answer = await api.commit((tx) => tx.entry(settled.answer), context);
				const message = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
				text =
					(message?.content ?? [])
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("") || "(no answer)";
			} catch (error) {
				await card("failed");
				throw error;
			}
			await card("completed", text);
			return { output: [{ type: "text" as const, text }] };
		},
	});
}
