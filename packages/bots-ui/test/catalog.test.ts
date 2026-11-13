import type { CatalogEntry } from "@knightcode/bots-protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppTile, catalogSections } from "../src/connectors/Catalog.tsx";

const app = (id: string, category: CatalogEntry["category"], connected = false): CatalogEntry => ({
	id,
	name: id,
	maker: id,
	category,
	icon: id,
	description: "",
	auth: "oauth",
	skills: [],
	permissions: { reads: "auto", writes: "approval", tools: {} },
	...(connected ? { connection: { status: "connected" as const, connectedAt: 0 } } : {}),
});

describe("AppTile", () => {
	it("renders the supplied app logo rather than only its initial", () => {
		const html = renderToStaticMarkup(
			createElement(AppTile, {
				entry: { name: "Gmail", icon: "https://logos.composio.dev/api/gmail" },
			}),
		);
		expect(html).toContain("<img");
		expect(html).toContain('src="https://logos.composio.dev/api/gmail"');
	});

	it("keeps an initial when the app has no logo", () => {
		const html = renderToStaticMarkup(createElement(AppTile, { entry: { name: "Custom", icon: "" } }));
		expect(html).not.toContain("<img");
		expect(html).toContain(">C</span>");
	});
});

describe("catalogSections", () => {
	const entries = [
		app("gh", "developer", true),
		...["a", "b", "c", "d", "e", "f", "g"].map((id) => app(id, "data")),
		...["p1", "p2", "p3", "p4", "p5", "p6", "p7"].map((id) => app(id, "productivity")),
	];
	it("shows each app once in All: six recommended first, then categories without them", () => {
		const sections = catalogSections(entries, ["developer", "productivity", "data"], "all");
		expect(sections.map((s) => [s.id, s.entries.map((e) => e.id), s.more])).toEqual([
			["recommended", ["a", "b", "c", "d", "e", "f"], true],
			["developer", ["gh"], false],
			["productivity", ["p1", "p2", "p3", "p4", "p5", "p6"], true],
			["data", ["g"], false],
		]);
	});
	it("lists everything under a single filter", () => {
		expect(catalogSections(entries, [], "productivity")[0]!.entries).toHaveLength(7);
		expect(catalogSections(entries, [], "connected")[0]!.entries.map((e) => e.id)).toEqual(["gh"]);
		expect(catalogSections(entries, [], "recommended")[0]!.entries).toHaveLength(14);
	});
});
