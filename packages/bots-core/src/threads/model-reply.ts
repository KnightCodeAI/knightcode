// What the bot's replies are checked for before the harness classifies them, and the words a card-raising tool returns.
// Copied from the Worker's bot/model-reply.ts unchanged.
import type { AssistantMessage } from "@knightcode/ai";

/**
 * Fix up a model's finished reply before the harness classifies it.
 *
 * - An empty or thinking-only reply (stop, no words, no tool calls) becomes a retryable error, so the harness's retry
 *   policy asks again instead of the bot answering with nothing. Not when `waitingForOwner`: right after a card that
 *   waits for the owner (ask_owner, request_takeover) the bot was told to end its turn, and silence is the answer.
 * - Tool calls with an empty or repeated id get their own id: two calls sharing one would share one result slot.
 * - A content filter or a region refusal reads as what it is, not as a server error, and is not retried (the provider's
 *   own text could carry a status code the retry patterns match).
 */
/** What every tool that put up a card waiting for the owner returns: the bot ends its turn and waits. */
export const ASKED_OWNER = "Asked. End your turn now; the owner's answer arrives as your next message.";

/** What an action waiting for the owner's approval returns: the card is the message, so the bot adds none. */
export const APPROVAL_WAITING =
	"Waiting for the owner's approval: a card shows them this action. Carry on with other work if there is any (do not try this action another way); otherwise end your turn without a reply.";

/**
 * Whether a card for the owner went up since the owner last spoke: the bot may make a call or two after it (a status
 * line), and the card is still the question.
 */
export function askedOwner(messages: readonly { role: string; content?: unknown }[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "user") return false;
		if (message.role !== "toolResult") continue;
		const blocks = Array.isArray(message.content) ? (message.content as { type?: string; text?: string }[]) : [];
		if (
			blocks.some(
				(block) =>
					block.type === "text" && (block.text?.includes(ASKED_OWNER) || block.text?.includes(APPROVAL_WAITING)),
			)
		)
			return true;
	}
	return false;
}

export function guardModelReply(message: AssistantMessage, waitingForOwner = false): void {
	const seen = new Set<string>();
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		if (!block.id || seen.has(block.id)) block.id = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
		seen.add(block.id);
	}
	if (message.stopReason === "stop") {
		// Right after a card that waits for the owner the card is the question: words beside it only say it again.
		if (waitingForOwner && !message.content.some((block) => block.type === "toolCall"))
			message.content = message.content.filter((block) => block.type !== "text");
		const said = message.content.some(
			(block) => (block.type === "text" && block.text.trim() !== "") || block.type === "toolCall",
		);
		if (!said && !waitingForOwner) {
			message.stopReason = "error";
			// "ended without" is one of the harness's retryable patterns.
			message.errorMessage = "The model ended without a reply (an empty or thinking-only response)";
		}
		return;
	}
	if (message.stopReason !== "error" || !message.errorMessage) return;
	if (
		/content[_ -]?filter|content_policy|safety|SAFETY|PROHIBITED_CONTENT|RECITATION|blocked by|moderation/.test(
			message.errorMessage,
		)
	) {
		message.errorMessage = "The provider's content filter blocked this reply";
	} else if (
		/unsupported_country|country, region|region is not supported|location is not supported|not available in your (?:country|region)/i.test(
			message.errorMessage,
		)
	) {
		message.errorMessage = "The provider does not serve this region";
	}
}

/** A provider refusing earlier reasoning it cannot read: a signature bound elsewhere, or content it cannot decrypt. */
const UNREADABLE_REASONING =
	/invalid `?signature`? in `?thinking`? block|bound to a different conversation|invalid_encrypted_content|encrypted content .{0,60}could not be (?:decrypted|verified)/i;
/** Plain reasoning, tagged with the field it arrived in: any provider can read it back. */
const PLAIN_REASONING = /^reasoning(_content|_text)?$/;

/**
 * Signed or encrypted reasoning can only be read back by the upstream that wrote it. A model router may send a run's
 * next call to another upstream, which then refuses the whole request. When that happens the reply is turned into a
 * retryable error and, until the run answers, requests leave that reasoning out (plain reasoning stays).
 */
export function reasoningGuard() {
	let leaveOut = false;
	return {
		/** For beforeRequest. */
		messages<M extends { role: string; content: unknown }>(messages: readonly M[]): readonly M[] {
			if (!leaveOut) return messages;
			return messages.map((message) => {
				if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
				const blocks = message.content as { type: string; redacted?: boolean; thinkingSignature?: string }[];
				const kept = blocks.filter(
					(block) =>
						block.type !== "thinking" ||
						!(block.redacted || (block.thinkingSignature && !PLAIN_REASONING.test(block.thinkingSignature))),
				);
				return kept.length === blocks.length ? message : { ...message, content: kept };
			});
		},
		/** For afterResponse. */
		response(message: AssistantMessage): void {
			if (message.stopReason === "stop" || message.stopReason === "length") leaveOut = false;
			// Refused again with the reasoning already left out: the error stands as it is.
			if (message.stopReason !== "error" || leaveOut || !UNREADABLE_REASONING.test(message.errorMessage ?? "")) return;
			leaveOut = true;
			// "ended without" is one of the harness's retryable patterns.
			message.errorMessage =
				"The provider could not read this conversation's earlier reasoning, so the request ended without a reply";
		},
	};
}
