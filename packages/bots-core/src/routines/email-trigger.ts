// Mail to a bot's own address (spec sections 10 and 12), optionally filtered by sender. By default only mail that
// passes SPF or DKIM fires a routine; the receiving server's Authentication-Results header says which passed. Copied
// from the Worker's routines/email-trigger.ts; the mail arrives raw from the forwarding Worker, so its headers are
// read here.
import type { Trigger } from "@knightcode/bots-protocol";
import { mailHeaders, mailText } from "../mail/mail.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

/** Whether SPF or DKIM passed, from Authentication-Results. */
export function authenticated(headers: Map<string, string>): boolean {
	const results = headers.get("authentication-results") ?? "";
	return /\bspf=pass\b/i.test(results) || /\bdkim=pass\b/i.test(results);
}

/** The address part of "Name <a@b.c>". */
export const addressOf = (value: string) => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

/** A mail to the bot `botId` as a routine event (routed by the bot: any of its addresses delivers). */
export function mailEvent(mail: { from: string; raw: string }, botId: string): TriggerEvent {
	const headers = mailHeaders(mail.raw);
	const subject = headers.get("subject") ?? "(no subject)";
	const from = addressOf(mail.from);
	const text = mailText(mail.raw.slice(0, 2_000_000)).slice(0, 200_000);
	return {
		kind: "email",
		routeKey: botId,
		title: `Email from ${from}: ${subject}`.slice(0, 200),
		text: asOutsideText(`an email from ${from}`, `From: ${from}\nSubject: ${subject}\n\n${text}`),
		fields: { from, subject },
		...(authenticated(headers) ? {} : { unauthenticated: true }),
	};
}

export const emailMatches: TriggerMatch<"email"> = (trigger: Extract<Trigger, { kind: "email" }>, event) => {
	if (event.unauthenticated && !trigger.allowUnauthenticated) return false;
	if (
		trigger.from &&
		addressOf(trigger.from) !== event.fields.from &&
		!event.fields.from?.endsWith(`@${trigger.from.replace(/^@/, "")}`)
	)
		return false;
	return true;
};
