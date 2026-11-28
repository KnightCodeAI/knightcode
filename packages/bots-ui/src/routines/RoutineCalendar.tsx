// Every bot's routines on one week: the runs already done (with how they went) and the runs still to come, at the times
// the scheduler fires them, day by day from Monday; below, the routines that start on an event instead of a time. A run
// opens its routine. Moving between weeks swaps the week at once, as a control used again and again should.
import type { Routine, Run, Trigger } from "@knightcode/bots-protocol";
import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck } from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { navigate } from "../shell/routes.ts";
import { useBots, useResource } from "../state/store.ts";

const DAY = 24 * 60 * 60 * 1000;

/** Midnight on the Monday of the week `time` falls in, in this device's time zone. */
export function weekStart(time: number): number {
	const day = new Date(time);
	day.setHours(0, 0, 0, 0);
	day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
	return day.getTime();
}

/** The seven midnights of the week starting at `start` (a day may be 23 or 25 hours long). */
function daysOf(start: number): number[] {
	return Array.from({ length: 7 }, (_, index) => {
		const day = new Date(start);
		day.setDate(day.getDate() + index);
		return day.getTime();
	});
}

/** One run on the calendar: done (from the run history) or still to come. */
type Slot = { key: string; routineId: string; botId: string; at: number; done?: Run };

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

export function RoutineCalendar({ onClose }: { onClose: () => void }) {
	const [start, setStart] = useState(() => weekStart(Date.now()));
	const [now, setNow] = useState(() => Date.now());
	// The line between done and to come moves on while the calendar is open.
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	const days = useMemo(() => daysOf(start), [start]);
	const end = useMemo(() => {
		const next = new Date(start);
		next.setDate(next.getDate() + 7);
		return next.getTime();
	}, [start]);
	const from = Math.max(start, Math.min(now, end - 1));
	const { data: bots } = useBots();
	const { data: list } = useResource("routines:all", (api) => api.listRoutines({}));
	const { data: upcoming } = useResource(now < end ? `routine-calendar:${start}` : null, (api) =>
		api.routineCalendar({ from, to: end }),
	);
	const { data: history } = useResource(start <= now ? `runs:week:${start}` : null, (api) =>
		api.listRuns({ from: start, to: end }),
	);
	const routines = new Map((list?.routines ?? []).map((routine) => [routine.id, routine] as const));
	const botName = (id: string) => bots?.bots.find((bot) => bot.id === id)?.name ?? "A bot";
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
	const onEvents = (list?.routines ?? []).filter(
		(routine) =>
			routine.active && routine.triggers.length > 0 && routine.triggers.every((trigger) => trigger.kind !== "schedule"),
	);
	const today = weekStart(now) === start ? new Date(now).setHours(0, 0, 0, 0) : undefined;
	const label = `${new Date(start).toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${new Date(end - 1).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;
	const open = (routine: Pick<Routine, "id" | "botId">) =>
		navigate(`/bots/${encodeURIComponent(routine.botId)}/routines/${encodeURIComponent(routine.id)}`);
	const shift = (weeks: number) =>
		setStart((current) => {
			const next = new Date(current);
			next.setDate(next.getDate() + 7 * weeks);
			return next.getTime();
		});
	const loading =
		list === undefined || (now < end && upcoming === undefined) || (start <= now && history === undefined);
	return (
		<Dialog
			open
			onOpenChange={(isOpen) => !isOpen && onClose()}
			title="Routines"
			width={1040}
			className="kb-calendar-dialog"
			dataRef="routine-calendar"
		>
			<div className="kb-calendar">
				<div className="kb-calendar__bar">
					<div className="kb-calendar__nav">
						<button type="button" className="kb-calendar__step" aria-label="Previous week" onClick={() => shift(-1)}>
							<ChevronLeft size={16} />
						</button>
						<button type="button" className="kb-calendar__step" aria-label="Next week" onClick={() => shift(1)}>
							<ChevronRight size={16} />
						</button>
						<span className="kb-calendar__label" aria-live="polite">
							{label}
						</span>
					</div>
					{today === undefined && (
						<Button size="sm" variant="secondary" onClick={() => setStart(weekStart(Date.now()))}>
							This week
						</Button>
					)}
				</div>
				<div className="kb-calendar__week" data-loading={loading || undefined}>
					{days.map((day, index) => {
						const next = days[index + 1] ?? end;
						const inDay = slots.filter((slot) => slot.at >= day && slot.at < next);
						return (
							<section key={day} className="kb-calendar__day" data-today={day === today || undefined}>
								<h3 className="kb-calendar__date">
									<span>{new Date(day).toLocaleDateString(undefined, { weekday: "short" })}</span>
									<span className="kb-calendar__num">{new Date(day).getDate()}</span>
								</h3>
								{inDay.length === 0 ? (
									<span className="kb-calendar__none">{loading ? "" : "Nothing"}</span>
								) : (
									<ul className="kb-calendar__runs">
										{inDay.map((slot) => {
											const routine = routines.get(slot.routineId);
											const failed = slot.done?.status === "failed";
											return (
												<li key={slot.key}>
													<button
														type="button"
														className="kb-calendar__run"
														data-state={slot.done ? (failed ? "failed" : "done") : "next"}
														onClick={() => open({ id: slot.routineId, botId: slot.botId })}
													>
														<span className="kb-calendar__time">
															{slot.done &&
																(failed ? (
																	<CircleAlert size={12} aria-label="Failed" />
																) : (
																	<CircleCheck size={12} aria-label="Ran" />
																))}
															{time(slot.at)}
														</span>
														<span className="kb-calendar__name">{routine?.name ?? slot.done?.title ?? "Routine"}</span>
														<span className="kb-calendar__bot">{botName(slot.botId)}</span>
													</button>
												</li>
											);
										})}
									</ul>
								)}
							</section>
						);
					})}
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
											{botName(routine.botId)} · {eventWords(routine.triggers)}
										</span>
									</button>
								</li>
							))}
						</ul>
					</section>
				)}
				{!loading && slots.length === 0 && onEvents.length === 0 && (
					<p className="kb-calendar__empty">
						No routines run this week. Ask a bot to do something on a schedule, or add one from its details.
					</p>
				)}
			</div>
		</Dialog>
	);
}
