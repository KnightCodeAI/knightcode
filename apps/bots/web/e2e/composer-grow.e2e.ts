// The message box eases to its new height as lines are added or removed, instead of jumping a line at a time.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const frameAndBody = (page: Page) =>
	page.evaluate(() => {
		const frame = document.querySelector<HTMLElement>(".kb-composer__frame")!;
		const body = document.querySelector<HTMLElement>(".kb-composer__body")!;
		return { frame: frame.getBoundingClientRect().height, body: body.getBoundingClientRect().height };
	});

test.describe("composer height", () => {
	test.use({ reducedMotion: "no-preference" });

	test("grows and shrinks with a transition, keeping the typed line in view", async ({ page }) => {
		await page.goto("/bots/inbox");
		const field = page.locator('[data-ref="composer"]').getByRole("textbox", { name: "Message" });
		await field.fill("one");
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe((await frameAndBody(page)).body);
		const oneLine = (await frameAndBody(page)).frame;

		await field.fill("one\ntwo\nthree\nfour");
		// Mid-transition the frame trails the content, and the field's last line still sits inside the frame.
		const during = await frameAndBody(page);
		expect(during.body).toBeGreaterThan(oneLine);
		expect(during.frame).toBeLessThan(during.body);
		const frameBox = (await page.locator(".kb-composer__frame").boundingBox())!;
		const fieldBox = (await field.boundingBox())!;
		expect(fieldBox.y + fieldBox.height).toBeLessThanOrEqual(frameBox.y + frameBox.height + 0.5);
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe(during.body);

		await field.fill("");
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe(oneLine);
	});

	test("reduced motion jumps straight to the new height", async ({ page }) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto("/bots/inbox");
		const field = page.locator('[data-ref="composer"]').getByRole("textbox", { name: "Message" });
		await field.fill("one\ntwo\nthree");
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const { frame, body } = await frameAndBody(page);
		expect(frame).toBe(body);
	});
});
