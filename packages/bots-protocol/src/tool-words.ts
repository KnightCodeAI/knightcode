// Whether an app tool deletes or destroys something, read from its name, shared by the server (which asks before it)
// and the permissions page (which marks it). The action is the name's first verb: "GMAIL_DELETE_MESSAGE" (after the
// app's own prefix), "delete_issue", "deleteItem" or "mutate_removeMember". A word that only names what the tool acts on
// does not count: "list_deleted_items", "get_trash_settings" and "mark_spam" are not deletes. Archive counts, as some
// apps call their delete that; unarchive does not.
const DESTROYING = new Set([
	"delete",
	"del",
	"trash",
	"destroy",
	"erase",
	"purge",
	"wipe",
	"discard",
	"remove",
	"archive",
	"drop",
]);

/** The words of a tool name: snake, kebab, dotted and camel case split, lower-cased. */
export function toolWords(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((word) => word.toLowerCase());
}

/** Whether `name`'s first verb deletes or destroys; `appId` is the app's own prefix, skipped when the name starts with it. */
export function destroysByName(name: string, appId?: string): boolean {
	let words = toolWords(name);
	const prefix = appId ? toolWords(appId) : [];
	if (prefix.length && prefix.every((word, i) => words[i] === word)) words = words.slice(prefix.length);
	// A GraphQL mutation's tool is named "mutate_<field>".
	if (words[0] === "mutate") words = words.slice(1);
	return words[0] !== undefined && DESTROYING.has(words[0]);
}
