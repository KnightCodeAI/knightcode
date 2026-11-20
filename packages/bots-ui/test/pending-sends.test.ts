// A sent message shows until the view has it, in a short chat and in a long one whose view is a window.
import { expect, it } from "vitest";
import { unconfirmedSends } from "../src/chat/ChatView.tsx";

const row = (id: string) => ({ id, text: id, at: 0 });
const msgs = (...ids: string[]) => ids.map((id) => ({ id }));

it("confirms sends by the user messages that arrive after the last one at send time", () => {
	const pending = { after: "m3", rows: [row("a"), row("b")] };
	expect(unconfirmedSends(msgs("m1", "m2", "m3"), pending)).toHaveLength(2);
	expect(unconfirmedSends(msgs("m1", "m2", "m3", "n1"), pending)).toEqual([row("b")]);
	// A window over a long chat: an old message left as a new one came; the count of messages did not change.
	expect(unconfirmedSends(msgs("m2", "m3", "n1"), pending)).toEqual([row("b")]);
	expect(unconfirmedSends(msgs("m3", "n1", "n2"), pending)).toEqual([]);
	// Earlier messages loaded above do not confirm anything.
	expect(unconfirmedSends(msgs("m0", "m1", "m2", "m3"), pending)).toHaveLength(2);
	// The first message of a chat.
	expect(unconfirmedSends(msgs(), { rows: [row("a")] })).toHaveLength(1);
	expect(unconfirmedSends(msgs("n1"), { rows: [row("a")] })).toEqual([]);
});
