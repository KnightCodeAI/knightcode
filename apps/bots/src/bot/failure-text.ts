import { redactSecrets } from "../memory/redact.ts";

/**
 * A model's error as a person can read it in the chat: the message inside a provider's JSON answer when there is one
 * (`401: {"error":{"message":"…"}}` reads as the message), on one line, cut at a word instead of mid-word. Keys,
 * tokens and card numbers a provider echoes back are redacted first: the chat is no place for them.
 */
export function failureDetail(detail: string, max = 240): string {
	let text = redactSecrets(detail).replace(/\s+/g, " ").trim();
	// A block page from the provider's front door (a CDN refusing the connection) arrives as a whole HTML document:
	// its words say what happened; its markup and the visitor's IP do not belong in the chat.
	if (/^(?:\d{3}:?\s*)?(?:<!doctype html|<html)/i.test(text)) {
		const words = text
			.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
			.replace(/<[^>]*>/g, " ")
			.replace(/\[IP:[^\]]*\]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		text = `its server sent a web page instead of an answer${words ? `: ${words}` : ""}`;
	}
	const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
	let plain = text;
	if (inner) {
		try {
			plain = JSON.parse(`"${inner[1]}"`) as string;
		} catch {
			plain = inner[1]!;
		}
	}
	// The sentence around it ends with its own full stop.
	plain = plain.replace(/[.\s]+$/, "");
	if (plain.length <= max) return plain;
	const cut = plain.slice(0, max);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40))}…`;
}
