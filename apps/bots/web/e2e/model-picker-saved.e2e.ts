// Starred models are kept on the account: against the real Worker (BOTS_BACKEND=real) they survive a reload.
import { expect, REAL, test } from "./fixtures.ts";

test("a starred model is still starred after a reload, and unstarring is kept too", async ({ page }) => {
	test.skip(!REAL, "the fake keeps its state only until the page reloads");
	const trigger = page.getByRole("combobox", { name: "Model", exact: true });
	const panel = page.getByRole("dialog", { name: "Models", exact: true });
	await page.goto("/bots/reviewer/settings");
	await trigger.click();
	const first = panel.getByRole("option").first();
	const name = (await first.textContent())!.replace(/ · text only$/, "");
	await panel.getByRole("button", { name: `Star ${name}` }).first().click();
	await expect(panel.getByRole("button", { name: `Unstar ${name}` }).first()).toBeVisible();
	// The save is a request of its own; wait for it before reloading.
	await expect
		.poll(async () => ((await (await page.request.get("/api/account")).json()) as { favoriteModels: unknown[] }).favoriteModels.length)
		.toBe(1);

	await page.reload();
	await trigger.click();
	await expect(panel.getByRole("tab", { name: "Favorites" })).toHaveAttribute("aria-selected", "true");
	await expect(panel.getByRole("option")).toHaveText([new RegExp(name)]);
	await panel.getByRole("button", { name: `Unstar ${name}` }).click();
	await expect
		.poll(async () => ((await (await page.request.get("/api/account")).json()) as { favoriteModels: unknown[] }).favoriteModels.length)
		.toBe(0);

	await page.reload();
	await trigger.click();
	await expect(panel.getByRole("tab", { name: "Favorites" })).toHaveAttribute("aria-selected", "false");
	await panel.getByRole("tab", { name: "Favorites" }).click();
	await expect(panel.getByRole("option")).toHaveCount(0);
});

test("a star that cannot be saved is taken back, and says so", async ({ page }) => {
	test.skip(!REAL, "the fake answers in the page, where a request cannot be made to fail");
	const trigger = page.getByRole("combobox", { name: "Model", exact: true });
	const panel = page.getByRole("dialog", { name: "Models", exact: true });
	await page.goto("/bots/reviewer/settings");
	await page.route("**/api/account", (route) => (route.request().method() === "PATCH" ? route.abort() : route.fallback()));
	await trigger.click();
	const star = panel.getByRole("button", { name: /^Star / }).first();
	const name = (await star.getAttribute("aria-label"))!.replace(/^Star /, "");
	await star.click();
	await expect(page.locator(".kb-toast-layer").getByText("Favorites were not saved")).toBeVisible();
	await expect(panel.getByRole("button", { name: `Star ${name}` })).toHaveAttribute("aria-pressed", "false");
	expect(((await (await page.request.get("/api/account")).json()) as { favoriteModels: unknown[] }).favoriteModels).toEqual([]);
});
