// The Connect apps button renders real catalog logos, not alphabetical initials such as 0, 1 and 2.
import { createApiClient, createFakeBackend } from "@knightcode/bots-protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Sidebar } from "../src/shell/Sidebar.tsx";
import { ThreadSocket } from "../src/state/socket.ts";
import { BOTS, BotsStore, StoreContext } from "../src/state/store.ts";

it("shows three catalog logo images beside Connect apps", async () => {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.example");
	const store = new BotsStore(
		api,
		new ThreadSocket(
			() => fake.connect(),
			async () => "ticket",
		),
	);
	store.set(BOTS, () => ({ bots: [], groups: [], sections: [] }));
	store.set("account", () => fake.state.account);
	store.set("billing", () => fake.state.billing);
	store.set("catalog", () => ({
		entries: fake.state.catalog
			.slice(0, 3)
			.map((entry, i) => ({ ...entry, icon: `https://logos.example/app-${i}.svg` })),
	}));
	const html = renderToStaticMarkup(
		createElement(
			StoreContext.Provider,
			{ value: store },
			createElement(Sidebar, { route: { name: "connectors" }, onSearch: () => {} }),
		),
	);
	const button = html.match(/<button[^>]*aria-label="Connect apps"[^>]*>([\s\S]*?)<\/button>/)?.[1];
	expect(button).toBeDefined();
	expect(button?.match(/<img /g)).toHaveLength(3);
	expect(button).toContain('src="https://logos.example/app-0.svg"');
});
