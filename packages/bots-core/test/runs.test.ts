// Coding runs, the pure parts: repositories, branch names and titles as GitHub and people write them, the rules and
// script a run carries, and the run token (one run, refused when changed or expired). From the Worker's
// coding.test.ts (its first two cases), unchanged apart from the imports.
import { expect, it } from "vitest";
import { parseRepo } from "../src/runs/coding-runs.ts";
import { branchFor, CLOUD_AUTH_EXTENSION, RUN_SCRIPT, runRules, titleFor } from "../src/runs/run-script.ts";
import { signRunToken, verifyRunToken } from "../src/runs/run-token.ts";

const SECRET = "test-session-secret";

it("reads repositories, branch names and titles the way GitHub and people write them", () => {
	expect(
		[
			"ada/site",
			"https://github.com/ada/site.git",
			" ada/site/ ",
			"ada",
			"ada/site/extra",
			"../x",
			"ada/.git",
			"a b/c",
		].map(parseRepo),
	).toEqual(["ada/site", "ada/site", "ada/site", undefined, undefined, undefined, undefined, undefined]);
	expect(branchFor("Fix the footer link on the About page!", "code_0123456789abcdef")).toBe(
		"knightcode/fix-the-footer-link-on-the-about-page-abcdef",
	);
	expect(branchFor("¿¡", "code_0123456789abcdef")).toBe("knightcode/change-abcdef");
	expect(titleFor("Fix the footer\nand more")).toBe("Fix the footer");
	expect(titleFor("x".repeat(100))).toHaveLength(72);
	// The agent is told not to add attribution of its own; the commits are the bot's.
	expect(runRules({ botName: "Finley", branch: "b" })).toMatch(/do not add Co-Authored-By/);
	// A task that asks for a pull request is not reported as left undone: the host opens it.
	expect(runRules({ botName: "Finley", branch: "b" })).toMatch(/the pull request is opened for you/);
	// Nothing in the script or the extension may be read as a JavaScript template placeholder by mistake.
	expect(RUN_SCRIPT).not.toContain("undefined");
	expect(RUN_SCRIPT).toContain('"${2:-}"');
	expect(CLOUD_AUTH_EXTENSION).toContain('from "@knightcode/ai/providers/all"');
});

it("signs a run token for one run, and refuses a changed or expired one", async () => {
	const claims = { accountId: "acct", botId: "bot", runId: "code_1", providers: ["anthropic"] };
	const token = await signRunToken(SECRET, claims);
	expect(await verifyRunToken(SECRET, token)).toMatchObject(claims);
	const [payload, signature] = token.split(".");
	const forged = `${btoa(JSON.stringify({ ...claims, providers: ["openai"], expiresAt: Date.now() + 1e6 })).replace(/=+$/, "")}.${signature}`;
	expect(await verifyRunToken(SECRET, forged)).toBeUndefined();
	expect(await verifyRunToken("another-secret", token)).toBeUndefined();
	expect(await verifyRunToken(SECRET, `${payload}`)).toBeUndefined();
	expect(await verifyRunToken(SECRET, await signRunToken(SECRET, claims, -1))).toBeUndefined();
});
