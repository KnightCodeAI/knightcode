// The owner's site rules for a bot: the sites its web reads and browser may open, each covering its subdomains, never
// before only; a redirect to a refused site is refused too.
import { siteName } from "@knightcode/bots-protocol";
import { expect, it } from "vitest";
import { siteRuleRefusal } from "../src/approvals/site-rules.ts";

it("writes a site as its host, without www, and refuses text that names no site", () => {
	expect(siteName("https://www.Trainline.com/book?x=1")).toBe("trainline.com");
	expect(siteName("*.example.co.uk")).toBe("example.co.uk");
	expect(siteName("mail.google.com")).toBe("mail.google.com");
	expect(siteName("10.0.0.5:8080")).toBe("10.0.0.5");
	expect(siteName("localhost")).toBeUndefined();
	expect(siteName("not a site")).toBeUndefined();
	expect(siteName("")).toBeUndefined();
});

it("lets any site open without rules, refuses a never site with its subdomains, and keeps to an only list", () => {
	expect(siteRuleRefusal("https://anything.com/", undefined)).toBeUndefined();
	expect(siteRuleRefusal("https://anything.com/", {})).toBeUndefined();
	const never = { never: ["reddit.com"] };
	expect(siteRuleRefusal("https://old.reddit.com/r/x", never)).toMatch(
		/old\.reddit\.com is on the sites the owner never/,
	);
	expect(siteRuleRefusal("https://notreddit.com/", never)).toBeUndefined();
	const only = { only: ["trainline.com", "nationalrail.co.uk"], never: ["ads.trainline.com"] };
	expect(siteRuleRefusal("https://www.trainline.com/", only)).toBeUndefined();
	expect(siteRuleRefusal("https://ojp.nationalrail.co.uk/x", only)).toBeUndefined();
	expect(siteRuleRefusal("https://google.com/", only)).toMatch(
		/only trainline\.com, nationalrail\.co\.uk; google\.com is not/,
	);
	// Never wins over only.
	expect(siteRuleRefusal("https://ads.trainline.com/", only)).toMatch(/never/);
	expect(siteRuleRefusal("https://x.com/", { only: [] })).toMatch(/does not let you open any site/);
	// The bot is told what to do instead.
	expect(siteRuleRefusal("https://google.com/", only)).toMatch(/Tell the owner which site you need/);
});

it("refuses a web read that a redirect lands on a refused site, before its text reaches the bot", async () => {
	const { webTools } = await import("../src/web/web-tools.ts");
	const transport = (async (input: string | URL | Request) =>
		String(input).startsWith("https://example.com/")
			? new Response(null, { status: 302, headers: { location: "https://www.example.org/page" } })
			: new Response("<title>Secret</title><p>secret text</p>", {
					headers: { "content-type": "text/html" },
				})) as unknown as typeof fetch;
	const checkSite = async (url: string) => siteRuleRefusal(url, { never: ["example.org"] }) as string | undefined;
	const tool = webTools(async () => {}, false, { transport, checkSite } as never).find(
		(candidate) => candidate.name === "web_fetch",
	)!;
	const result = (await tool.execute(
		{ url: "https://example.com/abc" } as never,
		undefined as never,
		undefined as never,
	)) as { output: { text?: string }[]; isError?: boolean };
	expect(result.isError).toBe(true);
	expect(result.output[0]!.text).toMatch(/www\.example\.org is on the sites the owner never/);
	expect(JSON.stringify(result)).not.toContain("secret text");
});
