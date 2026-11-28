// Answer cards: a reply's ```card block, which the chat draws as a card and a chat app gets as text. Two kinds: items (a
// list, or tiles for two to six short options, optionally ranked) and compare (two to four options side by side, row by
// row, with the better value and the recommended option marked). With `pick`, each item or option becomes an answer the
// owner taps, sent as their reply. A block that is not a card stays code.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const text = (max: number) => Type.String({ minLength: 1, maxLength: max });
const Pick = Type.Object({ question: text(300) });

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
});

export const AnswerCardSchema = Type.Union([ItemsCardSchema, CompareCardSchema]);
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
	const card = cleaned as AnswerCard;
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

/** The answers a card offers: its items' or columns' names, when it asks the owner to pick. */
export function answerChoices(card: AnswerCard): string[] {
	if (!card.pick) return [];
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
	else {
		if (card.verdict) lines.push(card.verdict);
		card.columns.forEach((column, index) => {
			const values = card.rows.map((row) => `${row.label}: ${row.values[index]}${row.best === index ? " (best)" : ""}`);
			lines.push(`- ${column.label}${card.winner === index ? " (recommended)" : ""}: ${values.join("; ")}`);
		});
	}
	if (card.kind === "items" && card.note) lines.push(card.note);
	if (card.pick) lines.push(card.pick.question);
	return lines.join("\n");
}

/** A reply with each ```card block written as text (answerCardText); other blocks stay as they are. */
export function answerCardsAsText(reply: string): string {
	return reply.replace(/```card[^\n]*\n([\s\S]*?)```/g, (block, body: string) => {
		const card = parseAnswerCard(body);
		return card ? answerCardText(card) : block;
	});
}
