// A request asks the model for as much output as it may write. When a provider refuses it because the owner's balance
// cannot cover that much ("This request requires more credits, or fewer max_tokens ... can only afford 106478"), the
// same request goes once more asking for a little less than the balance covers, so a low balance still gets answers
// and long outputs still have room when the balance allows. Only a refusal before any of the reply is retried.
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type MutableModels,
} from "@knightcode/ai";

const AFFORD = /can only afford (\d+)/i;
/** Below this the reply would be too short to be worth a second request. */
const MIN_TOKENS = 256;

/** The output to ask for after a refusal for the balance, or undefined for any other error. */
export function affordableTokens(message: string | undefined): number | undefined {
	const tokens = Number(AFFORD.exec(message ?? "")?.[1]);
	if (!Number.isFinite(tokens)) return undefined;
	// Some room under the figure the provider gave: prices round, and the input is charged too.
	const asked = Math.floor(tokens * 0.9);
	return asked >= MIN_TOKENS ? asked : undefined;
}

/** `start(undefined)` is the request as made; `start(n)` the same request asking for at most `n` tokens. */
function retried(start: (maxTokens?: number) => AssistantMessageEventStream): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void (async () => {
		const held: AssistantMessageEvent[] = [];
		let passing = false;
		for await (const event of start()) {
			if (passing) {
				out.push(event);
				continue;
			}
			if (event.type === "error") {
				const fit = affordableTokens(event.error.errorMessage);
				if (fit) {
					for await (const again of start(fit)) out.push(again);
					out.end();
					return;
				}
			}
			// Nothing reaches the reader until the request is known not to be refused for the balance.
			if (event.type === "start") {
				held.push(event);
				continue;
			}
			for (const early of held.splice(0)) out.push(early);
			passing = true;
			out.push(event);
		}
		for (const early of held.splice(0)) out.push(early);
		out.end();
	})().catch(() => out.end());
	return out;
}

async function completed(
	first: Promise<AssistantMessage>,
	again: (maxTokens: number) => Promise<AssistantMessage>,
): Promise<AssistantMessage> {
	const reply = await first;
	const fit = reply.stopReason === "error" ? affordableTokens(reply.errorMessage) : undefined;
	return fit ? again(fit) : reply;
}

/** `models`, with a request refused for the balance asked again for what the balance covers. */
export function affordable<T extends MutableModels>(models: T): T {
	return new Proxy(models, {
		get(target, prop, receiver) {
			const asking = <O extends object | undefined>(options: O, maxTokens?: number) =>
				(maxTokens ? { ...options, maxTokens } : options) as O;
			if (prop === "stream")
				return ((model, context, options) =>
					retried((max) => target.stream(model, context, asking(options, max)))) as T["stream"];
			if (prop === "streamSimple")
				return ((model, context, options) =>
					retried((max) => target.streamSimple(model, context, asking(options, max)))) as T["streamSimple"];
			if (prop === "complete")
				return ((model, context, options) =>
					completed(target.complete(model, context, options), (max) =>
						target.complete(model, context, asking(options, max)),
					)) as T["complete"];
			if (prop === "completeSimple")
				return ((model, context, options) =>
					completed(target.completeSimple(model, context, options), (max) =>
						target.completeSimple(model, context, asking(options, max)),
					)) as T["completeSimple"];
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
