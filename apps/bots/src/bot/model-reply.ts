import type { AssistantMessage } from "@knightcode/ai";

/**
 * Fix up a model's finished reply before the harness classifies it.
 *
 * - An empty or thinking-only reply (stop, no words, no tool calls) becomes a retryable error, so the harness's retry
 *   policy asks again instead of the bot answering with nothing.
 * - Tool calls with an empty or repeated id get their own id: two calls sharing one would share one result slot.
 * - A content filter or a region refusal reads as what it is, not as a server error, and is not retried (the provider's
 *   own text could carry a status code the retry patterns match).
 */
export function guardModelReply(message: AssistantMessage): void {
	const seen = new Set<string>();
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		if (!block.id || seen.has(block.id)) block.id = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
		seen.add(block.id);
	}
	if (message.stopReason === "stop") {
		const said = message.content.some((block) => (block.type === "text" && block.text.trim() !== "") || block.type === "toolCall");
		if (!said) {
			message.stopReason = "error";
			// "ended without" is one of the harness's retryable patterns.
			message.errorMessage = "The model ended without a reply (an empty or thinking-only response)";
		}
		return;
	}
	if (message.stopReason !== "error" || !message.errorMessage) return;
	if (/content[_ -]?filter|content_policy|safety|SAFETY|PROHIBITED_CONTENT|RECITATION|blocked by|moderation/.test(message.errorMessage)) {
		message.errorMessage = "The provider's content filter blocked this reply";
	} else if (/unsupported_country|country, region|region is not supported|location is not supported|not available in your (?:country|region)/i.test(message.errorMessage)) {
		message.errorMessage = "The provider does not serve this region";
	}
}
