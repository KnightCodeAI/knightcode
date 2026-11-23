// Where a sign-in sends the browser next: only somewhere on this site.
import { describe, expect, it } from "vitest";
import { safeNext } from "../src/auth/index.ts";

describe("next=", () => {
	it("cannot leave the site after URL normalization", () => {
		expect(safeNext("/\t/evil.example")).toBe("/");
		expect(safeNext("/\\evil.example")).toBe("/");
		expect(safeNext("//evil.example")).toBe("/");
		expect(safeNext("/bots/b1?tab=chat#x")).toBe("/bots/b1?tab=chat#x");
	});
});
