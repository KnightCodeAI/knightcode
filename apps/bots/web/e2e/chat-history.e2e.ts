// "Your messages": the composer's history button stacks what you sent and jumps the transcript to the one you pick.
import { expect, test } from "./fixtures.ts";

test("lists your messages, jumps to the picked one, and closes with Escape", async ({ page }) => {
	await page.goto("/bots/inbox?pane=closed");
	const toggle = page.getByRole("button", { name: "Your messages", exact: true });
	const sent = page.locator(".kb-transcript .kb-entry--user");
	await expect(sent.first()).toBeVisible();
	const count = await sent.count();
	expect(count).toBeGreaterThan(0);

	await toggle.click();
	const stack = page.getByRole("list", { name: "Your messages" });
	await expect(stack.getByRole("button")).toHaveCount(count);
	await expect(page.getByRole("button", { name: "Close your messages", exact: true })).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	// The newest message takes focus; Escape closes and hands focus back to the button.
	await expect(stack.getByRole("button").last()).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(stack).toHaveCount(0);
	await expect(toggle).toBeFocused();

	// Picking the oldest scrolls the transcript to it.
	await page.getByRole("log", { name: "Conversation transcript" }).evaluate((el) => {
		el.scrollTop = el.scrollHeight;
	});
	await toggle.click();
	await stack.getByRole("button").first().click();
	await expect(stack).toHaveCount(0);
	await expect(sent.first()).toBeInViewport();
});
