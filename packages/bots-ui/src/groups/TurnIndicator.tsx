// Who is working in a group right now, as the transcript's last row: "Working on it…" until a bot starts its reply,
// then "Reviewer is working…", "Reviewer and Social are working…".
import type { Bot, ConversationView } from "@knightcode/bots-protocol";
import { BotAvatar } from "../avatar/BotAvatar.tsx";

/** The names of the bots replying (empty before any starts), or undefined when the group is idle. */
export function workingNames(view: ConversationView | undefined, bots: ReadonlyMap<string, Bot>): string[] | undefined {
	if (!view?.running) return undefined;
	return [
		...new Set(
			view.entries.flatMap((e) =>
				e.kind === "message" && e.streaming && e.botId ? [bots.get(e.botId)?.name ?? "A bot"] : [],
			),
		),
	];
}

export function GroupWorking({
	view,
	bots,
	lead,
}: {
	view: ConversationView | undefined;
	bots: ReadonlyMap<string, Bot>;
	lead: Bot | undefined;
}) {
	const names = workingNames(view, bots);
	if (!names) return null;
	const streaming = view?.entries.findLast((e) => e.kind === "message" && e.streaming && e.botId);
	const face = (streaming?.kind === "message" && streaming.botId && bots.get(streaming.botId)) || lead;
	const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
	return (
		<div className="kb-activity-mark" role="status" data-ref="working">
			{face && (
				<span className="kb-activity-mark__avatar" data-avatar-box="">
					<BotAvatar bot={face} state="thinking" size={28} />
				</span>
			)}
			<span className="kb-activity-mark__label">
				{who ? (
					<>
						{who} {names.length > 1 ? "are" : "is"} <span className="kb-shimmer">working…</span>
					</>
				) : (
					<span className="kb-shimmer">Working on it…</span>
				)}
			</span>
		</div>
	);
}
