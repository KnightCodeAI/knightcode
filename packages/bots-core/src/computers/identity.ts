// Which computer a name stands for. An account has one shared computer, named by the account's id, where each bot is
// its own Linux user. A bot the owner gave a computer of its own has a second one, named by the account and the bot;
// only that bot runs on it.
// Copied from the Worker's computer/identity.ts unchanged.
const MARK = "/bot/";

/** The computer object's name: the account's shared computer, or `privateBotId`'s own. */
export const computerName = (accountId: string, privateBotId?: string) =>
	privateBotId ? `${accountId}${MARK}${privateBotId}` : accountId;

/** The account a computer belongs to, and the bot it is private to, if it is. */
export function parseComputerName(name: string): { accountId: string; botId?: string } {
	const at = name.indexOf(MARK);
	return at < 0 ? { accountId: name } : { accountId: name.slice(0, at), botId: name.slice(at + MARK.length) };
}
