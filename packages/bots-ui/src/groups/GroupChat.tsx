// A group chat: 2 to 10 bots and the user share one conversation. @Name wakes a bot, @everyone wakes all; with no
// mention the lead answers and can bring others in. Each bot keeps its own memory and computer.
import type { Group } from "@knightcode/bots-protocol";
import { ChevronRight } from "../icons/index.ts";
import { useMemo } from "react";
import { Thread } from "../chat/ChatView.tsx";
import { navigate } from "../shell/routes.ts";
import { useBots, useConversation } from "../state/store.ts";
import { GroupAvatar } from "./GroupAvatar.tsx";
import { GroupWorking } from "./TurnIndicator.tsx";

/** The middle column for one group. */
export function GroupChat({ group, paneOpen }: { group: Group; paneOpen: boolean }) {
	const target = useMemo(() => ({ groupId: group.id }), [group.id]);
	const view = useConversation(target);
	const { data } = useBots();
	const bots = useMemo(() => new Map((data?.bots ?? []).map((b) => [b.id, b])), [data]);
	const members = group.memberIds.map((id) => bots.get(id)).filter((b) => b !== undefined);
	return (
		<>
			<header className="kb-toolbar" data-ref="toolbar">
				<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
					<span role="heading" aria-level={1} aria-label={group.name} style={{ display: "flex", minWidth: 0 }}>
						<button
							type="button"
							className="kb-identity kb-identity--details kb-identity--group"
							aria-label="View group details"
							aria-expanded={paneOpen}
							title={members.map((b) => b.name).join(", ")}
							onClick={() => navigate({ name: "group", groupId: group.id, pane: paneOpen ? "closed" : "details" })}
						>
							<span className="kb-identity__group" data-avatar-box="">
								<GroupAvatar members={members} size={24} />
							</span>
							<span className="kb-identity__name">{group.name}</span>
							<span className="kb-identity__chevron" aria-hidden="true">
								<ChevronRight size={14} strokeWidth={2} />
							</span>
						</button>
					</span>
				</div>
			</header>
			<Thread
				key={group.id}
				target={target}
				view={view}
				name={group.name}
				tail={<GroupWorking view={view} bots={bots} lead={bots.get(group.leadId)} />}
			/>
		</>
	);
}
