// What the model picker lists: provider tabs, a Favorites tab, and a search across every provider. Pure, so it is
// tested without a browser; the picker itself is ModelPicker.tsx.
import type { ModelOption, ModelRef } from "@knightcode/bots-protocol";

type Ref = Pick<ModelRef, "provider" | "modelId">;

export const FAVORITES = "favorites";

const same = (a: Ref, b: Ref) => a.provider === b.provider && a.modelId === b.modelId;
const isFavorite = (favorites: readonly Ref[], model: Ref) => favorites.some((favorite) => same(favorite, model));

export interface ProviderTab {
	id: string;
	name: string;
	/** Reached through a sign-in (a subscription), not an API key. */
	signIn: boolean;
}

/** One tab per provider, in the order its models arrive, named as the provider names itself. */
export function providerTabs(models: readonly ModelOption[]): ProviderTab[] {
	const tabs = new Map<string, ProviderTab>();
	for (const model of models)
		if (!tabs.has(model.provider))
			tabs.set(model.provider, {
				id: model.provider,
				name: model.providerName ?? model.provider,
				signIn: model.signIn === true,
			});
	return [...tabs.values()];
}

/** Favorites when one is still offered, else the chosen model's provider, else the first provider. */
export function initialTab(models: readonly ModelOption[], favorites: readonly Ref[], value: Ref | null): string {
	if (models.some((model) => isFavorite(favorites, model))) return FAVORITES;
	if (value && models.some((model) => model.provider === value.provider)) return value.provider;
	return models[0]?.provider ?? FAVORITES;
}

/**
 * The rows for `tab`, favorites first. A search ignores the tab: every word must appear in the model's name, id or
 * provider; names that start with the search come first, then names with a word that does, then favorites.
 */
export function listedModels(
	models: readonly ModelOption[],
	{ tab, query, favorites }: { tab: string; query: string; favorites: readonly Ref[] },
): ModelOption[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) {
		const rows =
			tab === FAVORITES ? models.filter((m) => isFavorite(favorites, m)) : models.filter((m) => m.provider === tab);
		return rows.toSorted((a, b) => Number(isFavorite(favorites, b)) - Number(isFavorite(favorites, a)));
	}
	const text = (m: ModelOption) => `${m.name} ${m.modelId} ${m.providerName ?? ""} ${m.provider}`.toLowerCase();
	const rank = (m: ModelOption) => {
		const name = m.name.toLowerCase();
		if (name.startsWith(words[0]!)) return 0;
		return name.split(/[\s\-_./()]+/).some((word) => word.startsWith(words[0]!)) ? 1 : 2;
	};
	return models
		.filter((m) => words.every((word) => text(m).includes(word)))
		.toSorted(
			(a, b) =>
				rank(a) - rank(b) ||
				Number(isFavorite(favorites, b)) - Number(isFavorite(favorites, a)) ||
				a.name.localeCompare(b.name) ||
				a.provider.localeCompare(b.provider),
		);
}

/**
 * The thinking level after switching to `model`: the current one when it offers it, else medium when it has it (a
 * model chosen afresh starts at a level that thinks, not its lowest), else its first, else none.
 */
export function nextThinking(model: Pick<ModelOption, "thinking">, current: string | undefined): string | undefined {
	if (current && model.thinking.includes(current)) return current;
	return model.thinking.includes("medium") ? "medium" : model.thinking[0];
}

/** `favorites` with `model` added, or removed when it is already there. */
export function toggleFavorite(favorites: readonly Ref[], model: Ref): Ref[] {
	return isFavorite(favorites, model)
		? favorites.filter((favorite) => !same(favorite, model))
		: [...favorites, { provider: model.provider, modelId: model.modelId }];
}

const dollars = (value: number) =>
	`$${value.toLocaleString("en-US", { maximumFractionDigits: value < 1 ? 3 : 2, minimumFractionDigits: 0 })}`;

/** A model's price as the list shows it ("$3 · $15") and says it, per million tokens read and written. */
export function priceText(price: ModelOption["price"]): { short: string; spoken: string } | undefined {
	if (!price) return undefined;
	return {
		short: `${dollars(price.input)} · ${dollars(price.output)}`,
		spoken: `${dollars(price.input)} per million tokens read, ${dollars(price.output)} written`,
	};
}
