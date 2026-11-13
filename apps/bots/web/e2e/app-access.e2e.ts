// A bot's connected-app access is an explicit owner setting, saved without granting other apps.
import { expect, test } from "./fixtures.ts";

test("enables a connected app for one bot and keeps the selection after reopening settings", async ({ page }) => {
	await page.goto("/bots/reviewer/settings?edit=1");
	const notion = page.getByRole("switch", { name: "Use Notion", exact: true });
	await expect(notion).toHaveAttribute("aria-checked", "false");
	await notion.click();
	await expect(notion).toHaveAttribute("aria-checked", "true");
	await page.getByRole("button", { name: "Close dialog", exact: true }).click();
	await page.getByRole("button", { name: "Reviewer actions", exact: true }).click();
	await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
	await expect(notion).toHaveAttribute("aria-checked", "true");
	await page.getByRole("button", { name: "Close dialog", exact: true }).click();
	await page.getByRole("link", { name: "Inbox", exact: true }).click();
	await page.getByRole("button", { name: "Inbox actions", exact: true }).click();
	await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
	await expect(page.getByRole("switch", { name: "Use GitHub", exact: true })).toHaveAttribute("aria-checked", "false");
});
