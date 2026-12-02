// Every bot's routines on one month: a grid of day cells (Monday first) under the weekday pills, each day showing the
// bots that run then and a dot for how its runs stand (teal to come, green ran, red failed). Choosing a day grows its
// cell into a card in the middle of the calendar listing that day's runs, at the times the scheduler fires them; a run
// opens its routine. Below, the routines that start on an event instead of a time.
// The look and the cell-to-card expansion are adapted from the MIT-licensed "Cell-to-Card Calendar Expansion"
// component (Cue Foundations), rewritten for this app's tokens, data and keyboard use.
import type { Bot, Routine, Run, Trigger } from "@knightcode/bots-protocol";
import { type CSSProperties, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Copy, Link, X } from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input } from "../primitives/Input.tsx";
import { Popover } from "../primitives/Popover.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { navigate } from "../shell/routes.ts";
import { useBots, useResource, useStore } from "../state/store.ts";

/** Midnight on the Monday of the week `time` falls in, in this device's time zone. */
export function weekStart(time: number): number {
	const day = new Date(time);
	day.setHours(0, 0, 0, 0);
	day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
	return day.getTime();
}

/** Midnight on the first of the month `time` falls in, in this device's time zone. */
export function monthStart(time: number): number {
	const day = new Date(time);
	day.setHours(0, 0, 0, 0);
	day.setDate(1);
	return day.getTime();
}

/** The month `months` after the one starting at `start`. */
function addMonths(start: number, months: number): number {
	const day = new Date(start);
	day.setMonth(day.getMonth() + months);
	return day.getTime();
}

/**
 * The cells of the month starting at `start`: whole weeks from Monday, each cell its day's midnight, or undefined
 * before the 1st and after the last day.
 */
export function monthCells(start: number): (number | undefined)[] {
	const first = new Date(start);
	const lead = (first.getDay() + 6) % 7;
	const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
	const cells: (number | undefined)[] = Array.from({ length: lead }, () => undefined);
	for (let date = 1; date <= days; date++) cells.push(new Date(first.getFullYear(), first.getMonth(), date).getTime());
	while (cells.length % 7 !== 0) cells.push(undefined);
	return cells;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** One run on the calendar: done (from the run history) or still to come. */
type Slot = { key: string; routineId: string; botId: string; at: number; done?: Run };

/** How a day's runs stand, for its dot: a failure first, then runs to come, then runs that went well. */
export type DayState = "failed" | "next" | "done";
export function dayState(slots: readonly Pick<Slot, "done">[]): DayState | undefined {
	if (slots.length === 0) return undefined;
	if (slots.some((slot) => slot.done?.status === "failed")) return "failed";
	if (slots.some((slot) => !slot.done)) return "next";
	return "done";
}

/** What starts a routine that has no time: its event triggers in a few words. */
function eventWords(triggers: readonly Trigger[]): string {
	const words: Record<string, string> = {
		github: "GitHub events",
		slack: "Slack messages",
		email: "email",
		composio: "app events",
		webhook: "a webhook",
		watch: "a watch",
	};
	return [
		...new Set(
			triggers.flatMap((trigger) => (trigger.kind === "schedule" ? [] : [words[trigger.kind] ?? trigger.kind])),
		),
	].join(", ");
}

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
/** The most bots a cell shows; more read as "+N". */
const CELL_BOTS = 3;

export function RoutineCalendar({ onClose }: { onClose: () => void }) {
	const [start, setStart] = useState(() => monthStart(Date.now()));
	const [now, setNow] = useState(() => Date.now());
	// The line between done and to come moves on while the calendar is open.
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	const end = useMemo(() => addMonths(start, 1), [start]);
	const cells = useMemo(() => monthCells(start), [start]);
	const from = Math.max(start, Math.min(now, end - 1));
	const { data: bots } = useBots();
	const { data: list } = useResource("routines:all", (api) => api.listRoutines({}));
	const { data: upcoming } = useResource(now < end ? `routine-calendar:month:${start}` : null, (api) =>
		api.routineCalendar({ from, to: end }),
	);
	const { data: history } = useResource(start <= now ? `runs:month:${start}` : null, (api) =>
		api.listRuns({ from: start, to: end }),
	);
	const routines = new Map((list?.routines ?? []).map((routine) => [routine.id, routine] as const));
	const botOf = (id: string) => bots?.bots.find((bot) => bot.id === id);
	const slots: Slot[] = [
		...(history?.runs ?? [])
			.filter((run) => run.routineId && routines.has(run.routineId))
			.map((run) => ({
				key: `run:${run.id}`,
				routineId: run.routineId!,
				botId: run.botId,
				at: run.startedAt,
				done: run,
			})),
		...(upcoming?.runs ?? [])
			.filter((run) => run.at >= now)
			.map((run) => ({ key: `next:${run.routineId}:${run.at}`, ...run })),
	].sort((a, b) => a.at - b.at);
	const byDay = new Map<number, Slot[]>();
	for (const slot of slots) {
		const day = new Date(slot.at).setHours(0, 0, 0, 0);
		byDay.set(day, [...(byDay.get(day) ?? []), slot]);
	}
	const onEvents = (list?.routines ?? []).filter(
		(routine) =>
			routine.active && routine.triggers.length > 0 && routine.triggers.every((trigger) => trigger.kind !== "schedule"),
	);
	const today = new Date(now).setHours(0, 0, 0, 0);
	const thisMonth = monthStart(now) === start;
	const todayColumn = thisMonth ? (new Date(now).getDay() + 6) % 7 : undefined;
	const label = new Date(start).toLocaleDateString(undefined, { month: "long", year: "numeric" });
	const open = (routine: Pick<Routine, "id" | "botId">) =>
		navigate(`/bots/${encodeURIComponent(routine.botId)}/routines/${encodeURIComponent(routine.id)}`);
	const loading =
		list === undefined || (now < end && upcoming === undefined) || (start <= now && history === undefined);

	// The day shown as a card, and the cell it grew from (to shrink back into).
	const root = useRef<HTMLDivElement>(null);
	const [card, setCard] = useState<{ day: number; cell: HTMLButtonElement }>();
	useEffect(() => setCard(undefined), [start]);

	return (
		<Dialog
			open
			onOpenChange={(isOpen) => !isOpen && onClose()}
			title="Routines"
			width={760}
			className="kb-calendar-dialog"
			dataRef="routine-calendar"
		>
			<div className="kb-calendar" ref={root}>
				<div className="kb-calendar__bar">
					<div className="kb-calendar__nav">
						<button
							type="button"
							className="kb-calendar__step"
							aria-label="Previous month"
							onClick={() => setStart((current) => addMonths(current, -1))}
						>
							<ChevronLeft size={16} />
						</button>
						<button
							type="button"
							className="kb-calendar__step"
							aria-label="Next month"
							onClick={() => setStart((current) => addMonths(current, 1))}
						>
							<ChevronRight size={16} />
						</button>
						<span className="kb-calendar__label" aria-live="polite">
							{label}
						</span>
					</div>
					<div className="kb-calendar__tools">
						{!thisMonth && (
							<Button size="sm" variant="secondary" onClick={() => setStart(monthStart(Date.now()))}>
								This month
							</Button>
						)}
						<CalendarFeed />
					</div>
				</div>
				<div className="kb-calendar__legend" aria-hidden>
					<span data-state="next">To come</span>
					<span data-state="done">Ran</span>
					<span data-state="failed">Failed</span>
				</div>
				<div className="kb-calendar__month" data-loading={loading || undefined}>
					<div className="kb-calendar__weekdays" aria-hidden>
						{WEEKDAYS.map((name, column) => (
							<span key={name} className="kb-calendar__weekday" data-today={column === todayColumn || undefined}>
								{name}
							</span>
						))}
					</div>
					{/* Keyed by month: a new month's cells come in with the short stagger. */}
					<div key={start} className="kb-calendar__grid">
						{cells.map((day, index) => {
							if (day === undefined)
								return <span key={`blank-${index}`} className="kb-calendar__cell" data-blank="" aria-hidden />;
							const inDay = byDay.get(day) ?? [];
							const state = dayState(inDay);
							const dayBots = [...new Set(inDay.map((slot) => slot.botId))]
								.map(botOf)
								.filter((bot): bot is Bot => bot !== undefined);
							const date = new Date(day);
							const name = date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
							const style = {
								animationDelay: `${index * 12}ms`,
								...(dayBots[0] ? { "--kb-cal-tint": `var(--kb-avatar-${dayBots[0].avatar.color})` } : {}),
							} as CSSProperties;
							const common = {
								className: "kb-calendar__cell",
								"data-today": day === today || undefined,
								"data-past": day < today || undefined,
								"data-state": state,
								style,
							};
							const face = (
								<>
									{dayBots.length > 0 && (
										<span className="kb-calendar__faces">
											{dayBots.slice(0, CELL_BOTS).map((bot) => (
												<BotAvatar
													key={bot.id}
													bot={bot}
													size={18}
													isPlaying={false}
													isFollowingPointer={false}
													isInteractive={false}
												/>
											))}
											{dayBots.length > CELL_BOTS && (
												<span className="kb-calendar__more">+{dayBots.length - CELL_BOTS}</span>
											)}
										</span>
									)}
									<span className="kb-calendar__num">{date.getDate()}</span>
									{state && <span className="kb-calendar__dot" />}
								</>
							);
							return inDay.length === 0 ? (
								<span key={day} {...common} aria-label={`${name}: nothing`}>
									{face}
								</span>
							) : (
								<button
									key={day}
									type="button"
									{...common}
									data-day={day}
									aria-label={`${name}: ${inDay.length} ${inDay.length === 1 ? "run" : "runs"}${state === "failed" ? ", one failed" : ""}`}
									aria-haspopup="dialog"
									onClick={(event) => setCard({ day, cell: event.currentTarget })}
								>
									{face}
								</button>
							);
						})}
					</div>
				</div>
				{onEvents.length > 0 && (
					<section className="kb-calendar__events">
						<h3 className="kb-calendar__events-title">Starts on an event</h3>
						<ul className="kb-calendar__event-list">
							{onEvents.map((routine) => (
								<li key={routine.id}>
									<button type="button" className="kb-calendar__event" onClick={() => open(routine)}>
										<span className="kb-calendar__name">{routine.name}</span>
										<span className="kb-calendar__bot">
											{botOf(routine.botId)?.name ?? "A bot"} · {eventWords(routine.triggers)}
										</span>
									</button>
								</li>
							))}
						</ul>
					</section>
				)}
				{!loading && slots.length === 0 && onEvents.length === 0 && (
					<p className="kb-calendar__empty">
						No routines run this month. Ask a bot to do something on a schedule, or add one from its details.
					</p>
				)}
				{card && (
					<DayCard
						root={root}
						cell={card.cell}
						day={card.day}
						slots={byDay.get(card.day) ?? []}
						routines={routines}
						botOf={botOf}
						onOpen={open}
						onClosed={() => setCard(undefined)}
					/>
				)}
			</div>
		</Dialog>
	);
}

/** Where `cell` sits inside `root`, in `root`'s own coordinates. */
function placeOf(root: HTMLElement, cell: HTMLElement) {
	const outer = root.getBoundingClientRect();
	const inner = cell.getBoundingClientRect();
	return { top: inner.top - outer.top, left: inner.left - outer.left, width: inner.width, height: inner.height };
}

const CARD_WIDTH = 360;
const CARD_MAX_HEIGHT = 420;
const OPEN_MS = 560;
const CLOSE_MS = 440;

/**
 * A day's runs as a card that grows out of its cell (FLIP: placed on the cell, then moved to the middle of the visible
 * calendar) over a blurred calendar, and shrinks back into it on close: the close button, Escape or a click outside.
 */
function DayCard({
	root,
	cell,
	day,
	slots,
	routines,
	botOf,
	onOpen,
	onClosed,
}: {
	root: RefObject<HTMLDivElement | null>;
	cell: HTMLButtonElement;
	day: number;
	slots: readonly Slot[];
	routines: ReadonlyMap<string, Routine>;
	botOf: (id: string) => Bot | undefined;
	onOpen: (routine: Pick<Routine, "id" | "botId">) => void;
	onClosed: () => void;
}) {
	const card = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const close = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const closing = useRef(false);
	const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

	useLayoutEffect(() => {
		const outer = root.current;
		const box = card.current;
		const content = body.current;
		if (!outer || !box || !content) return;
		const from = placeOf(outer, cell);
		Object.assign(box.style, {
			transition: "none",
			top: `${from.top}px`,
			left: `${from.left}px`,
			width: `${from.width}px`,
			height: `${from.height}px`,
		});
		// The middle of the part of the calendar on screen, so a scrolled dialog still shows the whole card.
		const bounds = outer.getBoundingClientRect();
		const visibleTop = Math.max(bounds.top, 0);
		const visibleBottom = Math.min(bounds.bottom, window.innerHeight);
		const width = Math.min(CARD_WIDTH, bounds.width - 32);
		// The content's own height, and the card's border.
		const height = Math.min(CARD_MAX_HEIGHT, content.scrollHeight) + 2;
		const top = Math.max(8, (visibleTop + visibleBottom) / 2 - bounds.top - height / 2);
		const left = (bounds.width - width) / 2;
		const frame = requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				box.style.transition = still ? "none" : "";
				Object.assign(box.style, { top: `${top}px`, left: `${left}px`, width: `${width}px`, height: `${height}px` });
				setOpen(true);
				close.current?.focus({ preventScroll: true });
			}),
		);
		return () => cancelAnimationFrame(frame);
	}, [root, cell, still]);

	// Escape closes the card, not the whole calendar: the dialog listens on the document, so the window hears it first.
	const shutRef = useRef<() => void>(() => undefined);
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopImmediatePropagation();
			event.preventDefault();
			shutRef.current();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, []);

	const shut = () => {
		const outer = root.current;
		const box = card.current;
		if (closing.current || !outer || !box) return;
		closing.current = true;
		setOpen(false);
		const back = placeOf(outer, cell);
		box.style.transition = still ? "none" : "";
		box.dataset.closing = "";
		Object.assign(box.style, {
			top: `${back.top}px`,
			left: `${back.left}px`,
			width: `${back.width}px`,
			height: `${back.height}px`,
		});
		cell.focus({ preventScroll: true });
		window.setTimeout(onClosed, still ? 0 : CLOSE_MS);
	};

	shutRef.current = shut;

	const date = new Date(day);
	const failed = slots.filter((slot) => slot.done?.status === "failed").length;
	return (
		<>
			<div className="kb-calendar__scrim" data-open={open || undefined} onClick={shut} aria-hidden />
			<div
				ref={card}
				className="kb-calendar__card"
				data-open={open || undefined}
				role="dialog"
				aria-modal="false"
				aria-label={date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
				style={{ "--kb-cal-open-ms": `${OPEN_MS}ms`, "--kb-cal-close-ms": `${CLOSE_MS}ms` } as CSSProperties}
			>
				<div className="kb-calendar__card-body" ref={body}>
					<header className="kb-calendar__card-head">
						<span className="kb-calendar__card-date">
							<span className="kb-calendar__card-day">{date.getDate()}</span>
							<span className="kb-calendar__card-title">
								<span>{date.toLocaleDateString(undefined, { weekday: "long" })}</span>
								<span className="kb-calendar__card-sub">
									{slots.length} {slots.length === 1 ? "run" : "runs"}
									{failed > 0 ? ` · ${failed} failed` : ""}
								</span>
							</span>
						</span>
						<button ref={close} type="button" className="kb-calendar__close" aria-label="Close" onClick={shut}>
							<X size={14} />
						</button>
					</header>
					<ul className="kb-calendar__runs">
						{slots.map((slot) => {
							const routine = routines.get(slot.routineId);
							const bot = botOf(slot.botId);
							const state = slot.done ? (slot.done.status === "failed" ? "failed" : "done") : "next";
							return (
								<li key={slot.key}>
									<button
										type="button"
										className="kb-calendar__run"
										data-state={state}
										style={
											bot ? ({ "--kb-cal-tint": `var(--kb-avatar-${bot.avatar.color})` } as CSSProperties) : undefined
										}
										onClick={() => onOpen({ id: slot.routineId, botId: slot.botId })}
									>
										<span className="kb-calendar__time">
											{state === "failed" ? (
												<CircleAlert size={12} aria-label="Failed" />
											) : state === "done" ? (
												<CircleCheck size={12} aria-label="Ran" />
											) : (
												<span className="kb-calendar__pending" aria-label="To come" />
											)}
											{time(slot.at)}
										</span>
										<span className="kb-calendar__what">
											<span className="kb-calendar__name">{routine?.name ?? slot.done?.title ?? "Routine"}</span>
											<span className="kb-calendar__bot">
												{bot && (
													<BotAvatar
														bot={bot}
														size={14}
														isPlaying={false}
														isFollowingPointer={false}
														isInteractive={false}
													/>
												)}
												{bot?.name ?? "A bot"}
											</span>
										</span>
									</button>
								</li>
							);
						})}
					</ul>
				</div>
			</div>
		</>
	);
}

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/**
 * Subscribe: the routines as a calendar feed another calendar app reads. The link is shown once, when made, as a
 * webhook URL is; it works like a password, so a new link replaces it and Turn off deletes it.
 */
function CalendarFeed() {
	const store = useStore();
	const toast = useToast();
	const { data: state, reload } = useResource("routine-feed", (api) => api.routineFeed({}));
	const [url, setUrl] = useState<string>();
	const [busy, setBusy] = useState(false);
	const make = async () => {
		setBusy(true);
		try {
			setUrl((await store.api.mintRoutineFeed({})).url);
			reload();
		} finally {
			setBusy(false);
		}
	};
	const stop = async () => {
		setBusy(true);
		try {
			await store.api.stopRoutineFeed({});
			setUrl(undefined);
			reload();
			toast({ text: "The calendar link no longer works." });
		} finally {
			setBusy(false);
		}
	};
	const copy = async () => {
		if (!url) return;
		await navigator.clipboard?.writeText(url).catch(() => undefined);
		toast({ text: "Copied the calendar link" });
	};
	return (
		<Popover
			label="Subscribe in a calendar app"
			align="end"
			className="kb-feed"
			// Opened: whether a calendar has read the link since. Closed: the link is not shown again.
			onOpenChange={(open) => (open ? reload() : setUrl(undefined))}
			trigger={
				<Button size="sm" variant="secondary">
					<Link size={14} /> Subscribe
				</Button>
			}
		>
			<div className="kb-feed__body">
				<p className="kb-feed__title">See routines in your calendar</p>
				<p className="kb-settings__hint">
					Google Calendar, Apple Calendar and Outlook can subscribe to a private link that lists every scheduled run of
					the next 30 days. It names each routine and its bot, not what it does.
				</p>
				{url ? (
					<>
						<div className="kb-feed__link">
							<Input aria-label="Calendar link" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
							<Button size="sm" variant="secondary" aria-label="Copy calendar link" onClick={() => void copy()}>
								<Copy size={14} />
							</Button>
						</div>
						<p className="kb-settings__hint">
							Copy it now: it is shown only once, and it works like a password. In Google Calendar: Other calendars,
							then From URL.
						</p>
					</>
				) : state?.on ? (
					<p className="kb-settings__hint">
						A link is on since {day(state.createdAt ?? Date.now())}
						{state.lastReadAt
							? `; a calendar last read it ${day(state.lastReadAt)}`
							: ", and no calendar has read it yet"}
						.
					</p>
				) : null}
				<div className="kb-feed__actions">
					{state?.on && (
						<Button size="sm" variant="subtle" disabled={busy} onClick={() => void stop()}>
							Turn off
						</Button>
					)}
					<Button size="sm" variant="primary" disabled={busy} onClick={() => void make()}>
						{state?.on ? "Make a new link" : "Make a calendar link"}
					</Button>
				</div>
			</div>
		</Popover>
	);
}
