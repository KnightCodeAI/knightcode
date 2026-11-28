// Answer cards: a ```card block is a card only when it is a well-formed items or compare card; its links must be https,
// a comparison's rows fit its columns, and a chat app gets it as text.
import { expect, it } from "vitest";
import { answerCardsAsText, answerChoices, parseAnswerCard } from "../src/answer-card.ts";

const items = {
	kind: "items",
	title: "Hotels near the venue",
	ranked: true,
	items: [
		{ title: "Riva", sub: "Old town", value: "€125", badge: "Top pick", url: "https://example.com/riva" },
		{ title: "Porto", value: "€98", url: "javascript:alert(1)" },
	],
	pick: { question: "Which should I book?" },
};
const compare = {
	kind: "compare",
	title: "Laptops",
	columns: [{ label: "Air", sub: "€1,199" }, { label: "Pro" }],
	rows: [{ label: "Weight", values: ["1.2 kg", "1.6 kg"], best: 0 }],
	winner: 0,
	verdict: "The Air, unless you edit video.",
};

it("reads an items card, keeping only https links, and offers its items as answers when it asks", () => {
	const card = parseAnswerCard(JSON.stringify(items))!;
	expect(card.kind).toBe("items");
	expect(card.kind === "items" && card.items.map((item) => item.url)).toEqual(["https://example.com/riva", undefined]);
	expect(answerChoices(card)).toEqual(["Riva", "Porto"]);
	expect(answerChoices({ ...card, pick: undefined } as never)).toEqual([]);
});

it("reads a comparison whose rows fit its columns, and refuses what is not a card", () => {
	const card = parseAnswerCard(JSON.stringify(compare))!;
	expect(card).toMatchObject({ kind: "compare", winner: 0 });
	expect(
		parseAnswerCard(JSON.stringify({ ...compare, rows: [{ label: "Weight", values: ["1.2 kg"] }] })),
	).toBeUndefined();
	expect(
		parseAnswerCard(JSON.stringify({ ...compare, rows: [{ label: "Weight", values: ["a", "b", "c"] }] })),
	).toBeUndefined();
	expect(parseAnswerCard("not json")).toBeUndefined();
	expect(parseAnswerCard(JSON.stringify({ kind: "map", title: "x" }))).toBeUndefined();
});

it("writes cards as text for a chat app, leaving other blocks as they are", () => {
	const reply = `Here you go.\n\n\`\`\`card\n${JSON.stringify(items)}\n\`\`\`\n\n\`\`\`card\n${JSON.stringify(compare)}\n\`\`\`\n\n\`\`\`card\nnot a card\n\`\`\``;
	const text = answerCardsAsText(reply);
	expect(text).toContain(
		"Hotels near the venue\n1. Riva (Top pick · Old town · €125) https://example.com/riva\n2. Porto (€98)\nWhich should I book?",
	);
	expect(text).toContain(
		"Laptops\nThe Air, unless you edit video.\n- Air (recommended): Weight: 1.2 kg (best)\n- Pro: Weight: 1.6 kg",
	);
	expect(text).toContain("```card\nnot a card\n```");
});
