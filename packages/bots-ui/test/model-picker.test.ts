import type { ModelOption } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import {
	FAVORITES,
	initialTab,
	listedModels,
	nextThinking,
	priceText,
	providerTabs,
	toggleFavorite,
} from "../src/bot/model-list.ts";

const model = (provider: string, modelId: string, name: string, extra: Partial<ModelOption> = {}): ModelOption => ({
	provider,
	modelId,
	name,
	thinking: [],
	images: true,
	...extra,
});
const sonnet = model("anthropic", "sonnet", "Claude Sonnet", { providerName: "Anthropic", thinking: ["low", "high"] });
const haiku = model("anthropic", "haiku", "Claude Haiku", { providerName: "Anthropic" });
const gpt = model("openai", "gpt", "GPT Five", { providerName: "OpenAI", thinking: ["low", "medium", "high"] });
const codex = model("openai-codex", "gpt", "GPT Five", { providerName: "OpenAI Codex", signIn: true });
const routedSonnet = model("openrouter", "sonnet", "Claude Sonnet", { providerName: "OpenRouter" });
const local = model("local-abc", "llama", "llama (Desk)");
const all = [sonnet, haiku, gpt, routedSonnet, local];

describe("providerTabs", () => {
	it("lists each provider once, in the order its models arrive, by its own name", () => {
		expect(providerTabs(all)).toEqual([
			{ id: "anthropic", name: "Anthropic", signIn: false },
			{ id: "openai", name: "OpenAI", signIn: false },
			{ id: "openrouter", name: "OpenRouter", signIn: false },
			{ id: "local-abc", name: "local-abc", signIn: false },
		]);
	});
	it("marks a provider reached through a sign-in, apart from one reached with an API key", () => {
		expect(providerTabs([gpt, codex])).toEqual([
			{ id: "openai", name: "OpenAI", signIn: false },
			{ id: "openai-codex", name: "OpenAI Codex", signIn: true },
		]);
	});
	it("is empty without models", () => {
		expect(providerTabs([])).toEqual([]);
	});
});

describe("initialTab", () => {
	it("opens on Favorites when a starred model is still offered", () => {
		expect(initialTab(all, [{ provider: "openai", modelId: "gpt" }], { provider: "anthropic", modelId: "haiku" })).toBe(
			FAVORITES,
		);
	});
	it("opens on the chosen model's provider when no favorite is offered any more", () => {
		expect(initialTab(all, [{ provider: "gone", modelId: "x" }], { provider: "openai", modelId: "gpt" })).toBe(
			"openai",
		);
	});
	it("opens on the first provider when nothing is chosen, or the choice's provider is gone", () => {
		expect(initialTab(all, [], null)).toBe("anthropic");
		expect(initialTab(all, [], { provider: "gone", modelId: "x" })).toBe("anthropic");
	});
	it("opens on Favorites when there are no models at all", () => {
		expect(initialTab([], [], null)).toBe(FAVORITES);
	});
});

describe("listedModels", () => {
	const favorites = [
		{ provider: "openrouter", modelId: "sonnet" },
		{ provider: "gone", modelId: "x" },
	];
	it("shows one provider's models, its favorites first", () => {
		expect(
			listedModels(all, { tab: "anthropic", query: "", favorites: [{ provider: "anthropic", modelId: "haiku" }] }),
		).toEqual([haiku, sonnet]);
	});
	it("shows the starred models on Favorites, skipping ones no longer offered", () => {
		expect(listedModels(all, { tab: FAVORITES, query: "", favorites })).toEqual([routedSonnet]);
	});
	it("tells the same model id apart by provider", () => {
		expect(listedModels(all, { tab: FAVORITES, query: "", favorites })).not.toContain(sonnet);
	});
	it("searches every provider, whatever the tab", () => {
		expect(listedModels(all, { tab: "openai", query: "sonnet", favorites: [] })).toEqual([sonnet, routedSonnet]);
	});
	it("matches every word, in any field, ignoring case", () => {
		expect(listedModels(all, { tab: FAVORITES, query: "router CLAUDE", favorites: [] })).toEqual([routedSonnet]);
		expect(listedModels(all, { tab: FAVORITES, query: "gpt", favorites: [] })).toEqual([gpt]);
		expect(listedModels(all, { tab: FAVORITES, query: "desk", favorites: [] })).toEqual([local]);
	});
	it("ranks a name that starts with the search first, then favorites", () => {
		const fiveFirst = listedModels(all, { tab: FAVORITES, query: "five", favorites: [] });
		expect(fiveFirst).toEqual([gpt]);
		expect(listedModels(all, { tab: FAVORITES, query: "claude", favorites })).toEqual([routedSonnet, haiku, sonnet]);
		expect(listedModels(all, { tab: FAVORITES, query: "haiku", favorites: [] })[0]).toBe(haiku);
	});
	it("finds nothing for a search that matches no model", () => {
		expect(listedModels(all, { tab: "anthropic", query: "zzz", favorites: [] })).toEqual([]);
	});
	it("treats a blank search as no search", () => {
		expect(listedModels(all, { tab: "openai", query: "   ", favorites: [] })).toEqual([gpt]);
	});
});

describe("nextThinking", () => {
	it("keeps the level when the new model offers it", () => {
		expect(nextThinking(gpt, "high")).toBe("high");
	});
	it("falls back to the new model's first level when it does not", () => {
		expect(nextThinking(sonnet, "medium")).toBe("low");
		expect(nextThinking(sonnet, undefined)).toBe("low");
	});
	it("starts a model chosen afresh at medium when it has it", () => {
		expect(nextThinking({ thinking: ["off", "low", "medium", "high"] }, undefined)).toBe("medium");
		expect(nextThinking({ thinking: ["off", "low", "medium", "high"] }, "minimal")).toBe("medium");
	});
	it("drops the level for a model without levels", () => {
		expect(nextThinking(haiku, "high")).toBeUndefined();
	});
});

describe("toggleFavorite", () => {
	it("adds a model, and removes it again by provider and id", () => {
		const added = toggleFavorite([], gpt);
		expect(added).toEqual([{ provider: "openai", modelId: "gpt" }]);
		expect(toggleFavorite(added, gpt)).toEqual([]);
	});
	it("leaves the same id under another provider alone", () => {
		expect(toggleFavorite([{ provider: "anthropic", modelId: "sonnet" }], routedSonnet)).toEqual([
			{ provider: "anthropic", modelId: "sonnet" },
			{ provider: "openrouter", modelId: "sonnet" },
		]);
	});
});

describe("priceText", () => {
	it("shows dollars per million tokens read and written, and nothing without a price", () => {
		expect(priceText({ input: 3, output: 15 })).toEqual({
			short: "$3 · $15",
			spoken: "$3 per million tokens read, $15 written",
		});
		expect(priceText({ input: 0.075, output: 0.3 })?.short).toBe("$0.075 · $0.3");
		expect(priceText({ input: 1.25, output: 10 })?.short).toBe("$1.25 · $10");
		expect(priceText(undefined)).toBeUndefined();
	});
});
