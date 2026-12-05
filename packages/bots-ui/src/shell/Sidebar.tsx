// The sidebar: search and new bot, pinned bots and groups (dragged in and out), every other one by section, and the
// account footer. It folds into a rail of avatars when dragged narrow or with Ctrl+\.
import { type Bot, type Group, previewLine, type Section } from "@knightcode/bots-protocol";
import {
	Archive,
	ArrowUp,
	BookOpen,
	ChevronRight,
	Copy,
	Eraser,
	FileText,
	Gauge,
	Inbox,
	LayoutGridPlus,
	ListTodo,
	LogOut,
	MoreHorizontal,
	Pause,
	Pin,
	Play,
	PinOff,
	Plus,
	Search,
	Settings,
	Settings2,
	Smartphone,
	Sparkles,
	SquarePen,
	Undo2,
	Users,
} from "../icons/index.ts";
import {
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactElement,
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { BotAvatar, threadState } from "../avatar/BotAvatar.tsx";
import { StarBadge } from "../avatar/StarBadge.tsx";
import { GroupAvatar } from "../groups/GroupAvatar.tsx";
import { AppTile } from "../connectors/Catalog.tsx";
import { IconButton } from "../primitives/IconButton.tsx";
import { useLayer } from "../primitives/layer.tsx";
import { Menu, MenuItem, MenuSeparator, MenuSub } from "../primitives/Menu.tsx";
import { usePlatform } from "../platform.ts";
import { MobileApp } from "./MobileApp.tsx";
import { useIsPhone } from "./MobileNav.tsx";
import { signOut } from "./signOut.ts";
import { useToast } from "../primitives/Toast.tsx";
import { BOTS, type BotList, useBots, useConversation, useResource, useStore } from "../state/store.ts";
import { navigate, type Route } from "./routes.ts";
import { type DropArea, type PinDrag, type PinDragHandlers, usePinDrag } from "./usePinDrag.tsx";

/** The archived bots, fetched while the archive is open. */
const ARCHIVED_BOTS = "bots:archived";

export interface SidebarProps {
	route: Route;
	onSearch: () => void;
	/** At the start of the header, before the buttons. */
	header?: ReactNode;
}

type Item = Bot | Group;

const isGroup = (item: Item): item is Group => "memberIds" in item;

/** What every item in the sidebar needs besides itself: where it is, the bots groups draw, and the drag. */
interface ItemContext {
	activeId: string | undefined;
	bots: ReadonlyMap<string, Bot>;
	sections: Section[];
	drag: PinDrag | undefined;
	landing: string | undefined;
	bind: (item: Item, from: DropArea) => PinDragHandlers;
}

/** The left column. Rows are links in a navigation landmark, not list items. */
export function Sidebar({ route, onSearch, header }: SidebarProps) {
	const { data } = useBots();
	const store = useStore();
	const toast = useToast();
	const [showArchived, setShowArchived] = useState(false);
	// The active list leaves archived bots out, so the archive is its own request.
	const { data: archived } = useResource(showArchived ? ARCHIVED_BOTS : null, (api) =>
		api.listBots({ archived: true }),
	);
	const layout = useSidebarLayout();
	// A phone's sidebar is a drawer, always the full list.
	const phone = useIsPhone();
	const collapsed = layout.collapsed && !phone;
	const bots = showArchived ? (archived?.bots ?? []) : (data?.bots ?? []).filter((bot) => !bot.archived);
	const groups = showArchived ? [] : (data?.groups ?? []);
	const { pinned, sections, loose } = arrange(
		bots,
		groups,
		showArchived ? [] : (data?.sections ?? []),
		data?.pins ?? [],
	);
	const ghostSize = collapsed ? 36 : 44;
	const allBots = new Map((data?.bots ?? []).map((bot) => [bot.id, bot]));
	const list = useRef<HTMLDivElement>(null);
	/** Pins or unpins an item and, given an order, rearranges the pinned items to it. */
	const setPinned = async (item: Item, pin: boolean, order?: string[]) => {
		const flip = <T extends Item>(items: T[]) => items.map((i) => (i.id === item.id ? { ...i, pinned: pin } : i));
		// At once, so the ghost has the item's new place to land on.
		store.set<BotList>(
			BOTS,
			(list) => list && { ...list, bots: flip(list.bots), groups: flip(list.groups), pins: order ?? list.pins },
		);
		try {
			if (item.pinned !== pin)
				await (isGroup(item)
					? store.api.updateGroup({ groupId: item.id, pinned: pin })
					: store.api.updateBot({ botId: item.id, pinned: pin }));
			if (order) await store.api.setPins({ itemIds: order });
		} catch {
			store.reload(BOTS);
			toast({
				text: `Couldn't ${item.pinned === pin ? "move" : pin ? "pin" : "unpin"} ${item.name}`,
				detail: "Try again.",
				tone: "error",
				bot: isGroup(item) ? undefined : item,
			});
		}
	};
	const drop = (final: PinDrag) => {
		if (final.over === "pins") {
			const order = withPin(pinned, final).map((item) => item.id);
			if (!final.item.pinned || order.join() !== pinned.map((item) => item.id).join())
				void setPinned(final.item, true, order);
		} else if (final.from === "pins") void setPinned(final.item, false);
	};
	const { drag, landing, bind, ghostLayer } = usePinDrag(list, drop, (item) => (
		<span className="kb-pin-ghost__card">
			<span className="kb-pin-ghost__avatar" data-avatar-box="" style={{ width: ghostSize, height: ghostSize }}>
				<ItemAvatar item={item} bots={allBots} size={ghostSize} />
			</span>
			{!collapsed && <span className="kb-pin-ghost__name">{item.name}</span>}
		</span>
	));
	const ctx: ItemContext = {
		activeId: route.name === "bot" ? route.botId : route.name === "group" ? route.groupId : undefined,
		bots: allBots,
		sections: data?.sections ?? [],
		drag,
		landing,
		bind,
	};
	useEffect(() => {
		const onKey = (event: globalThis.KeyboardEvent) => {
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "\\") {
				event.preventDefault();
				layout.setCollapsed(!layout.collapsed);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [layout]);
	const row = (item: Item) =>
		collapsed ? (
			<RailItem key={item.id} item={item} from="list" ctx={ctx} />
		) : isGroup(item) ? (
			<GroupRow key={item.id} group={item} ctx={ctx} />
		) : (
			<BotRow key={item.id} bot={item} ctx={ctx} />
		);
	// Dragging from the list shows the pinned area even while nothing is pinned yet.
	const pinsOpen = pinned.length > 0 || drag?.from === "list";
	// Over the pinned area, the held item already shows (dimmed) where it would go, and the others make room.
	const shownPins = drag?.over === "pins" ? withPin(pinned, drag) : pinned;
	return (
		<nav
			className="kb-sidebar"
			aria-label="Bots"
			data-ref="sidebar"
			data-collapsed={collapsed ? "" : undefined}
			data-folding={layout.folding ? "" : undefined}
			data-pin-drop="list"
		>
			<div className="kb-sidebar__header" data-ref="sidebar-header">
				{header && <div className="kb-sidebar__header-start kb-host">{header}</div>}
				{!collapsed && (
					<>
						<IconButton
							label="Search"
							icon={<Search size={16} strokeWidth={1.75} />}
							onClick={onSearch}
							data-ref="sidebar-search"
						/>
						<IconButton
							label="New bot"
							icon={<Plus size={16} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "new", tab: "create" })}
							data-ref="sidebar-new"
						/>
					</>
				)}
			</div>
			<RailTips enabled={collapsed && !drag}>
				<ScrollList listRef={list} collapsed={collapsed}>
					<div className="kb-sidebar__rows" data-ref="sidebar-rows">
						{showArchived && (
							<button
								type="button"
								className="kb-sidebar__section"
								onClick={() => setShowArchived(false)}
								style={{ border: 0, background: "none", textAlign: "start", cursor: "pointer" }}
							>
								{collapsed ? "Back" : "Archived · Back to bots"}
							</button>
						)}
						{!showArchived && (
							<Pins
								open={pinsOpen}
								armed={drag?.from === "list"}
								over={drag?.from === "list" && drag.over === "pins"}
								collapsed={collapsed}
							>
								{shownPins.map((item) =>
									collapsed ? (
										<RailItem key={item.id} item={item} from="pins" ctx={ctx} />
									) : (
										<PinTile key={item.id} item={item} ctx={ctx} />
									),
								)}
							</Pins>
						)}
						{sections.map(({ section, items }) =>
							items.length === 0 ? null : (
								<div key={section.id} className="kb-sidebar__rows">
									{collapsed ? (
										<hr className="kb-rail-separator" aria-label={section.name} />
									) : (
										<div className="kb-sidebar__section">{section.name}</div>
									)}
									{items.map(row)}
								</div>
							),
						)}
						{loose.map(row)}
					</div>
				</ScrollList>
			</RailTips>
			<Footer collapsed={collapsed} onShowArchived={() => setShowArchived(true)} />
			<ResizeHandle layout={layout} />
			{ghostLayer}
		</nav>
	);
}

/**
 * Pinned items in the owner's order (any not in it yet last, oldest first), then each section's other items, then the
 * rest newest first.
 */
function arrange(
	bots: readonly Bot[],
	groups: readonly Group[],
	sections: readonly Section[],
	pins: readonly string[],
) {
	const items: Item[] = [...bots, ...groups];
	// Pinned spots keep still as messages arrive; only the owner moves them.
	const rank = new Map(pins.map((id, at) => [id, at]));
	const place = (item: Item) => rank.get(item.id) ?? Number.MAX_SAFE_INTEGER;
	const pinned = items.filter((item) => item.pinned).sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt);
	const byId = new Map(items.filter((item) => !item.pinned).map((item) => [item.id, item]));
	const placed = new Set(sections.flatMap((s) => s.itemIds));
	return {
		pinned,
		sections: sections.map((section) => ({
			section,
			items: section.itemIds.map((id) => byId.get(id)).filter((item) => item !== undefined),
		})),
		loose: [...byId.values()].filter((item) => !placed.has(item.id)).sort((a, b) => recent(b) - recent(a)),
	};
}

const recent = (item: Item) => ("lastActivityAt" in item ? (item.lastActivityAt ?? item.createdAt) : item.createdAt);

/** The bots in the order the sidebar shows them: pinned first, then section by section, then the rest newest first. */
export function sidebarBotOrder(bots: readonly Bot[], sections: readonly Section[], pins: readonly string[]): Bot[] {
	const { pinned, sections: placed, loose } = arrange(bots, [], sections, pins);
	return [...pinned, ...placed.flatMap((s) => s.items), ...loose].filter((item): item is Bot => !isGroup(item));
}

/** The pinned items with the held item moved (or added) to the spot it is over. */
function withPin(pinned: readonly Item[], drag: PinDrag): Item[] {
	const rest = pinned.filter((item) => item.id !== drag.item.id);
	return [...rest.slice(0, drag.index), drag.item, ...rest.slice(drag.index)];
}

/** The pinned area: a grid of tiles (a rail stack when collapsed), or while dragging and empty, the place to drop. */
function Pins({
	open,
	armed,
	over,
	collapsed,
	children,
}: {
	open: boolean;
	/** An item from the list is being dragged: the area shows it takes drops. */
	armed: boolean;
	over: boolean;
	collapsed: boolean;
	children: ReactNode[];
}) {
	const empty = children.length === 0;
	const ref = useRef<HTMLDivElement>(null);
	const last = useRef<{ order: string; collapsed: boolean; at: Map<string, { x: number; y: number }> }>(undefined);
	// When the order changes, each item glides from its old spot to its new one (FLIP) instead of jumping. Resizing the
	// sidebar or folding it moves items too, but without a new order, so they follow at once.
	useLayoutEffect(() => {
		const tiles = [...(ref.current?.querySelectorAll<HTMLElement>(":scope > [data-item-id]") ?? [])];
		const at = new Map(tiles.map((tile) => [tile.dataset.itemId ?? "", { x: tile.offsetLeft, y: tile.offsetTop }]));
		const order = [...at.keys()].join();
		const before = last.current;
		last.current = { order, collapsed, at };
		if (!before || before.order === order || before.collapsed !== collapsed) return;
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		for (const tile of tiles) {
			const from = before.at.get(tile.dataset.itemId ?? "");
			const to = at.get(tile.dataset.itemId ?? "");
			if (!from || !to || (from.x === to.x && from.y === to.y)) continue;
			tile.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: "none" }], {
				duration: 220,
				easing: "cubic-bezier(0.23, 1, 0.32, 1)",
			});
		}
	});
	return (
		<div className="kb-pins-wrap" data-open={open ? "" : undefined}>
			<div className="kb-pins-wrap__inner">
				<div
					ref={ref}
					className={collapsed ? "kb-pins kb-pins--rail" : "kb-pins"}
					data-pin-drop="pins"
					data-empty={empty ? "" : undefined}
					data-armed={armed ? "" : undefined}
					data-over={over ? "" : undefined}
					aria-label="Pinned"
					role="group"
				>
					{empty ? (
						<span className="kb-pins__hint">
							{collapsed ? <Pin size={16} aria-label="Drag here to pin" /> : "Drag here to pin"}
						</span>
					) : (
						children
					)}
				</div>
			</div>
		</div>
	);
}

/** Link behaviour shared by every item: open it in place, unless a modifier asks the browser for a new tab. */
function itemLink(item: Item, active: boolean) {
	return {
		href: isGroup(item) ? `/groups/${encodeURIComponent(item.id)}` : `/bots/${encodeURIComponent(item.id)}`,
		"aria-current": active ? ("page" as const) : undefined,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
			event.preventDefault();
			navigate(isGroup(item) ? { name: "group", groupId: item.id } : { name: "bot", botId: item.id, pane: "closed" });
		},
	};
}

/** Drag state attributes for an item's element. */
function dragAttrs(item: Item, ctx: ItemContext) {
	return {
		"data-item-id": item.id,
		"data-away": ctx.drag?.item.id === item.id ? "" : undefined,
		"data-landing": ctx.landing === item.id ? "" : undefined,
	};
}

/** The open chat shows what its header shows (approval, question, reply, helper, thinking); other items follow the
 * status the server pushes, with work shown as the face at work, the same as the chat's working row. */
function useLiveState(bot: Bot | undefined, active: boolean) {
	const view = useConversation(active && bot ? { botId: bot.id } : undefined);
	const live = (view && threadState(view)) ?? (bot?.status === "working" && !bot.needsYou ? "working" : undefined);
	return live === "thinking" ? "working" : live;
}

function ItemAvatar({
	item,
	bots,
	size,
	state,
}: {
	item: Item;
	bots: ReadonlyMap<string, Bot>;
	size: number;
	state?: ReturnType<typeof useLiveState>;
}) {
	// Archived members drop out of the active list, so a group draws the members it can.
	return isGroup(item) ? (
		<GroupAvatar members={item.memberIds.map((id) => bots.get(id)).filter((b) => b !== undefined)} size={size} />
	) : (
		<BotAvatar bot={item} size={size} state={state} />
	);
}

/** The accent dot on an avatar's corner for an item that needs you or has unread messages; else a bot's star. */
function AvatarMark({ item }: { item: Item }) {
	if (item.needsYou)
		return <span className="kb-avatar-dot" data-testid="needs-you" role="img" aria-label="Needs you" />;
	if (item.unread > 0) return <span className="kb-avatar-dot" role="img" aria-label={`${item.unread} unread`} />;
	return isGroup(item) ? null : <StarBadge of={item} />;
}

/** A pinned item in the expanded sidebar: its avatar over its name. */
function PinTile({ item, ctx }: { item: Item; ctx: ItemContext }) {
	const active = item.id === ctx.activeId;
	const state = useLiveState(isGroup(item) ? undefined : item, active);
	const [menu, setMenu] = useState(false);
	return (
		<div className="kb-pin-tile-wrap" {...dragAttrs(item, ctx)}>
			<a
				className="kb-pin-tile"
				aria-label={item.name}
				{...itemLink(item, active)}
				{...ctx.bind(item, "pins")}
				onContextMenu={isGroup(item) ? undefined : (event) => (event.preventDefault(), setMenu(true))}
			>
				<span className="kb-pin-tile__avatar" data-avatar-box="">
					<ItemAvatar item={item} bots={ctx.bots} size={44} state={state} />
					<AvatarMark item={item} />
				</span>
				<span className="kb-pin-tile__name">{item.name}</span>
			</a>
			{!isGroup(item) && (
				<BotMenu
					bot={item}
					sections={ctx.sections}
					open={menu}
					onOpenChange={setMenu}
					trigger={
						<button type="button" className="kb-pin-tile__more" aria-label={`${item.name} actions`}>
							<MoreHorizontal size={14} />
						</button>
					}
				/>
			)}
		</div>
	);
}

/** An item in the collapsed rail: its avatar alone, with a card naming it on hover. */
function RailItem({ item, from, ctx }: { item: Item; from: DropArea; ctx: ItemContext }) {
	const active = item.id === ctx.activeId;
	const state = useLiveState(isGroup(item) ? undefined : item, active);
	const [menu, setMenu] = useState(false);
	const layer = useLayer();
	const preview = isGroup(item) ? item.preview && previewLine(item.preview) : item.preview || item.purpose;
	return (
		<div className="kb-rail-item-wrap" {...dragAttrs(item, ctx)}>
			<TooltipPrimitive.Root>
				<TooltipPrimitive.Trigger asChild>
					<a
						className="kb-rail-item"
						aria-label={item.name}
						data-ref="sidebar-row"
						{...itemLink(item, active)}
						{...ctx.bind(item, from)}
						onContextMenu={isGroup(item) ? undefined : (event) => (event.preventDefault(), setMenu(true))}
					>
						<span className="kb-rail-item__avatar" data-avatar-box="">
							<ItemAvatar item={item} bots={ctx.bots} size={36} state={state} />
							<AvatarMark item={item} />
						</span>
					</a>
				</TooltipPrimitive.Trigger>
				<TooltipPrimitive.Portal container={layer}>
					<TooltipPrimitive.Content
						className="kb-rail-card"
						side="right"
						align="start"
						sideOffset={10}
						collisionPadding={8}
					>
						<span className="kb-rail-card__title">
							<ItemAvatar item={item} bots={ctx.bots} size={16} />
							<span className="kb-rail-card__name">{item.name}</span>
						</span>
						{preview && <span className="kb-rail-card__preview">{preview}</span>}
					</TooltipPrimitive.Content>
				</TooltipPrimitive.Portal>
			</TooltipPrimitive.Root>
			{/* Right-click opens the bot's menu at its avatar; the rail has no room for a visible button. */}
			{!isGroup(item) && (
				<BotMenu
					bot={item}
					sections={ctx.sections}
					open={menu}
					onOpenChange={setMenu}
					side="right"
					align="start"
					trigger={<span className="kb-rail-item__anchor" aria-hidden />}
				/>
			)}
		</div>
	);
}

/** The rail's hover cards share one provider, so after the first card the next opens at once as the pointer moves. */
function RailTips({ enabled, children }: { enabled: boolean; children: ReactNode }) {
	return enabled ? (
		// Not hoverable: a card is taller than an item, so its grace area would cover the next avatar and keep the first
		// card open while the pointer moves down the rail.
		<TooltipPrimitive.Provider delayDuration={350} skipDelayDuration={400} disableHoverableContent>
			{children}
		</TooltipPrimitive.Provider>
	) : (
		<TooltipPrimitive.Provider delayDuration={1e9} disableHoverableContent>
			{children}
		</TooltipPrimitive.Provider>
	);
}

/**
 * The scrolling list. It fades out at the bottom while more items wait below; collapsed and scrolled down, it also
 * fades at the top and offers a way back up.
 */
function ScrollList({
	listRef,
	collapsed,
	children,
}: {
	listRef: RefObject<HTMLDivElement | null>;
	collapsed: boolean;
	children: ReactNode;
}) {
	const [scrolled, setScrolled] = useState(false);
	const [more, setMore] = useState(false);
	const measure = (list: HTMLElement) => {
		setScrolled(list.scrollTop > SCROLL_TOP_AFTER);
		setMore(list.scrollHeight - list.scrollTop - list.clientHeight > 1);
	};
	// Items arriving, leaving or folding change what lies below without a scroll.
	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const observer = new ResizeObserver(() => measure(list));
		observer.observe(list);
		if (list.firstElementChild) observer.observe(list.firstElementChild);
		return () => observer.disconnect();
	}, [listRef]);
	return (
		<div className="kb-sidebar__list-wrap">
			<div
				ref={listRef}
				className="kb-sidebar__list"
				role="region"
				aria-label="Bot list"
				data-scrolled={collapsed && scrolled ? "" : undefined}
				data-more={more ? "" : undefined}
				onScroll={(event) => measure(event.currentTarget)}
			>
				{children}
			</div>
			{collapsed && scrolled && (
				<button
					type="button"
					className="kb-rail-top"
					aria-label="Scroll to top"
					onClick={() => listRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
				>
					<ArrowUp size={16} strokeWidth={2} />
				</button>
			)}
		</div>
	);
}

/** Scrolled past about two rail items, the way back up shows. */
const SCROLL_TOP_AFTER = 120;

/** Every action on a bot. Opened from a row's or tile's button, or by right-clicking the bot anywhere. */
function BotMenu({
	bot,
	sections,
	trigger,
	open,
	onOpenChange,
	side,
	align = "end",
}: {
	bot: Bot;
	sections: Section[];
	trigger: ReactElement;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	side?: "right";
	align?: "start" | "end";
}) {
	const store = useStore();
	const toast = useToast();
	/** Applies a change to the bot; if it fails, says so with the bot's sad face and gives back nothing. */
	const patch = async (update: Promise<Bot>, failed: string): Promise<Bot | undefined> => {
		let next: Bot;
		try {
			next = await update;
		} catch {
			toast({ text: failed, detail: "Try again.", tone: "error", bot });
			return undefined;
		}
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
		// Archiving and restoring move a bot between the two lists.
		store.reload(BOTS);
		store.reload(ARCHIVED_BOTS);
		return next;
	};
	const moveTo = async (sectionId: string | undefined) => {
		const next = sections.map((s) => ({
			...s,
			itemIds: s.itemIds.filter((id) => id !== bot.id).concat(s.id === sectionId ? [bot.id] : []),
		}));
		const { sections: saved } = await store.api.setSections({ sections: next });
		store.set<BotList>(BOTS, (list) => list && { ...list, sections: saved });
	};
	return (
		<Menu
			label={`${bot.name} actions`}
			align={align}
			side={side}
			open={open}
			onOpenChange={onOpenChange}
			trigger={trigger}
		>
			<MenuItem
				icon={bot.pinned ? <PinOff size={14} /> : <Pin size={14} />}
				onSelect={() =>
					void patch(
						store.api.updateBot({ botId: bot.id, pinned: !bot.pinned }),
						`Couldn't ${bot.pinned ? "unpin" : "pin"} ${bot.name}`,
					)
				}
			>
				{bot.pinned ? "Unpin" : "Pin"}
			</MenuItem>
			<MenuItem
				icon={<Inbox size={14} />}
				onSelect={() =>
					void patch(
						store.api.markUnread({ botId: bot.id, unread: bot.unread === 0 }),
						`Couldn't mark ${bot.name} ${bot.unread === 0 ? "unread" : "read"}`,
					)
				}
			>
				{bot.unread === 0 ? "Mark unread" : "Mark read"}
			</MenuItem>
			{sections.map((section) => (
				<MenuItem key={section.id} icon={<FileText size={14} />} onSelect={() => void moveTo(section.id)}>
					Move to {section.name}
				</MenuItem>
			))}
			{sections.some((s) => s.itemIds.includes(bot.id)) && (
				<MenuItem icon={<Undo2 size={14} />} onSelect={() => void moveTo(undefined)}>
					Remove from section
				</MenuItem>
			)}
			<MenuItem
				icon={<Settings2 size={14} />}
				onSelect={() => navigate(`/bots/${encodeURIComponent(bot.id)}/settings?edit=1`)}
			>
				Settings
			</MenuItem>
			<MenuItem icon={<Users size={14} />} onSelect={() => navigate(`/groups/new?with=${encodeURIComponent(bot.id)}`)}>
				New group with {bot.name}
			</MenuItem>
			<MenuItem
				icon={<Copy size={14} />}
				onSelect={async () => {
					const copy = await store.api.duplicateBot({ botId: bot.id });
					store.reload(BOTS);
					navigate({ name: "bot", botId: copy.id, pane: "closed" });
				}}
			>
				Duplicate
			</MenuItem>
			<MenuSeparator />
			{!bot.archived &&
				(bot.paused ? (
					<MenuItem
						icon={<Play size={14} />}
						onSelect={() => void patch(store.api.resumeBot({ botId: bot.id }), `${bot.name} did not resume`)}
					>
						Resume
					</MenuItem>
				) : (
					<MenuItem
						icon={<Pause size={14} />}
						onSelect={async () => {
							if (!(await patch(store.api.pauseBot({ botId: bot.id }), `${bot.name} did not pause`))) return;
							toast({
								text: `${bot.name} paused`,
								detail: "Nothing new starts until you resume it.",
								bot,
								mood: "sleeping",
								action: {
									label: "Resume",
									onAction: () => void patch(store.api.resumeBot({ botId: bot.id }), `${bot.name} did not resume`),
								},
							});
						}}
					>
						Pause
					</MenuItem>
				))}
			{!bot.archived && (
				<MenuItem icon={<Eraser size={14} />} onSelect={() => navigate(`/bots/${encodeURIComponent(bot.id)}?clear=1`)}>
					Clear chat…
				</MenuItem>
			)}
			{bot.archived ? (
				<MenuItem
					icon={<Undo2 size={14} />}
					onSelect={() => void patch(store.api.restoreBot({ botId: bot.id }), `${bot.name} was not restored`)}
				>
					Restore
				</MenuItem>
			) : (
				<MenuItem
					icon={<Archive size={14} />}
					onSelect={async () => {
						if (!(await patch(store.api.archiveBot({ botId: bot.id }), `${bot.name} was not archived`))) return;
						toast({
							text: `${bot.name} archived`,
							bot,
							mood: "drowsy",
							action: {
								label: "Undo",
								onAction: () => void patch(store.api.restoreBot({ botId: bot.id }), `${bot.name} was not restored`),
							},
						});
					}}
				>
					Archive
				</MenuItem>
			)}
		</Menu>
	);
}

function BotRow({ bot, ctx }: { bot: Bot; ctx: ItemContext }) {
	const active = bot.id === ctx.activeId;
	const state = useLiveState(bot, active);
	const [menu, setMenu] = useState(false);
	return (
		<div className="kb-row-wrap" style={{ position: "relative" }} {...dragAttrs(bot, ctx)}>
			<a
				className="kb-row"
				aria-label={bot.main ? `${bot.name}, Main Bot` : bot.manager ? `${bot.name}, Chief of Staff` : bot.name}
				data-ref="sidebar-row"
				{...itemLink(bot, active)}
				{...ctx.bind(bot, "list")}
				onContextMenu={(event) => {
					event.preventDefault();
					setMenu(true);
				}}
			>
				<span className="kb-row__avatar" data-ref="row-avatar" data-avatar-box="">
					{/* Without a live state the avatar shows the bot's own: asleep, waiting on you, or at rest. */}
					<BotAvatar bot={bot} size={36} pointerArea=".kb-row-wrap" state={state} />
					<StarBadge of={bot} data-ref="row-badge" />
				</span>
				<span className="kb-row__body">
					<span className="kb-row__title">
						<span className="kb-row__name" data-ref="row-name">
							{bot.name}
						</span>
						{bot.pinned && <Pin size={12} color="var(--kb-color-text-tertiary)" aria-label="Pinned" />}
						{bot.paused && <Pause size={12} color="var(--kb-color-text-tertiary)" aria-label="Paused" />}
					</span>
					<span className="kb-row__preview-row">
						<span className="kb-row__preview" data-ref="row-preview">
							{/* A new bot keeps the row's two-line rhythm instead of a name centred alone. */}
							{bot.preview || bot.purpose || "No messages yet"}
						</span>
						{bot.needsYou ? (
							<span className="kb-row__needs-you" data-testid="needs-you" role="img" aria-label="Needs you" />
						) : bot.unread > 0 ? (
							<span className="kb-row__unread" aria-label={`${bot.unread} unread`}>
								{bot.unread}
							</span>
						) : null}
					</span>
				</span>
			</a>
			<BotMenu
				bot={bot}
				sections={ctx.sections}
				open={menu}
				onOpenChange={setMenu}
				trigger={
					<button
						type="button"
						className="kb-row__more kb-icon-button kb-icon-button--ghost"
						aria-label={`${bot.name} actions`}
						style={{ width: 28, height: 28 }}
					>
						<MoreHorizontal size={16} />
					</button>
				}
			/>
		</div>
	);
}

function GroupRow({ group, ctx }: { group: Group; ctx: ItemContext }) {
	return (
		<a
			className="kb-row"
			aria-label={`${group.name}, group of ${group.memberIds.length} bots`}
			{...itemLink(group, group.id === ctx.activeId)}
			{...ctx.bind(group, "list")}
			{...dragAttrs(group, ctx)}
		>
			<span className="kb-row__avatar" data-avatar-box="">
				<ItemAvatar item={group} bots={ctx.bots} size={36} />
			</span>
			<span className="kb-row__body">
				<span className="kb-row__title">
					<span className="kb-row__name">{group.name}</span>
					{group.pinned && <Pin size={12} color="var(--kb-color-text-tertiary)" aria-label="Pinned" />}
				</span>
				<span className="kb-row__preview-row">
					{/* The latest message; a new group has none (measured: one line). */}
					{group.preview && <span className="kb-row__preview">{previewLine(group.preview)}</span>}
					{group.needsYou ? (
						<span className="kb-row__needs-you" data-testid="needs-you" role="img" aria-label="Needs you" />
					) : group.unread > 0 ? (
						<span className="kb-row__unread" aria-label={`${group.unread} unread`}>
							{group.unread}
						</span>
					) : null}
				</span>
			</span>
		</a>
	);
}

/** The account footer. Collapsed, it stacks new bot, connect apps and the account in the rail. */
function Footer({ collapsed, onShowArchived }: { collapsed: boolean; onShowArchived: () => void }) {
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	// Always three logos, as measured: the connected apps first, then the catalog's first ones.
	const entries = catalog?.entries ?? [];
	const isConnected = (entry: (typeof entries)[number]) => entry.connection?.status === "connected";
	const shown = [...entries.filter(isConnected), ...entries.filter((entry) => !isConnected(entry))].slice(0, 3);
	const initial = account ? (account.name || account.email || "?").slice(0, 1).toUpperCase() : "";
	const { data: billing } = useResource("billing", (api) => api.getBilling({}));
	const used = billing?.computerHours.used ?? 0;
	const included = billing?.computerHours.included ?? 0;
	const percent = included ? Math.min(100, Math.round((used / included) * 100)) : 0;
	const planLabel = billing?.plan === "trial" ? "Trial" : billing?.plan === "active" ? "Bots plan" : "No plan";
	const [mobile, setMobile] = useState(false);
	// The desktop app owns its session; signing out happens there.
	const web = usePlatform() === "web";
	return (
		<div className="kb-sidebar__footer" data-ref="sidebar-footer">
			{/* Only a prompt to give the account its name, which is entered once; a named account shows nothing here. Nothing
			    until the account loads, so a named account never flashes it. */}
			{account && !account.name && (
				<div hidden={collapsed}>
					<button
						type="button"
						className="kb-account-name"
						data-ref="account-name"
						onClick={() => navigate({ name: "settings", section: "account" })}
					>
						<span className="kb-account-name__text--empty">Enter your name</span>
						<span className="kb-account-name__icon" aria-hidden>
							<SquarePen size={14} strokeWidth={1.75} />
						</span>
					</button>
				</div>
			)}
			<div className="kb-sidebar__account-row">
				{collapsed && (
					<>
						<IconButton
							label="New bot"
							variant="ghost"
							icon={<Plus size={18} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "new", tab: "create" })}
						/>
						<IconButton
							label="Connect apps"
							variant="ghost"
							icon={<LayoutGridPlus size={18} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "connectors" })}
						/>
					</>
				)}
				<Menu
					label="Account"
					side="top"
					className="kb-account-menu"
					trigger={
						<button
							type="button"
							className="kb-account-avatar"
							aria-label="Open account menu"
							data-ref="account-avatar"
						>
							<span className="kb-account-avatar__disc">{initial}</span>
						</button>
					}
				>
					<MenuItem
						icon={<Gauge size={14} />}
						hint={
							<>
								{/* No hours included (no plan): the hours, as "0% used" would read as none used. Nothing until billing loads. */}
								{!billing ? null : included > 0 ? `${percent}% used` : `${Math.round(used * 10) / 10} h used`}{" "}
								<ChevronRight size={14} />
							</>
						}
						onSelect={() => navigate({ name: "settings", section: "usage" })}
					>
						{billing ? planLabel : "Plan and usage"}
					</MenuItem>
					<MenuItem icon={<Smartphone size={14} />} onSelect={() => setMobile(true)}>
						Get Bots for mobile
					</MenuItem>
					<MenuSub icon={<BookOpen size={14} />} label="Support">
						<MenuItem onSelect={() => window.open("https://knightcode.dev/docs", "_blank", "noopener")}>
							Help center
						</MenuItem>
						<MenuItem onSelect={() => window.open("https://knightcode.dev/changelog", "_blank", "noopener")}>
							What's new
						</MenuItem>
					</MenuSub>
					<MenuItem icon={<Settings size={14} />} onSelect={() => navigate({ name: "settings", section: "account" })}>
						Settings
					</MenuItem>
					<MenuSeparator />
					{/* Otherwise these screens open only from the Ctrl+K palette. */}
					<MenuItem icon={<Inbox size={14} />} onSelect={() => navigate({ name: "inbox" })}>
						Inbox
					</MenuItem>
					<MenuItem icon={<FileText size={14} />} onSelect={() => navigate({ name: "pages" })}>
						Pages
					</MenuItem>
					<MenuItem icon={<Sparkles size={14} />} onSelect={() => navigate({ name: "skills" })}>
						Skills
					</MenuItem>
					<MenuItem icon={<ListTodo size={14} />} onSelect={() => navigate({ name: "board" })}>
						Board
					</MenuItem>
					<MenuItem icon={<Archive size={14} />} onSelect={onShowArchived}>
						Archived bots
					</MenuItem>
					{web && (
						<MenuItem icon={<LogOut size={14} />} onSelect={() => void signOut()}>
							Log out
						</MenuItem>
					)}
				</Menu>
				{!collapsed && (
					<button
						type="button"
						className="kb-connect-apps"
						aria-label="Connect apps"
						data-ref="connect-apps"
						onClick={() => navigate({ name: "connectors" })}
					>
						<span className="kb-connect-apps__label">Connect apps</span>
						<span className="kb-app-logos" aria-hidden>
							{shown.map((entry) => (
								<span key={entry.id} className="kb-app-logo">
									<AppTile entry={entry} size={16} />
								</span>
							))}
						</span>
					</button>
				)}
				{mobile && <MobileApp onClose={() => setMobile(false)} />}
			</div>
		</div>
	);
}

const WIDTH_KEY = "kb.sidebarWidth";
const COLLAPSED_KEY = "kb.sidebarCollapsed";
const DEFAULT_WIDTH = 280;
const MIN_WIDTH = 220;
const MAX_WIDTH = 420;
/** The collapsed rail's width. */
const RAIL_WIDTH = 80;
/** Dragging the edge narrower than this folds the sidebar into the rail; dragging it back out unfolds it. */
const COLLAPSE_BELOW = 160;

/** The fold's length and curve; shell.css transitions the column with the same (`.kb-sidebar[data-folding]`). */
const FOLD_MS = 280;
const FOLD_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

interface SidebarLayout {
	width: number;
	collapsed: boolean;
	/** Between rail and full width: the column is animating. */
	folding: boolean;
	setWidth: (width: number) => void;
	/** Callers pass a change; the fold animates from what is on screen now. */
	setCollapsed: (collapsed: boolean) => void;
}

/** The sidebar's width and whether it is folded into the rail, remembered on this device. */
function useSidebarLayout(): SidebarLayout {
	const [width, setWidth] = useState(() => clampWidth(Number(readSetting(WIDTH_KEY)) || DEFAULT_WIDTH));
	const [collapsed, setCollapsed] = useState(() => readSetting(COLLAPSED_KEY) === "1");
	const [folding, setFolding] = useState(false);
	// Where each avatar sat just before a fold, so it can glide to its new place.
	const before = useRef<Map<string, DOMRect>>(undefined);
	useLayoutEffect(() => {
		document.documentElement.style.setProperty("--kb-layout-sidebar", `${collapsed ? RAIL_WIDTH : width}px`);
	}, [width, collapsed]);
	useLayoutEffect(() => {
		const from = before.current;
		before.current = undefined;
		if (!from) return;
		glideAvatars(from);
		// The fold ends when the column's transition does; with none (reduced motion, a phone's drawer), at once. Reading
		// the style starts the transition now, so it can be found and awaited.
		const shell = document.querySelector(".kb-shell");
		if (shell) void getComputedStyle(shell).gridTemplateColumns;
		const column = shell
			?.getAnimations()
			.find((a) => a instanceof CSSTransition && a.transitionProperty === "grid-template-columns");
		let live = true;
		const end = () => live && setFolding(false);
		void (column?.finished ?? Promise.resolve()).then(end, end);
		return () => {
			live = false;
		};
	}, [collapsed]);
	return useMemo(
		() => ({
			width,
			collapsed,
			folding,
			setWidth: (next) => {
				const clamped = clampWidth(next);
				setWidth(clamped);
				writeSetting(WIDTH_KEY, String(clamped));
			},
			setCollapsed: (next) => {
				before.current = avatarRects();
				setFolding(true);
				setCollapsed(next);
				writeSetting(COLLAPSED_KEY, next ? "1" : "0");
			},
		}),
		[width, collapsed, folding],
	);
}

/** Each sidebar item's avatar box on screen, by item. */
function avatarRects(): Map<string, DOMRect> {
	const rects = new Map<string, DOMRect>();
	for (const item of document.querySelectorAll<HTMLElement>(".kb-sidebar [data-item-id]")) {
		const avatar = item.querySelector("[data-avatar-box]");
		if (avatar) rects.set(item.dataset.itemId ?? "", avatar.getBoundingClientRect());
	}
	return rects;
}

/**
 * After a fold: every avatar starts where it was (and at its old size) and glides to its new place, so the bots stay
 * put in the eye while the rows around them change. Content is laid out at its final width at once (see shell.css),
 * so the new places are final.
 */
function glideAvatars(from: Map<string, DOMRect>): void {
	if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	for (const item of document.querySelectorAll<HTMLElement>(".kb-sidebar [data-item-id]")) {
		const avatar = item.querySelector<HTMLElement>("[data-avatar-box]");
		const was = from.get(item.dataset.itemId ?? "");
		if (!avatar || !was) continue;
		const now = avatar.getBoundingClientRect();
		const dx = was.left - now.left;
		const dy = was.top - now.top;
		// Far off (scrolled out of view before or after): just be there.
		if (Math.abs(dy) > 480) continue;
		avatar.animate(
			[
				{ transformOrigin: "0 0", transform: `translate(${dx}px, ${dy}px) scale(${was.width / now.width})` },
				{ transformOrigin: "0 0", transform: "none" },
			],
			{ duration: FOLD_MS, easing: FOLD_EASE },
		);
	}
}

const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

function readSetting(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		// No storage: the defaults.
		return null;
	}
}

function writeSetting(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Storage can be unavailable (private windows); the layout then lasts only this visit.
	}
}

/**
 * Drag the sidebar's edge to resize it, past its narrowest to fold it into the rail and back out to unfold it. Arrow
 * keys do the same; double-click resets it.
 */
function ResizeHandle({ layout }: { layout: SidebarLayout }) {
	const { width, collapsed, setWidth, setCollapsed } = layout;
	const start = (event: PointerEvent<HTMLDivElement>) => {
		const startX = event.clientX;
		const startWidth = collapsed ? RAIL_WIDTH : width;
		let folded = collapsed;
		event.currentTarget.setPointerCapture(event.pointerId);
		const move = (e: globalThis.PointerEvent) => {
			const next = startWidth + e.clientX - startX;
			// The edge follows the pointer; crossing the threshold folds or unfolds once, animated.
			if (next < COLLAPSE_BELOW !== folded) {
				folded = next < COLLAPSE_BELOW;
				setCollapsed(folded);
			}
			if (!folded) setWidth(next);
		};
		const up = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	};
	const nudge = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
		if (!step) return;
		event.preventDefault();
		if (collapsed) {
			if (step > 0) setCollapsed(false);
		} else if (width + step < MIN_WIDTH) setCollapsed(true);
		else setWidth(width + step);
	};
	return (
		<div
			className="kb-sidebar__resize"
			role="separator"
			aria-orientation="vertical"
			aria-label="Resize sidebar"
			aria-valuenow={collapsed ? RAIL_WIDTH : width}
			aria-valuemin={RAIL_WIDTH}
			aria-valuemax={MAX_WIDTH}
			tabIndex={0}
			data-ref="resize-handle"
			onPointerDown={start}
			onKeyDown={nudge}
			onDoubleClick={() => {
				if (collapsed) setCollapsed(false);
				setWidth(DEFAULT_WIDTH);
			}}
		/>
	);
}
