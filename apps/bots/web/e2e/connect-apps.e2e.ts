// The sidebar's app logos overlap at rest and fan out on pointer hover without moving the label, to the measured values.
import { expect, test } from "./fixtures.ts";

for (const colorScheme of ["light", "dark"] as const) {
	test.describe(`${colorScheme} Connect apps`, () => {
		test.use({ colorScheme, reducedMotion: "no-preference" });

		test("fans out overlapping logos on hover and returns to the compact stack", async ({ page }) => {
			await page.goto("/bots/inbox");
			await page.evaluate(() => document.fonts.ready);
			const button = page.getByRole("button", { name: "Connect apps", exact: true });
			const logos = button.locator(".kb-app-logo");
			await expect(logos).toHaveCount(3);
			for (const logo of await logos.all()) {
				await expect(logo).toHaveCSS("padding", "1px");
				await expect(logo).toHaveCSS("border-radius", "6px");
				await expect(logo.locator(".kb-app-tile")).toHaveCSS("border-radius", "4px");
				await expect(logo).toHaveCSS("transform", "none");
			}
			const label = button.locator(":scope > span").first();
			const restLabel = (await label.boundingBox())!;
			const first = (await logos.first().boundingBox())!;
			const last = (await logos.last().boundingBox())!;
			const restWidth = last.x + last.width - first.x;
			expect(first.width).toBe(18);
			expect(restWidth).toBe(42);
			await button.hover();
			await expect(logos.nth(0)).toHaveCSS("transform", "matrix(0.990268, -0.139173, 0.139173, 0.990268, -3, 0)");
			await expect(logos.nth(1)).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, -1)");
			await expect(logos.nth(2)).toHaveCSS("transform", "matrix(0.990268, 0.139173, -0.139173, 0.990268, 3, 0)");
			await expect.poll(async () => {
				const start = (await logos.first().boundingBox())!;
				const end = (await logos.last().boundingBox())!;
				return end.x + end.width - start.x;
			}).toBeGreaterThan(restWidth + 2);
			expect(await label.boundingBox()).toEqual(restLabel);
			// The rings around the logos take the button's hover colour, not its resting one.
			const backgrounds = () =>
				button.evaluate((el) => [el, ...el.querySelectorAll(".kb-app-logo")].map((n) => getComputedStyle(n).backgroundColor));
			await expect.poll(async () => new Set(await backgrounds()).size).toBe(1);
			const [hovered] = await backgrounds();
			await page.mouse.move(400, 100);
			await expect.poll(async () => (await backgrounds())[0]).not.toBe(hovered);
			for (const logo of await logos.all()) await expect(logo).toHaveCSS("transform", "none");
			await button.click();
			await expect(page.getByRole("dialog", { name: "Connect apps", exact: true })).toBeVisible();
		});
	});
}

test("reduced motion keeps the logos still on hover", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/bots/inbox");
	const button = page.getByRole("button", { name: "Connect apps", exact: true });
	await button.hover();
	for (const logo of await button.locator(".kb-app-logo").all()) {
		await expect(logo).toHaveCSS("transition-duration", "0s");
		await expect(logo).toHaveCSS("transform", "none");
	}
});
