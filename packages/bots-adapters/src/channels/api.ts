// The "api" channel's sender: work sent through an API key has no chat to answer in, so what the bot's run sends it
// (progress, a wait on the owner, a refusal, the answer) is recorded on the task the key holder reads.
import { apiTaskHeard } from "@knightcode/bots-core/api";
import type { ChannelSender } from "@knightcode/bots-core/channels";
import type { Database } from "@knightcode/bots-ports";

export function apiSender(database: Database): ChannelSender {
	return {
		send: async (link, message) => {
			await database.account(link.accountId, (sql) => apiTaskHeard(sql, link.externalChat, message));
			return { ok: true };
		},
	};
}
