/** The built-in composer keeps what a person typed: across a project change, and in the field's undo history. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { MOD, test } from "../parity/harness.ts";

test("choosing another project on the home screen keeps the draft", async ({ desktop }) => {
	const { page, app, root } = desktop;
	const other = join(root, "other-project");
	mkdirSync(other);
	const box = page.getByRole("textbox", { name: "Message", exact: true });
	await box.fill("refactor the parser");
	await app.evaluate(({ dialog }, path) => {
		dialog.showOpenDialog = (() =>
			Promise.resolve({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog;
	}, other);
	await page.getByRole("button", { name: /project\?$/ }).click();
	await page.getByText("Add a folder…").click();
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(/other-project\?$/);
	await expect(box).toHaveValue("refactor the parser");
});

test("a line break can be undone, and so can what was typed before it", async ({ desktop }) => {
	const { page } = desktop;
	const box = page.getByRole("textbox", { name: "Message", exact: true });
	await box.click();
	await page.keyboard.type("first words");
	await page.keyboard.press("Shift+Enter");
	await page.keyboard.type("second");
	await expect(box).toHaveValue("first words\nsecond");
	for (let i = 0; i < 30; i++) await page.keyboard.press(`${MOD}+Z`);
	await expect(box).toHaveValue("");
});
