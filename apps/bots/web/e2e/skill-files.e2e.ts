// apps/bots/web/e2e/skill-files.e2e.ts: a skill's files in the skills library: added in the editor, kept when the skill
// is saved, opened again from the server, and listed in a GitHub preview before they are brought.
import { expect, REAL, test } from "./fixtures.ts";

test("a skill keeps the files added in its editor, and they open again after saving", async ({ page }) => {
	await page.goto("/skills");
	await page.getByRole("button", { name: "New skill" }).click();
	const editor = page.getByRole("dialog", { name: "New skill" });
	await editor.getByRole("textbox", { name: "Skill name" }).fill("csv-report");
	await editor.getByRole("textbox", { name: "When to use it" }).fill("Summarize a CSV file");
	await editor.getByRole("textbox", { name: "Steps" }).fill("Run scripts/summarize.py, laid out as references/format.md says.");
	await expect(editor.getByText("Optional. Add references")).toBeVisible();

	// A script, from the picker, into scripts/.
	await editor.getByRole("button", { name: "Add files" }).click();
	const chooser = page.waitForEvent("filechooser");
	await page.getByRole("menuitem", { name: /Scripts/ }).click();
	await (await chooser).setFiles({ name: "summarize.py", mimeType: "text/x-python", buffer: Buffer.from("print('rows: 3')\n") });
	await expect(editor.getByRole("button", { name: "scripts/summarize.py (17 B, new)" })).toContainText("New");

	// A reference, written here; a path outside the folder is refused before it is sent.
	await editor.getByRole("button", { name: "Add files" }).click();
	await page.getByRole("menuitem", { name: "New text file" }).click();
	const file = page.getByRole("dialog", { name: "New file" });
	await file.getByRole("textbox", { name: "File path" }).fill("../outside.md");
	await expect(file.getByText("Use a path inside the skill's folder")).toBeVisible();
	await expect(file.getByRole("button", { name: "Add file" })).toBeDisabled();
	await file.getByRole("textbox", { name: "File path" }).fill("references/format.md");
	await file.getByRole("textbox", { name: "File contents" }).fill("# Format\nOne line per column.");
	await file.getByRole("button", { name: "Add file" }).click();
	await expect(editor.getByText(/^2 · /)).toBeVisible();
	await editor.getByRole("button", { name: "Save" }).click();

	// Listed with its files, and they open from the server.
	await expect(page.getByRole("button", { name: /csv-report .*2 files · .*Summarize a CSV file/ })).toBeVisible();
	await page.getByRole("button", { name: "Edit csv-report" }).click();
	const saved = page.getByRole("dialog", { name: "csv-report" });
	// Saved: no longer marked new.
	const format = saved.getByRole("button", { name: /^references\/format\.md \(\d+ B\)$/ });
	await expect(format).not.toContainText("New");
	await format.click();
	await expect(page.getByRole("textbox", { name: "File contents" })).toHaveValue("# Format\nOne line per column.");
	await page.getByRole("dialog", { name: "format.md" }).getByRole("button", { name: "Close", exact: true }).click();

	// Removing a file waits for Save.
	await saved.getByRole("button", { name: "Remove scripts/summarize.py" }).click();
	await expect(saved.getByText("1 file is removed when you save.")).toBeVisible();
	await saved.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("button", { name: /csv-report .*1 file · / })).toBeVisible();
});

test("a GitHub preview lists each skill's files, and adding brings them", async ({ page }) => {
	test.skip(REAL, "the real backend reads the real GitHub, where acme/skills has no skills");
	await page.goto("/skills");
	await page.getByRole("button", { name: "From GitHub" }).click();
	const dialog = page.getByRole("dialog", { name: "Add skills from GitHub" });
	await dialog.getByRole("textbox", { name: "Repository URL" }).fill("https://github.com/acme/skills");
	await dialog.getByRole("button", { name: "Preview" }).click();
	await expect(dialog.getByText(/2 files · /)).toBeVisible();
	await dialog.getByRole("button", { name: "Add 1 skill" }).click();
	await expect(page.getByRole("button", { name: /release-notes .*2 files · / })).toBeVisible();
});
