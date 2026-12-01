// Answer cards: a reply's ```card block, which the chat draws as a card and a chat app gets as text. Kinds: items (a
// list, or tiles for two to six short options, optionally ranked), compare (two to four options side by side, row by
// row, with the better value and the recommended option marked), facts (a few labelled details, such as a booking),
// schedule (times in order, such as a day's plan) and draft (a message the owner can send as it is: its Send it button
// replies "Send it"). With `pick`, each item or option becomes an answer the owner taps, sent as their reply. Any card
// may name its sources and when its figures were true (asOf). A block that is not a card stays code.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const text = (max: number) => Type.String({ minLength: 1, maxLength: max });
const Pick = Type.Object({ question: text(300) });
/** Where a card's figures came from, and when they were true: shown under every kind. */
const Sourced = {
	sources: Type.Optional(Type.Array(Type.Object({ title: text(120), url: text(2048) }), { maxItems: 6 })),
	asOf: Type.Optional(text(60)),
};

export const ItemsCardSchema = Type.Object({
	kind: Type.Literal("items"),
	title: text(120),
	layout: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("tiles")])),
	ranked: Type.Optional(Type.Boolean()),
	items: Type.Array(
		Type.Object({
			title: text(120),
			sub: Type.Optional(text(160)),
			/** A short figure on the right: "€125", "4.6 ★". */
			value: Type.Optional(text(40)),
			/** One or two words: "Top pick", "Cheapest". */
			badge: Type.Optional(text(24)),
			url: Type.Optional(text(2048)),
		}),
		{ minItems: 1, maxItems: 12 },
	),
	pick: Type.Optional(Pick),
	note: Type.Optional(text(240)),
	...Sourced,
});

export const CompareCardSchema = Type.Object({
	kind: Type.Literal("compare"),
	title: text(120),
	columns: Type.Array(Type.Object({ label: text(60), sub: Type.Optional(text(60)) }), { minItems: 2, maxItems: 4 }),
	rows: Type.Array(
		Type.Object({
			label: text(60),
			values: Type.Array(text(80), { minItems: 2, maxItems: 4 }),
			/** The column with the better value. */
			best: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
		}),
		{ minItems: 1, maxItems: 12 },
	),
	/** The recommended column. */
	winner: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
	/** The one-line recommendation, shown first. */
	verdict: Type.Optional(text(240)),
	pick: Type.Optional(Pick),
	...Sourced,
});

export const FactsCardSchema = Type.Object({
	kind: Type.Literal("facts"),
	title: text(120),
	facts: Type.Array(Type.Object({ label: text(60), value: text(240) }), { minItems: 1, maxItems: 16 }),
	note: Type.Optional(text(240)),
	...Sourced,
});

export const ScheduleCardSchema = Type.Object({
	kind: Type.Literal("schedule"),
	title: text(120),
	events: Type.Array(
		Type.Object({
			/** "09:30", "Mon 14:00", "All day". */
			time: text(40),
			end: Type.Optional(text(40)),
			title: text(120),
			where: Type.Optional(text(120)),
			note: Type.Optional(text(160)),
		}),
		{ minItems: 1, maxItems: 24 },
	),
	pick: Type.Optional(Pick),
	...Sourced,
});

export const DraftCardSchema = Type.Object({
	kind: Type.Literal("draft"),
	title: text(120),
	to: Type.Optional(text(200)),
	subject: Type.Optional(text(200)),
	body: text(4000),
	...Sourced,
});

export const AnswerCardSchema = Type.Union([
	ItemsCardSchema,
	CompareCardSchema,
	FactsCardSchema,
	ScheduleCardSchema,
	DraftCardSchema,
]);
export type AnswerCard = Static<typeof AnswerCardSchema>;

const httpsLink = (url: string | undefined) => (url && /^https:\/\/[^\s]+$/i.test(url) ? url : undefined);

/** The card a ```card block holds, cleaned (unsafe links dropped, rows fitted to the columns); undefined for none. */
export function parseAnswerCard(source: string): AnswerCard | undefined {
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch {
		return undefined;
	}
	const cleaned = Value.Clean(AnswerCardSchema, Value.Clone(value));
	if (!Value.Check(AnswerCardSchema, cleaned)) return undefined;
	const card = withSafeSources(cleaned as AnswerCard);
	if (card.kind === "facts" || card.kind === "schedule" || card.kind === "draft") return card;
	if (card.kind === "items")
		return {
			...card,
			items: card.items.map(({ url, ...item }) => ({ ...item, ...(httpsLink(url) ? { url: httpsLink(url)! } : {}) })),
		};
	const width = card.columns.length;
	if (card.rows.some((row) => row.values.length !== width)) return undefined;
	return {
		...card,
		rows: card.rows.map(({ best, ...row }) => ({ ...row, ...(best !== undefined && best < width ? { best } : {}) })),
		...(card.winner !== undefined && card.winner >= width ? { winner: undefined } : {}),
	};
}

/** A card's sources with https links only; none left drops the list. */
function withSafeSources<T extends AnswerCard>(card: T): T {
	if (!card.sources) return card;
	const sources = card.sources.filter((source) => httpsLink(source.url));
	const { sources: _all, ...rest } = card;
	return (sources.length ? { ...rest, sources } : rest) as T;
}

/** What a draft card's button sends: the owner's go-ahead, which the approval rules read as confirming the send. */
export const SEND_DRAFT = "Send it";

/** The answers a card offers: its items', columns' or events' names when it asks the owner to pick; a draft's Send it. */
export function answerChoices(card: AnswerCard): string[] {
	if (card.kind === "draft") return [SEND_DRAFT];
	if (card.kind === "facts" || !card.pick) return [];
	if (card.kind === "schedule") return card.events.map((event) => `${event.time} ${event.title}`);
	return card.kind === "items" ? card.items.map((item) => item.title) : card.columns.map((column) => column.label);
}

/** The card as plain text, for a chat app: a title, then a line per item, or per option with its values. */
export function answerCardText(card: AnswerCard): string {
	const lines = [card.title];
	if (card.kind === "items")
		card.items.forEach((item, index) => {
			const head = card.ranked ? `${index + 1}.` : "-";
			const extra = [item.badge, item.sub, item.value].filter(Boolean).join(" · ");
			lines.push(`${head} ${item.title}${extra ? ` (${extra})` : ""}${item.url ? ` ${item.url}` : ""}`);
		});
	else if (card.kind === "facts") card.facts.forEach((fact) => lines.push(`- ${fact.label}: ${fact.value}`));
	else if (card.kind === "schedule")
		card.events.forEach((event) =>
			lines.push(
				`- ${event.time}${event.end ? `–${event.end}` : ""} ${event.title}${event.where ? ` (${event.where})` : ""}${event.note ? `: ${event.note}` : ""}`,
			),
		);
	else if (card.kind === "draft") {
		if (card.to) lines.push(`To: ${card.to}`);
		if (card.subject) lines.push(`Subject: ${card.subject}`);
		lines.push("", card.body, "", 'Reply "send it" to send it as it is.');
	} else {
		if (card.verdict) lines.push(card.verdict);
		card.columns.forEach((column, index) => {
			const values = card.rows.map((row) => `${row.label}: ${row.values[index]}${row.best === index ? " (best)" : ""}`);
			lines.push(`- ${column.label}${card.winner === index ? " (recommended)" : ""}: ${values.join("; ")}`);
		});
	}
	if ((card.kind === "items" || card.kind === "facts") && card.note) lines.push(card.note);
	if (card.kind !== "facts" && card.kind !== "draft" && card.pick) lines.push(card.pick.question);
	if (card.sources?.length)
		lines.push(`Sources: ${card.sources.map((source) => `${source.title} ${source.url}`).join("; ")}`);
	if (card.asOf) lines.push(`As of ${card.asOf}`);
	return lines.join("\n");
}

/** A reply with each ```card block written as text (answerCardText); other blocks stay as they are. */
export function answerCardsAsText(reply: string): string {
	return reply.replace(/```card[^\n]*\n([\s\S]*?)```/g, (block, body: string) => {
		const card = parseAnswerCard(body);
		return card ? answerCardText(card) : block;
	});
}
