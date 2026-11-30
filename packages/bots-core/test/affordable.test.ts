// A request refused because the owner's balance cannot cover the most the model may write goes again once, asking
// for what the balance covers; any other error, or a refusal after the reply began, is left as it is.
import { type AssistantMessage, createAssistantMessageEventStream, type MutableModels } from "@knightcode/ai";
import { describe, expect, it } from "vitest";
import { affordable, affordableTokens } from "../src/bots/affordable.ts";

const REFUSED =
	"402 This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 106478.";

const message = (fields: Partial<AssistantMessage>) =>
	({ role: "assistant", content: [], ...fields }) as AssistantMessage;

/** A stand-in model: each request's answer by its call number, and the maxTokens each asked for. */
function stand(answers: Array<"refused" | "ok" | "other">) {
	const asked: Array<number | undefined> = [];
	const answer = (options?: { maxTokens?: number }) => {
		asked.push(options?.maxTokens);
		return answers[asked.length - 1] ?? "ok";
	};
	const models = {
		streamSimple: (_model: unknown, _context: unknown, options?: { maxTokens?: number }) => {
			const kind = answer(options);
			const stream = createAssistantMessageEventStream();
			const partial = message({});
			stream.push({ type: "start", partial } as never);
			if (kind === "ok") {
				stream.push({ type: "text_start", contentIndex: 0, partial } as never);
				stream.push({ type: "done", reason: "stop", message: message({ stopReason: "stop" }) } as never);
			} else
				stream.push({
					type: "error",
					reason: "error",
					error: message({ stopReason: "error", errorMessage: kind === "refused" ? REFUSED : "500 down" }),
				} as never);
			stream.end();
			return stream;
		},
		completeSimple: async (_model: unknown, _context: unknown, options?: { maxTokens?: number }) => {
			const kind = answer(options);
			return kind === "ok"
				? message({ stopReason: "stop" })
				: message({ stopReason: "error", errorMessage: kind === "refused" ? REFUSED : "500 down" });
		},
		getProviders: () => [],
	};
	return { models: affordable(models as unknown as MutableModels), asked };
}

const events = async (stream: AsyncIterable<{ type: string }>) => {
	const out: string[] = [];
	for await (const event of stream) out.push(event.type);
	return out;
};

describe("a request refused for the balance", () => {
	it("reads what the balance covers, with room to spare, and ignores other errors", () => {
		expect(affordableTokens(REFUSED)).toBe(95_830);
		expect(affordableTokens("500 down")).toBeUndefined();
		expect(affordableTokens("can only afford 100")).toBeUndefined();
	});

	it("streams the second request's reply, asked for what the balance covers", async () => {
		const { models, asked } = stand(["refused", "ok"]);
		const stream = models.streamSimple({} as never, {} as never, {});
		expect(await events(stream)).toEqual(["start", "text_start", "done"]);
		expect((await stream.result()).stopReason).toBe("stop");
		expect(asked).toEqual([undefined, 95_830]);
	});

	it("passes any other error through without asking again", async () => {
		const { models, asked } = stand(["other"]);
		const stream = models.streamSimple({} as never, {} as never, {});
		expect(await events(stream)).toEqual(["start", "error"]);
		expect(asked).toHaveLength(1);
	});

	it("asks a one-shot completion again too", async () => {
		const { models, asked } = stand(["refused", "ok"]);
		expect((await models.completeSimple({} as never, {} as never, {})).stopReason).toBe("stop");
		expect(asked).toEqual([undefined, 95_830]);
		expect(models.getProviders()).toEqual([]);
	});
});
