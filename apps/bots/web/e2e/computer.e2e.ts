// apps/bots/web/e2e/computer.e2e.ts
import { defaultSeed } from "@knightcode/bots-protocol";
import { expect, REAL, test } from "./fixtures.ts";
import { compareToReference } from "./reference/compare.ts";
test("take control, release, maintenance and teach", async ({ page }) => {
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("button", { name: "Open computer" }).click();
	// The full view holds only Exit fullscreen, as the reference does; the tools stay in the tab.
	await expect(page.getByRole("dialog").getByRole("button", { name: "More computer actions" })).toHaveCount(0);
	// Taking and handing back control turn input on and off on the same live screen, as the reference does: no new
	// connection (a blank "Connecting" for seconds), only the page told whether input is on. The tab's one screen sits
	// in a layer over the frame that shows it (the dialog's, here), so it is found there.
	const screen = page.locator("[data-ref=screen-layer] iframe");
	const src = await screen.getAttribute("src");
	await page.getByRole("button", { name: "Take control" }).click();
	await expect(page.getByText("You're in control")).toBeVisible();
	await expect(screen).toHaveCSS("pointer-events", "auto");
	await expect(screen.contentFrame().getByText("reviewer · you have control")).toBeVisible();
	await page.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(page.getByText("Watching")).toBeVisible();
	await expect(screen.contentFrame().getByText("reviewer · view only")).toBeVisible();
	expect(await screen.getAttribute("src")).toBe(src);
	await expect(page.locator("[data-ref=screen-layer] [data-ref=screen-viewer]")).toHaveAttribute("aria-busy", "false");
	// Closing and opening the full view move the same screen between frames: still one connection.
	const frame = await screen.elementHandle();
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	await expect(page.locator("[data-ref=screen-layer]")).toHaveAttribute("data-slot", "pane");
	await page.getByRole("button", { name: "Open computer" }).click();
	await expect(page.locator("[data-ref=screen-layer]")).toHaveAttribute("data-slot", "full");
	expect(await frame!.evaluate((element) => element.isConnected)).toBe(true);
	expect(await screen.getAttribute("src")).toBe(src);
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	await page.getByRole("button", { name: "More computer actions" }).click();
	for (const name of ["Stop computer", "Update computer", "Recover computer", "Reset computer"])
		await expect(page.getByRole("menuitem", { name })).toBeVisible();
	await page.keyboard.press("Escape");
});
test("pressing the screen while watching pulses Take control and says how to click", async ({ page }) => {
	await page.goto("/bots/reviewer/computer?full=1");
	await expect(page.getByText("Watching")).toBeVisible();
	await page.locator("[data-ref=screen-layer]").click();
	await expect(page.locator(".kb-computer-full__hint[data-shown]")).toHaveCount(1);
	await expect(page.getByText("Take control to click and type")).toBeAttached();
	await expect(page.locator(".kb-computer-full__hint[data-shown]")).toHaveCount(0, { timeout: 4000 });
});
test("a takeover opens in control, and I'm done answers the card and closes the full view", async ({ page }) => {
	await page.goto("/bots/reviewer/computer?control=1&handoff=card-1");
	await expect(page.getByText("You're in control")).toBeVisible();
	await page.getByRole("button", { name: "I'm done" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page).toHaveURL(/\/bots\/reviewer\/computer$/);
});
test("teaching: the banner records, the pane shows the recording, Stop & save drafts the skill into the chat", async ({ page }) => {
	await page.goto("/bots/reviewer/computer?teach=1");
	await page.getByRole("button", { name: "Start recording" }).click();
	await expect(page.getByText("Reviewer is watching and learning")).toBeVisible();
	await expect(page.getByText("You're in control")).toBeVisible();
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	const preview = page.getByRole("region", { name: "Computer preview" });
	const screen = page.locator("[data-ref=screen-layer]");
	await expect(screen.getByText(/REC \d:\d\d/)).toBeVisible();
	await expect(preview.getByText("Reviewer is learning your steps…")).toBeVisible();
	await screen.getByRole("button", { name: "Stop and save recording" }).click();
	await expect(preview.getByText("Reviewer's screen")).toBeVisible();
	await expect(page.getByText("export-weekly-list").first()).toBeVisible();
});
test("the bot's pointer is drawn over its screen while it works", async ({ page }) => {
	test.skip(REAL, "the fake backend points while it runs");
	await page.goto("/bots/reviewer/computer");
	await expect(page.getByRole("button", { name: "Open computer" })).toBeVisible();
	await page.getByRole("textbox", { name: "Message" }).fill("Check the page in the browser");
	await page.keyboard.press("Enter");
	const pointer = page.locator(".kb-bot-cursor__pointer[data-visible]");
	await expect(pointer).toHaveCount(1);
	await expect(page.locator(".kb-bot-cursor__glyph[data-pressed]")).toHaveCount(1);
});
test("an asleep computer waits for a press, then requests its viewer instead of waiting forever", async ({ page }) => {
	const seed = defaultSeed();
	seed.computer.status = "sleeping";
	await page.route("**/__seed/sandbox.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/reviewer/computer?seed=sandbox");
	const preview = page.locator("[data-ref=screen-layer]");
	await expect(preview.getByText("Computer is asleep")).toBeVisible();
	await expect(preview.locator("iframe")).toHaveCount(0);
	await preview.getByRole("button", { name: "Wake computer" }).click();
	const frame = preview.locator("iframe");
	await expect(frame).toHaveAttribute("src", /screen/);
	await expect(page.getByText("Going to sleep…", { exact: true })).toHaveCount(0);
});

test("a view-only screen failure can be retried without giving the iframe pointer input", async ({ page }) => {
	test.skip(REAL, "uses an iframe response at the fake viewer boundary");
	let opens = 0;
	await page.route("**/__fake/screen?*", (route) => {
		opens++;
		return route.fulfill({
			contentType: "text/html",
			body: opens === 1
				? '<script>parent.postMessage({kind:"computer-screen-error",message:"The computer could not start.",reason:"unavailable"}, "*")</script>'
				: '<!doctype html><title>Connected screen</title><p>Connected</p><script>parent.postMessage({kind:"computer-screen-ready"}, "*")</script>',
		});
	});
	await page.goto("/bots/reviewer/computer");
	const preview = page.locator("[data-ref=screen-layer]");
	// The reference's words for a screen that failed; a reason worth saying (no computer time left) replaces them.
	await expect(preview.getByRole("alert")).toHaveText("Can't reach the screen");
	await preview.getByRole("button", { name: "Try Again", exact: true }).click();
	await expect(preview.getByRole("alert")).toHaveCount(0);
	await expect(preview.locator("iframe")).toHaveCSS("pointer-events", "none");
	await expect(preview.locator("[data-ref=screen-viewer]")).toHaveAttribute("aria-busy", "false");
	expect(opens).toBe(2);
});

for (const screen of ["computer", "computer-full"])
	test(`${screen} matches the reference`, async ({ page }) => compareToReference(page, screen));
