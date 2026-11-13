// The group pill (measured in the reference): the 1:1 pill's size and 14px name, with a 24px cluster of the owner's
// initial and up to three faces, and no bot count.
import { expect, test } from "./fixtures.ts";

for (const colorScheme of ["light", "dark"] as const) {
	test.describe(`${colorScheme} group pill layout`, () => {
		test.use({ colorScheme });

		test("shows the owner and three faces beside the name without a bot count or hover", async ({ page }) => {
			await page.goto("/groups/all-hands?pane=closed");
			await page.mouse.move(0, 100);
			const pill = page.getByRole("button", { name: "View group details" });
			await expect(pill.getByText(/\d+ bots|\+\d/)).toHaveCount(0);
			await expect(pill.locator(".kb-identity__name")).toHaveText("All Hands");
			await expect(pill.locator(".kb-identity__chevron")).toHaveCSS("opacity", "0");
			await expect(pill).toHaveCSS("height", "41px");
			await expect(pill.locator(".kb-identity__name")).toHaveCSS("font-size", "14px");
			const surface = await pill.evaluate((element) =>
				getComputedStyle(element).getPropertyValue("--kb-color-surface").trim(),
			);
			await expect(pill).toHaveCSS("background-color", surface);

			const cluster = pill.locator(".kb-group-avatar");
			const box = (await cluster.boundingBox())!;
			expect(box.width).toBe(24);
			expect(box.height).toBe(24);
			await expect(cluster.locator(".kb-group-avatar__profile")).toHaveCount(1);
			await expect(cluster.locator("[data-avatar]")).toHaveCount(3);
		});

		test("keeps the owner's initial in the top row of the cluster", async ({ page }) => {
			await page.goto("/groups/launch?pane=details");
			const pill = page.getByRole("button", { name: "View group details" });
			const cluster = pill.locator(".kb-group-avatar");
			const profile = (await cluster.locator(".kb-group-avatar__profile").boundingBox())!;
			const faces = cluster.locator(".kb-group-avatar__cell:not(.kb-group-avatar__profile)");
			expect(await faces.count()).toBeGreaterThanOrEqual(2);
			for (const face of await faces.all()) expect(profile.y).toBeLessThanOrEqual((await face.boundingBox())!.y);
			await pill.click();
			await expect(pill).toHaveAttribute("aria-expanded", "false");
			await expect(page.getByRole("complementary", { name: "Group details" })).toBeHidden();
		});
	});
}
