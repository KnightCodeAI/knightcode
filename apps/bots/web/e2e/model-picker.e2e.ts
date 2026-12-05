// The model picker: a rail of provider marks and Favorites beside a search over every provider, a thinking column, and
// stars kept on the account; sign-ins wear a badge. Runs on a world with several providers, the same model id under two of them, and a local server.
import { defaultSeed, type FakeSeed } from "@knightcode/bots-protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

function pickerWorld(seed: FakeSeed) {
	seed.models = [
		{ provider: "fake", providerName: "Fake Provider", modelId: "fake-model", name: "Fake Model", thinking: ["low", "medium", "high"], images: true },
		{ provider: "fake", providerName: "Fake Provider", modelId: "fake-fast", name: "Fake Fast", thinking: [], images: false },
		{ provider: "other", providerName: "Other Provider", modelId: "fake-model", name: "Fake Model", thinking: ["low", "high"], images: true },
		{ provider: "anthropic", providerName: "Anthropic", modelId: "claude-sonnet", name: "Claude Sonnet", thinking: ["low", "medium", "high"], images: true },
		{ provider: "local-desk", providerName: "Desk", modelId: "llama", name: "llama (Desk)", thinking: [], images: false },
	];
}

/** Opens `url` on the picker world, changed further by `change`. */
async function open(page: Page, url: string, change?: (seed: FakeSeed) => void) {
	const seed = defaultSeed();
	pickerWorld(seed);
	change?.(seed);
	// The client takes letters and hyphens only.
	const name = `picker-${Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
	await page.route(`**/__seed/${name}.json`, (route) => route.fulfill({ json: seed }));
	await page.goto(`${url}${url.includes("?") ? "&" : "?"}seed=${name}`);
}

/** Moves within the app without reloading it, so the fake's state stays. */
const go = (page: Page, path: string) =>
	page.evaluate((to) => {
		// As the app navigates: the path in the address, its query (and the session's seed) in the history entry.
		const target = new URL(to, location.origin);
		const view = new URLSearchParams((history.state as { kbView?: string } | null)?.kbView ?? "");
		const next = new URLSearchParams(target.search);
		const seed = view.get("seed");
		if (seed !== null && !next.has("seed")) next.set("seed", seed);
		history.pushState({ kbView: next.size > 0 ? `?${next}` : "" }, "", target.pathname);
		dispatchEvent(new PopStateEvent("popstate"));
	}, path);

const trigger = (page: Page, name = "Model") => page.getByRole("combobox", { name, exact: true });
const panel = (page: Page) => page.getByRole("dialog", { name: "Models", exact: true });
const tab = (page: Page, name: string) => panel(page).getByRole("tab", { name, exact: true });
const rows = (page: Page) => panel(page).getByRole("option");
const search = (page: Page) => panel(page).getByRole("combobox", { name: "Search models" });

test.skip(REAL, "the fake backend's seed loading; real-backend persistence is real-backend.e2e.ts");

test("opens on the chosen model's provider with every provider beside the list", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await expect(trigger(page)).toHaveText(/Fake Model · Medium/);
	await trigger(page).click();
	await expect(search(page)).toBeFocused();
	await expect(panel(page).getByRole("tab")).toHaveText(["Favorites", "Fake Provider", "Other Provider", "Anthropic", "Desk"]);
	await expect(tab(page, "Fake Provider")).toHaveAttribute("aria-selected", "true");
	await expect(rows(page)).toHaveText(["Fake Model", "Fake Fast · text only"]);
	await expect(rows(page).first()).toHaveAttribute("aria-selected", "true");
	await expect(panel(page).getByRole("radiogroup", { name: "Thinking" }).getByRole("radio", { checked: true })).toHaveText("Medium");
});

test("tells the same model id apart by provider and moves the thinking level over when the new model has it", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await trigger(page).click();
	await panel(page).getByRole("radio", { name: "High" }).click();
	await expect(trigger(page)).toHaveText(/Fake Model · High/);
	await trigger(page).click();
	await tab(page, "Other Provider").click();
	await rows(page).filter({ hasText: "Fake Model" }).click();
	// Same id, other provider: chosen, and High carries over since it offers High.
	await expect(trigger(page)).toHaveText(/Fake Model · High/);
	await expect(panel(page).getByRole("radio")).toHaveText(["Low", "High"]);
	await expect(rows(page).first()).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("Escape");
	await trigger(page).click();
	await expect(tab(page, "Other Provider")).toHaveAttribute("aria-selected", "true");
	await tab(page, "Fake Provider").click();
	await expect(rows(page).first()).toHaveAttribute("aria-selected", "false");
});

test("falls back to the new model's first level, and closes on a model without levels", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await trigger(page).click();
	await tab(page, "Other Provider").click();
	await rows(page).click();
	// Medium is not offered there: its first level.
	await expect(trigger(page)).toHaveText(/Fake Model · Low/);
	await tab(page, "Desk").click();
	await rows(page).click();
	await expect(panel(page)).toHaveCount(0);
	await expect(trigger(page)).toHaveText("llama (Desk) · text only");
	await expect(trigger(page)).toBeFocused();
});

test("searches every provider, picks with the keyboard, and says when nothing matches", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await trigger(page).click();
	await page.keyboard.type("fake model");
	await expect(panel(page).getByRole("tab")).toHaveCount(0);
	await expect(rows(page)).toHaveText([/Fake Model.*Fake Provider/, /Fake Model.*Other Provider/]);
	await page.keyboard.press("ArrowDown");
	await expect(rows(page).nth(1)).toHaveAttribute("data-highlighted", "");
	await expect(search(page)).toHaveAttribute("aria-activedescendant", (await rows(page).nth(1).getAttribute("id"))!);
	await page.keyboard.press("Enter");
	// The other provider has no Medium: its first level.
	await expect(trigger(page)).toHaveText("Fake Model · Low");
	await page.keyboard.press("Escape");
	await trigger(page).click();
	await expect(tab(page, "Other Provider")).toHaveAttribute("aria-selected", "true");
	await page.keyboard.type("zzz");
	await expect(rows(page)).toHaveCount(0);
	await expect(panel(page)).toContainText("No models found");
	await page.keyboard.press("Escape");
	await expect(panel(page)).toHaveCount(0);
	await expect(trigger(page)).toBeFocused();
});

test("arrow keys wrap, and Home and End reach the ends", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await trigger(page).click();
	await expect(rows(page).first()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("ArrowUp");
	await expect(rows(page).last()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("ArrowDown");
	await expect(rows(page).first()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("End");
	await expect(rows(page).last()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("Home");
	await expect(rows(page).first()).toHaveAttribute("data-highlighted", "");
});

test("stars models on the account: Favorites opens first, in every picker, until they are unstarred", async ({ page }) => {
	await open(page, "/bots/reviewer/settings");
	await trigger(page).click();
	await tab(page, "Favorites").click();
	await expect(panel(page)).toContainText("No favorites yet");
	await tab(page, "Anthropic").click();
	await panel(page).getByRole("button", { name: "Star Claude Sonnet" }).click();
	await expect(panel(page).getByRole("button", { name: "Unstar Claude Sonnet" })).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("Escape");
	await trigger(page).click();
	await expect(tab(page, "Favorites")).toHaveAttribute("aria-selected", "true");
	await expect(rows(page)).toHaveText([/Claude Sonnet.*Anthropic/]);
	await page.keyboard.press("Escape");

	// Another picker, elsewhere in the app, shares them.
	await go(page, "/settings/account");
	await trigger(page, "Model for new bots").click();
	await expect(tab(page, "Favorites")).toHaveAttribute("aria-selected", "true");
	await expect(rows(page)).toHaveText([/Claude Sonnet/]);
	await panel(page).getByRole("button", { name: "Unstar Claude Sonnet" }).click();
	await expect(rows(page)).toHaveCount(0);
	await expect(panel(page)).toContainText("No favorites yet");
});

test("favorites list first in their provider's tab and in search results", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.account.favoriteModels = [{ provider: "fake", modelId: "fake-fast" }];
	});
	await trigger(page).click();
	await tab(page, "Fake Provider").click();
	await expect(rows(page)).toHaveText(["Fake Fast · text only", "Fake Model"]);
	await page.keyboard.type("fake");
	await expect(rows(page).first()).toHaveText(/Fake Fast/);
});

test("a starred model that is no longer offered is skipped, and the picker opens on the chosen provider", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.account.favoriteModels = [{ provider: "gone", modelId: "old-model" }];
	});
	await trigger(page).click();
	await expect(tab(page, "Fake Provider")).toHaveAttribute("aria-selected", "true");
	await tab(page, "Favorites").click();
	await expect(rows(page)).toHaveCount(0);
});

test("a chosen model that is no longer offered shows as unavailable and is not replaced", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.bots = seed.bots.map((bot) => (bot.id === "reviewer" ? { ...bot, model: { provider: "gone", modelId: "old-model" } } : bot));
	});
	await expect(trigger(page)).toHaveText("old-model (unavailable)");
	await trigger(page).click();
	await expect(tab(page, "Fake Provider")).toHaveAttribute("aria-selected", "true");
	await expect(panel(page).getByRole("option", { selected: true })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveText("old-model (unavailable)");
});

test("without models it sends the user to connect a provider", async ({ page }) => {
	await open(page, "/bots/reviewer/settings?edit=1", (seed) => {
		seed.models = [];
	});
	await page.getByRole("dialog").getByRole("button", { name: "Connect a provider" }).click();
	await expect(page).toHaveURL(/\/settings\/providers/);
});

test("with one provider the rail shows it beside Favorites", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.models = seed.models.filter((model) => model.provider === "fake");
	});
	await trigger(page).click();
	await expect(panel(page).getByRole("tab")).toHaveText(["Favorites", "Fake Provider"]);
});

test("in the bot settings dialog, Escape closes only the picker", async ({ page }) => {
	await open(page, "/bots/reviewer/settings?edit=1");
	const dialog = page.getByRole("dialog", { name: "Reviewer settings" });
	await dialog.getByRole("combobox", { name: "Model", exact: true }).click();
	await expect(search(page)).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(panel(page)).toHaveCount(0);
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("combobox", { name: "Model", exact: true })).toBeFocused();
});

test("settings pickers keep their own choices: none, the reviewer, and the filtered lists", async ({ page }) => {
	await open(page, "/settings/approvals");
	// The reviewer stores no thinking level: no thinking column.
	await trigger(page, "Reviewer model").click();
	await expect(panel(page).getByRole("radiogroup")).toHaveCount(0);
	await tab(page, "Anthropic").click();
	await rows(page).click();
	await expect(trigger(page, "Reviewer model")).toHaveText("Claude Sonnet");
	await trigger(page, "Backup reviewer").click();
	await expect(panel(page).getByRole("option", { name: "None" })).toHaveAttribute("aria-selected", "true");
	await tab(page, "Desk").click();
	await rows(page).filter({ hasText: "llama" }).click();
	await expect(trigger(page, "Backup reviewer")).toHaveText("llama (Desk) · text only");
	await trigger(page, "Backup reviewer").click();
	await panel(page).getByRole("option", { name: "None" }).click();
	await expect(trigger(page, "Backup reviewer")).toHaveText("None");

	// Coding runs only offer providers the account signed in to (the fake: Anthropic), and "each bot's own".
	await go(page, "/settings/coding");
	await trigger(page, "Model for coding runs").click();
	await expect(panel(page).getByRole("tab")).toHaveText(["Favorites", "Anthropic"]);
	await rows(page).filter({ hasText: "Claude Sonnet" }).click();
	await expect(trigger(page, "Model for coding runs")).toHaveText("Claude Sonnet");
	await trigger(page, "Model for coding runs").click();
	await panel(page).getByRole("option", { name: "Each bot's own model" }).click();
	await expect(trigger(page, "Model for coding runs")).toHaveText("Each bot's own model");
});

test("backup models offer only the models not already in the list", async ({ page }) => {
	await open(page, "/settings/providers");
	const add = trigger(page, "Add a backup model");
	await add.scrollIntoViewIfNeeded();
	await expect(add).toHaveText("Add a model");
	await add.click();
	await tab(page, "Anthropic").click();
	await rows(page).click();
	await expect(page.getByRole("button", { name: "Move Claude Sonnet up" })).toBeVisible();
	await add.click();
	// Anthropic had only that model: its tab goes, and searching finds it no more.
	await expect(tab(page, "Anthropic")).toHaveCount(0);
	await page.keyboard.type("claude");
	await expect(rows(page)).toHaveCount(0);
});

for (const viewport of [
	{ name: "the narrow details pane", width: 1440, height: 900 },
	{ name: "a phone", width: 390, height: 844 },
]) {
	test(`fits inside ${viewport.name}`, async ({ page }) => {
		await page.setViewportSize(viewport);
		await open(page, "/bots/reviewer/settings");
		await trigger(page).click();
		const box = (await panel(page).boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
		expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
		await expect(rows(page).first()).toBeInViewport();
	});
}

test("a sign-in wears a badge on the provider's mark, so it stands apart from the same provider's API key", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.models.push(
			{ provider: "openai", providerName: "OpenAI", modelId: "gpt-5", name: "GPT-5", thinking: [], images: true },
			{ provider: "openai-codex", providerName: "OpenAI Codex", signIn: true, modelId: "gpt-5", name: "GPT-5", thinking: [], images: true },
		);
	});
	await trigger(page).click();
	const key = tab(page, "OpenAI");
	const signIn = tab(page, "OpenAI Codex, signed in");
	// One logo for both, the badge only on the sign-in.
	const logo = async (locator: typeof key) => locator.locator("svg path").first().getAttribute("d");
	expect(await logo(key)).toBeTruthy();
	expect(await logo(key)).toBe(await logo(signIn));
	await expect(key.locator("[data-sign-in]")).toHaveCount(0);
	await expect(signIn.locator("[data-sign-in]")).toHaveCount(1);
	// A provider without a logo shows its initial, a server on this computer a screen.
	await expect(tab(page, "Fake Provider").locator(".kb-provider-mark__initial")).toHaveAttribute("data-initial", "F");
	await expect(tab(page, "Desk").locator("svg.kb-icon-monitor")).toHaveCount(1);
	// Hovering names the provider.
	await signIn.hover();
	await expect(page.getByRole("tooltip")).toHaveText(/OpenAI Codex · signed in/);
	// Mixed rows show the mark too, and read out which is which.
	await page.keyboard.type("gpt");
	await expect(rows(page)).toHaveText([/^GPT-5OpenAI$/, /^GPT-5OpenAI Codex, signed in$/]);
	await expect(rows(page).nth(1).locator("[data-sign-in]")).toHaveCount(1);
	await rows(page).nth(1).click();
	await expect(trigger(page).locator("[data-sign-in]")).toHaveCount(1);
});

test("stars the highlighted model from the keyboard, and keeps the highlight on the list as it shrinks", async ({ page }) => {
	await open(page, "/bots/reviewer/settings", (seed) => {
		seed.account.favoriteModels = [
			{ provider: "fake", modelId: "fake-fast" },
			{ provider: "anthropic", modelId: "claude-sonnet" },
		];
	});
	await trigger(page).click();
	await expect(tab(page, "Favorites")).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("End");
	await expect(rows(page).last()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("Control+Enter");
	await expect(rows(page)).toHaveCount(1);
	await expect(rows(page).first()).toHaveAttribute("data-highlighted", "");
	await page.keyboard.press("Control+Enter");
	await expect(rows(page)).toHaveCount(0);
	await tab(page, "Desk").click();
	await search(page).focus();
	await page.keyboard.press("Control+Enter");
	await expect(panel(page).getByRole("button", { name: /^Unstar llama \(Desk\)/ })).toHaveAttribute("aria-pressed", "true");
});

test("long names and long lists stay inside their rows and the window", async ({ page }) => {
	const long = "An extremely long model name that keeps going well past any reasonable width";
	const world = (seed: FakeSeed) => {
		for (let i = 0; i < 40; i++)
			seed.models.push({
				provider: "many",
				providerName: "Many Models Incorporated",
				modelId: `m${i}`,
				name: i === 39 ? long : `Model number ${i}`,
				thinking: ["low", "high"],
				images: false,
			});
		seed.bots = seed.bots.map((bot) => (bot.id === "reviewer" ? { ...bot, model: { provider: "many", modelId: "m39", thinking: "high" } } : bot));
	};
	for (const size of [
		{ width: 1440, height: 900 },
		{ width: 390, height: 844 },
	]) {
		await page.setViewportSize(size);
		await open(page, "/bots/reviewer/settings", world);
		const box = (await trigger(page).boundingBox())!;
		const row = (await trigger(page).locator("xpath=ancestor::li[1]").boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(row.x);
		expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
		await trigger(page).click();
		await expect(tab(page, "Many Models Incorporated")).toHaveAttribute("aria-selected", "true");
		await expect(rows(page)).toHaveCount(40);
		await page.keyboard.press("Home");
		await page.keyboard.press("End");
		await expect(rows(page).last()).toBeInViewport();
		const shown = (await panel(page).boundingBox())!;
		expect(shown.x).toBeGreaterThanOrEqual(0);
		expect(shown.x + shown.width).toBeLessThanOrEqual(size.width);
		expect(shown.y + shown.height).toBeLessThanOrEqual(size.height);
	}
});

test("a routine can use its own model and thinking level", async ({ page }) => {
	await open(page, "/bots/reviewer/routines/new");
	await page.getByRole("switch", { name: "Use its own model" }).click();
	await trigger(page).click();
	await tab(page, "Anthropic").click();
	await rows(page).click();
	await panel(page).getByRole("radio", { name: "High" }).click();
	await expect(trigger(page)).toHaveText("Claude Sonnet · High");
});

for (const place of [
	{ name: "the details pane", url: "/bots/reviewer/settings", label: "Model" },
	{ name: "the bot settings dialog", url: "/bots/reviewer/settings?edit=1", label: "Model" },
	{ name: "the settings dialog", url: "/settings/account", label: "Model for new bots" },
])
	test(`the mouse wheel scrolls a long model list in ${place.name}`, async ({ page }) => {
		await open(page, place.url, (seed) => {
			for (let i = 0; i < 40; i++)
				seed.models.push({ provider: "fake", providerName: "Fake Provider", modelId: `m${i}`, name: `Model number ${i}`, thinking: [], images: true });
			seed.account.defaultModel = { provider: "fake", modelId: "fake-model" };
		});
		await trigger(page, place.label).last().click();
		const list = panel(page).getByRole("listbox");
		// The list is shorter than its rows, and its own box scrolls.
		const { clientHeight, scrollHeight } = await list.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }));
		expect(scrollHeight).toBeGreaterThan(clientHeight);
		await list.hover();
		await page.mouse.wheel(0, 400);
		await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
		await expect(rows(page).first()).not.toBeInViewport();
	});
