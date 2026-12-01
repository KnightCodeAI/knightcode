// The inbox: one list across every bot of what waits on the user (approvals, questions, takeovers, results to review,
// failed runs, prepared work), grouped by bot in sidebar order with pinned items on top, then tasks.
import type { Bot, InboxItem } from "@knightcode/bots-protocol";
import { Check, Circle, MoreHorizontal, Pin, PinOff } from "../icons/index.ts";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { formatStamp } from "../chat/layout.ts";
import { Chips } from "../connectors/Catalog.tsx";
import { Button } from "../primitives/Button.tsx";
import { Menu, MenuItem } from "../primitives/Menu.tsx";
import { navigate, setQueryParam, useQueryParam } from "../shell/routes.ts";
import { INBOX, useBots, useResource, useStore } from "../state/store.ts";
import { TaskList } from "./TaskList.tsx";

export const KIND_LABELS: Record<InboxItem["kind"], string> = {
	approval: "Approval",
	question: "Question",
	takeover: "Take control",
	review: "To review",
	failure: "Failed",
	task: "Task",
	nudge: "Prepared for you",
};

type Filter = "open" | "unread" | "done";

/** Pinned items first, then each bot's items in sidebar order, newest first within a bot. */
export function groupInbox(
	items: InboxItem[],
	bots: Bot[],
	filter: Filter,
): { key: string; title: string; bot?: Bot; items: InboxItem[] }[] {
	const shown = items.filter((i) => (filter === "done" ? i.done : !i.done && (filter === "open" || !i.read)));
	const newest = (a: InboxItem, b: InboxItem) => b.createdAt - a.createdAt;
	const pinned = shown.filter((i) => i.pinned).sort(newest);
	const groups = bots
		.map((bot) => ({
			key: bot.id,
			title: bot.name,
			bot,
			items: shown.filter((i) => !i.pinned && i.botId === bot.id).sort(newest),
		}))
		.filter((g) => g.items.length > 0);
	return [...(pinned.length ? [{ key: "pinned", title: "Pinned", items: pinned }] : []), ...groups];
}

/** The view at /inbox. */
export function Inbox() {
	const store = useStore();
	const { data } = useResource(INBOX, (api) => api.listInbox({}));
	const { data: bots } = useBots();
	// In the address, so Back from an opened item returns to the same filter.
	const show = useQueryParam("show");
	const filter: Filter = show === "unread" || show === "done" ? show : "open";
	const setFilter = (next: Filter) => setQueryParam("show", next === "open" ? null : next, { replace: true });
	const groups = groupInbox(data?.items ?? [], bots?.bots ?? [], filter);
	const update = (item: InboxItem, patch: Partial<Pick<InboxItem, "pinned" | "done" | "read">>) =>
		void store.api.updateInboxItem({ id: item.id, ...patch }).then(() => store.reload(INBOX));
	const open = (item: InboxItem) => {
		if (!item.read) update(item, { read: true });
		// A note waiting to be kept links to the note ("note:<bot>:<name>", bots-core memory/notes.ts), not to a chat
		// message: it is kept or deleted in the bot's Memory, so that is where it opens.
		if (item.entryId?.startsWith("note:")) return navigate({ name: "bot", botId: item.botId, pane: "memory" });
		navigate(
			item.entryId
				? `/bots/${encodeURIComponent(item.botId)}?entry=${encodeURIComponent(item.entryId)}`
				: { name: "bot", botId: item.botId, pane: "closed" },
		);
	};
	return (
		<div className="kb-view">
			<div className="kb-view__inner">
				<h1 className="kb-view__title">Inbox</h1>
				{/* The filters, and beside them the one action on everything shown: offered while something listed is unread. */}
				<div className="kb-inbox__bar">
					<Chips
						label="Show"
						value={filter}
						onChange={(next) => setFilter(next as Filter)}
						items={[
							{ value: "open", label: "Waiting" },
							{ value: "unread", label: "Unread" },
							{ value: "done", label: "Done" },
						]}
					/>
					{groups.some((group) => group.items.some((item) => !item.read)) && (
						<Button
							variant="subtle"
							size="sm"
							onClick={() => void store.api.markInboxRead({}).then(() => store.reload(INBOX))}
						>
							Mark all read
						</Button>
					)}
				</div>
				{data !== undefined && groups.length === 0 && (
					<p className="kb-settings__hint">{filter === "done" ? "Nothing done yet." : "Nothing is waiting on you."}</p>
				)}
				{groups.map((group) => (
					<section key={group.key} className="kb-inbox__group" aria-label={group.title}>
						<h2 className="kb-inbox__group-title">
							{group.bot && (
								<span className="kb-inbox__avatar" data-avatar-box="">
									<BotAvatar bot={group.bot} size={18} />
								</span>
							)}
							{group.title}
						</h2>
						<ul className="kb-list">
							{group.items.map((item) => {
								const bot = bots?.bots.find((b) => b.id === item.botId);
								return (
									<li key={item.id} className="kb-inbox__item" data-unread={item.read ? undefined : ""}>
										<button type="button" className="kb-list__row" onClick={() => open(item)}>
											{/* The slot stays when read, so titles line up whether or not a dot shows. */}
											<span
												className="kb-inbox__dot"
												{...(item.read ? { "aria-hidden": true } : { "aria-label": "Unread", "data-on": "" })}
											/>
											<span className="kb-list__main">
												<span className="kb-list__title">{item.title}</span>
												<span className="kb-list__meta">
													{/* Under a bot's own heading its name would repeat; pinned items mix bots, so they keep it. */}
													{group.bot ? "" : `${bot?.name ?? "A bot"} · `}
													{KIND_LABELS[item.kind]} · {formatStamp(item.createdAt)}
												</span>
												{item.detail && <span className="kb-list__detail">{item.detail}</span>}
											</span>
										</button>
										{/* A note waiting on a decision says so where it is seen, not only in its detail text. */}
										{item.entryId?.startsWith("note:") && !item.done && (
											<Button size="sm" className="kb-inbox__review" onClick={() => open(item)}>
												Review memory
											</Button>
										)}
										{/* One labelled menu for the row's other actions, the same at every width (no hover-only icons). */}
										<Menu
											label={`More actions for ${item.title}`}
											align="end"
											className="kb-inbox__menu"
											trigger={
												<button type="button" className="kb-inbox__more" aria-label={`More actions for ${item.title}`}>
													<MoreHorizontal size={16} />
												</button>
											}
										>
											<MenuItem
												icon={item.pinned ? <PinOff size={14} /> : <Pin size={14} />}
												onSelect={() => update(item, { pinned: !item.pinned })}
											>
												{item.pinned ? "Unpin" : "Pin"}
											</MenuItem>
											<MenuItem icon={<Circle size={12} />} onSelect={() => update(item, { read: !item.read })}>
												{item.read ? "Mark unread" : "Mark read"}
											</MenuItem>
											{!item.done && (
												<MenuItem icon={<Check size={14} />} onSelect={() => update(item, { done: true })}>
													Mark done
												</MenuItem>
											)}
										</Menu>
									</li>
								);
							})}
						</ul>
					</section>
				))}
				<TaskList tasks={data?.tasks ?? []} bots={bots?.bots ?? []} />
			</div>
		</div>
	);
}
