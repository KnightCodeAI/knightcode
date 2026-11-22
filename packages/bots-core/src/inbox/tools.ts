// The bot's suggest_work tool (spec section 20): it proposes work it noticed as a card the owner answers in the chat
// (Do it / Not now), and the same item in their inbox, never doing it unless they accept. Copied from the Worker's
// BotObject (#libraryTools, suggest_work); its edges changed to `Database` in the account's scope, the card and the
// inbox item written in the same transaction as the suggestion, so the inbox never lags the card.
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str } from "@knightcode/schema";
import { SettingsStore } from "../bots/settings.ts";
import { addCard } from "../threads/host-entries.ts";
import { Inbox } from "./inbox.ts";
import { maySuggest, recordSuggestion } from "./suggestions.ts";

/** What suggest_work writes to, and what follows a card it shows. */
export interface SuggestToolContext {
	database: Database;
	accountId: string;
	botId: string;
	/** A suggestion card and its inbox item were added: the chat and the owner's open apps hear of them. */
	suggested(card: { entryId: string; title: string; detail?: string }): Promise<void>;
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** suggest_work for one bot. */
export function suggestTool(context: SuggestToolContext): ToolRegistration {
	const { database, accountId, botId } = context;
	return defineTool({
		name: "suggest_work",
		description: "Propose work you noticed to the owner (a card); never do it yourself unless they accept.",
		deferred: true,
		parameters: obj({
			title: str(),
			kind: str({ description: "A short category, e.g. invoices" }),
			detail: opt(str()),
		}),
		execute: async (args) => {
			const shown = await database.account(accountId, async (sql) => {
				const enabled = (await new SettingsStore(sql, accountId, botId).read()).suggestions === true;
				const allowed = await maySuggest(sql, { accountId, botId }, { enabled, kind: args.kind });
				if (!allowed.ok) return allowed;
				const suggestionId = await recordSuggestion(sql, { accountId, botId }, { kind: args.kind, title: args.title });
				const entry = await addCard(sql, accountId, botId, {
					type: "suggestion",
					suggestionId,
					text: (args.detail ? `${args.title}: ${args.detail}` : args.title).slice(0, 500),
					state: "open",
				});
				await new Inbox(sql, accountId).add({
					kind: "suggestion",
					botId,
					title: args.title,
					entryId: entry.id,
					...(args.detail ? { detail: args.detail } : {}),
				});
				return { ok: true as const, entryId: entry.id };
			});
			// Silent when not allowed: the owner sees nothing, and the bot is told not to retry.
			if (!shown.ok) return text(`Not shown: ${shown.reason}`);
			await context.suggested({
				entryId: shown.entryId,
				title: args.title,
				...(args.detail ? { detail: args.detail } : {}),
			});
			return text("Shown to the owner as a suggestion card. Do not start the work unless they accept it.");
		},
	}) as ToolRegistration;
}
