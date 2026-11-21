// What a bot knows of the owner's apps (spec section 9): the apps it uses (their tools load with tool_search), the
// owner's other connected apps it could ask for with use_app, and the line that keeps a request to act "through my
// Gmail" from being done another way. Copied from the Worker's tools/catalog.ts (appsText) and BotObject (#appsView,
// #useAppTool); their edges changed from the user object to the account's connectors.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { gateMessage, type Gate } from "../actions/action-tools.ts";
import type { AccountConnectors } from "./account.ts";

export interface AppsView {
	mine: { id: string; name: string; connected: boolean }[];
	/** Connected to the owner's account, not turned on for this bot. */
	others: { id: string; name: string }[];
}

/**
 * Which apps the bot may use, so a request to act "through my Gmail" is never quietly done another way: an app the
 * owner connected but this bot lacks is asked for with use_app; one nobody connected is reported.
 */
export function appsText(view: AppsView): string {
	const list = (names: string[]) => names.join(", ");
	return [
		view.mine.length
			? `Apps you use (load their tools with tool_search): ${list(view.mine.map((app) => (app.connected ? app.name : `${app.name} (the owner must reconnect it)`)))}.`
			: "You use no apps yet.",
		...(view.others.length
			? [
					`Connected to the owner's account but not turned on for you: ${list(view.others.map((app) => app.name))}. To use one, load use_app with tool_search and call it; the owner approves it first.`,
				]
			: []),
		"When the owner asks you to act through an app you cannot use, say so plainly and offer use_app or ask them to connect it with Connect apps; never do it another way instead. send_email sends from your own address, never from the owner's mailbox.",
	].join("\n");
}

/** The apps this bot uses and the owner's other connected apps, by name (the prompt's apps section and use_app). */
export async function appsView(connectors: AccountConnectors, enabled: readonly string[]): Promise<AppsView> {
	const connections = await connectors.connections();
	const connected = Object.keys(connections).filter((id) => connections[id]?.status === "connected");
	const ids = [...new Set([...enabled, ...Object.keys(connections)])];
	const entries = ids.length ? await connectors.catalog({ ids }) : [];
	const name = (id: string) => entries.find((entry) => entry.id === id)?.name ?? id;
	return {
		mine: enabled.map((id) => ({ id, name: name(id), connected: connected.includes(id) })),
		others: connected.filter((id) => !enabled.includes(id)).map((id) => ({ id, name: name(id) })),
	};
}

/** Asks the owner, with a card, to turn on one of their connected apps for this bot (spec section 9: "asks first"). */
export function useAppTool(deps: {
	view(): Promise<AppsView>;
	botName(): Promise<string>;
	gate: Gate;
}): ToolRegistration {
	return defineTool({
		name: "use_app",
		description:
			"Ask the owner to turn on one of their connected apps for you, by its name or id (see the apps section). They approve a card first; after that its tools load with tool_search.",
		// Found through tool_search (the apps section names it): the visible tools are kept within their budget.
		deferred: true,
		parameters: obj({ app: str() }),
		execute: async ({ app }) => {
			const say = (value: string, isError = false) => ({
				output: [{ type: "text" as const, text: value }],
				...(isError ? { isError } : {}),
			});
			const view = await deps.view();
			const wanted = app.trim().toLowerCase();
			const match = (entry: { id: string; name: string }) =>
				entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted;
			const mine = view.mine.find(match);
			if (mine)
				return say(
					mine.connected
						? `${mine.name} is already yours; load its tools with tool_search.`
						: `${mine.name} is yours but the owner must reconnect it in Connect apps.`,
				);
			const other = view.others.find(match);
			if (!other)
				return say(
					`${app} is not connected to the owner's account. Tell them, and ask them to connect it with Connect apps.`,
					true,
				);
			const result = await deps.gate(
				{
					tool: "bot.use_app",
					title: `Let ${await deps.botName()} use ${other.name}`,
					target: other.id,
					args: { appId: other.id },
				},
				{ alwaysAsk: true },
			);
			const message = gateMessage(result);
			return say(message.text, message.isError);
		},
	}) as ToolRegistration;
}
