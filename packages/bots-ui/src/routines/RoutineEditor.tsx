// A routine: its prompt, triggers (any of which fires it), standing grant, optional model, Active, Test run and run
// history. Opens in a sheet over the chat, its actions pinned to the sheet's foot.
import {
	ApiError,
	type Bot,
	freeRoutineColor,
	type Grant,
	ROUTINE_COLORS,
	type Routine,
	type RoutineColor,
	type Trigger,
} from "@knightcode/bots-protocol";
import { type CSSProperties, type MutableRefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModelPicker } from "../bot/ModelPicker.tsx";
import { Button } from "../primitives/Button.tsx";
import { Sheet } from "../primitives/Sheet.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useQueryParam } from "../shell/routes.ts";
import { useResource, useStore } from "../state/store.ts";
import { GrantEditor } from "./GrantEditor.tsx";
import { RunHistory } from "./RunHistory.tsx";
import { AddTrigger, TriggerCard } from "./TriggerPicker.tsx";
import { Confirm } from "../primitives/Confirm.tsx";

const EMPTY_GRANT: Grant = { actions: [], targets: [], limits: {} };

/** A time's calendar day in the owner's time zone, as a date input holds it (YYYY-MM-DD). */
export function dayOf(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The end of a calendar day in the owner's time zone: the routine still runs on its last day. */
export function endOfDay(day: string): number {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(year!, month! - 1, date! + 1).getTime() - 1;
}

/** Why an ended routine stopped, in the owner's words and time zone. */
export function endedText(routine: Pick<Routine, "ended" | "endsAt">): string {
	if (routine.ended?.startsWith("Reached: ")) return `Ended: ${routine.ended.slice("Reached: ".length)}`;
	return routine.endsAt
		? `Ended after ${new Date(routine.endsAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
		: "Ended";
}

/** The editor for `routineId`, or a new routine, in a sheet; `onClose` when it closes. */
export function RoutineEditor({ bot, routineId, onClose }: { bot: Bot; routineId?: string; onClose: () => void }) {
	const { data: existing } = useResource(`routine:${routineId ?? "new"}`, (api) =>
		routineId ? api.getRoutine({ id: routineId }) : Promise.resolve(undefined),
	);
	const store = useStore();
	// Opening a routine always reads it again: a copy loaded earlier may be older than the one saved since.
	useEffect(() => {
		if (routineId) store.reload(`routine:${routineId}`);
	}, [store, routineId]);
	// The sheet's foot, where the editor puts its actions (Delete, Test run, Save) so they stay in reach.
	const [footer, setFooter] = useState<HTMLDivElement | null>(null);
	// Unsaved changes ask before the sheet closes over them.
	const dirty = useRef(false);
	const [leaving, setLeaving] = useState(false);
	const close = () => (dirty.current ? setLeaving(true) : onClose());
	const ready = !routineId || existing !== undefined;
	return (
		<Sheet
			open
			onOpenChange={(open) => !open && close()}
			title={routineId ? (existing?.name ?? "Routine") : "New routine"}
			subtitle={bot.name}
			width={600}
			className="kb-routine-sheet"
			dataRef="routine-sheet"
			footer={<div ref={setFooter} className="kb-routine__footer" />}
		>
			{/* One editor per routine: a newer copy arriving while it is open is taken in by the editor itself. */}
			{ready && (
				<Editor
					key={routineId ?? "new"}
					bot={bot}
					routine={existing}
					footer={footer}
					dirtyRef={dirty}
					onClose={onClose}
				/>
			)}
			{leaving && (
				<Confirm
					title="Discard your changes?"
					action="Discard"
					pending="Closing…"
					danger
					onConfirm={async () => onClose()}
					onClose={() => setLeaving(false)}
				>
					What you changed in this routine has not been saved.
				</Confirm>
			)}
		</Sheet>
	);
}

/** The editor's fields as a routine gives them, to start from and to tell whether the owner changed anything. */
function formOf(routine: Routine | undefined, bot: Bot, skill: string | null) {
	return {
		name: routine?.name ?? "",
		prompt: routine?.prompt ?? (skill ? `Use the "${skill}" skill.` : ""),
		triggers: routine?.triggers ?? [],
		grant: routine?.grant ?? EMPTY_GRANT,
		active: routine?.active ?? true,
		ownModel: routine?.model !== undefined,
		model: routine?.model ?? bot.model,
		endDate: routine?.endsAt ? dayOf(routine.endsAt) : "",
		until: routine?.until ?? "",
		tellOnly: routine?.tellOnly === true,
		beside: routine?.whenBusy !== "wait",
		color: routine?.color,
	};
}
type Form = ReturnType<typeof formOf>;

function Editor({
	bot,
	routine,
	footer,
	dirtyRef,
	onClose,
}: {
	bot: Bot;
	routine?: Routine;
	footer: HTMLDivElement | null;
	dirtyRef: MutableRefObject<boolean>;
	onClose: () => void;
}) {
	const store = useStore();
	const toast = useToast();
	const skill = useQueryParam("skill");
	const start = formOf(routine, bot, skill);
	const [name, setName] = useState(start.name);
	const [prompt, setPrompt] = useState(start.prompt);
	const [triggers, setTriggers] = useState<Trigger[]>(start.triggers);
	const [grant, setGrant] = useState<Grant>(start.grant);
	const [active, setActive] = useState(start.active);
	const [ownModel, setOwnModel] = useState(start.ownModel);
	const [model, setModel] = useState(start.model);
	const [endDate, setEndDate] = useState(start.endDate);
	const [until, setUntil] = useState(start.until);
	const [tellOnly, setTellOnly] = useState(start.tellOnly);
	const [beside, setBeside] = useState(start.beside);
	const { data: everyRoutine } = useResource("routines:all", (api) => api.listRoutines({}));
	// A new routine starts on the colour it would get anyway: the account's least-used one.
	const [color, setColor] = useState<RoutineColor | undefined>(start.color);
	const shownColor =
		color ?? freeRoutineColor((everyRoutine?.routines ?? []).filter((r) => r.id !== routine?.id).map((r) => r.color));
	const [busy, setBusy] = useState(false);
	const [deleting, setDeleting] = useState(false);
	// The copy this editor started from: a save from it is refused once the routine changed elsewhere.
	const [version, setVersion] = useState(routine?.updatedAt);
	const base = useRef<Form>(start);
	// A newer copy saved elsewhere (another tab, the bot, a run) while the owner has unsaved changes here: theirs stay,
	// and the owner picks.
	const [newer, setNewer] = useState<Routine>();
	const runsKey = `runs:routine:${routine?.id}`;
	const { data: runs } = useResource(runsKey, (api) =>
		routine ? api.listRuns({ routineId: routine.id }) : Promise.resolve({ runs: [] }),
	);
	const current: Form = {
		name,
		prompt,
		triggers,
		grant,
		active,
		ownModel,
		model,
		endDate,
		until,
		tellOnly,
		beside,
		color,
	};
	const dirty = JSON.stringify(current) !== JSON.stringify(base.current);
	dirtyRef.current = dirty;
	/** Starts the fields over from `next`, as if the editor had just opened it. */
	const take = (next: Routine) => {
		const form = formOf(next, bot, skill);
		base.current = form;
		setName(form.name);
		setPrompt(form.prompt);
		setTriggers(form.triggers);
		setGrant(form.grant);
		setActive(form.active);
		setOwnModel(form.ownModel);
		setModel(form.model);
		setEndDate(form.endDate);
		setUntil(form.until);
		setTellOnly(form.tellOnly);
		setBeside(form.beside);
		setColor(form.color);
		setVersion(next.updatedAt);
		setNewer(undefined);
	};
	// A copy newer than the one the fields came from: taken in at once when nothing was changed here, else offered.
	useEffect(() => {
		if (!routine || routine.updatedAt === undefined || routine.updatedAt === version) return;
		if (dirty) setNewer(routine);
		else take(routine);
		// Only a new copy from the server starts this, not each keystroke.
	}, [routine?.updatedAt]);

	const fields = {
		name: name.trim(),
		prompt,
		triggers,
		grant,
		active,
		color: shownColor,
		model: ownModel ? model : undefined,
		tellOnly,
		whenBusy: beside ? ("alongside" as const) : ("wait" as const),
		// Cleared on a saved routine is null, so the server drops it; left empty on a new one, nothing is sent.
		endsAt: endDate ? endOfDay(endDate) : routine?.endsAt ? null : undefined,
		until: until.trim() || (routine?.until ? null : undefined),
	};
	/** Saves the fields; `over` is the newer copy's time when the owner chose to keep their changes over it. */
	const save = async (over?: number) => {
		setBusy(true);
		const seen = over ?? version;
		try {
			if (routine) {
				const saved = await store.api.updateRoutine({
					id: routine.id,
					...fields,
					...(seen === undefined ? {} : { ifUpdatedAt: seen }),
				});
				// What was saved is now the copy the fields stand for.
				base.current = current;
				setVersion(saved.updatedAt);
				setNewer(undefined);
				store.reload(`routine:${routine.id}`);
			} else {
				await store.api.createRoutine({ botId: bot.id, ...fields });
			}
			store.reload(`routines:${bot.id}`);
			store.reload("routines:all");
			// Its next runs and history: the calendar shows the routine as saved.
			store.reloadAll("routine-calendar:");
			store.reloadAll("runs:");
			toast({ text: `Saved "${fields.name}"`, tone: "success", bot, mood: "approving" });
			// Saved: the sheet closes, back to the bot's details, where the routine's row shows the change.
			dirtyRef.current = false;
			onClose();
		} catch (error) {
			if (!(error instanceof ApiError && error.status === 409) || !routine) throw error;
			// Saved elsewhere since this copy: read the latest, and the owner picks between it and their changes.
			const latest = await store.api.getRoutine({ id: routine.id });
			setNewer(latest);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="kb-routine">
			<label className="kb-settings__field">
				<span className="kb-settings__label">Name</span>
				<Input placeholder="Weekday standup notes" value={name} onChange={(e) => setName(e.target.value)} />
			</label>
			<RoutineColorField value={shownColor} onChange={setColor} />
			<label className="kb-settings__field">
				<span className="kb-settings__label">What to do each time</span>
				<Textarea
					placeholder="Summarise yesterday's merged pull requests and post them in #standup."
					rows={4}
					value={prompt}
					onChange={(e) => setPrompt(e.target.value)}
				/>
			</label>
			{routine?.note && <p className="kb-settings__hint">From the import: {routine.note}</p>}
			<section className="kb-settings__field" aria-label="Triggers">
				<div className="kb-routine__head">
					<span className="kb-settings__label">Triggers</span>
					<AddTrigger onAdd={(trigger) => setTriggers((list) => [...list, trigger])} />
				</div>
				{triggers.length === 0 && <p className="kb-settings__hint">No trigger yet: it runs only when you test it.</p>}
				{triggers.map((trigger, i) => (
					<TriggerCard
						key={i}
						trigger={trigger}
						routineId={routine?.id}
						onSaved={setVersion}
						onChange={(next) => setTriggers((list) => list.map((t, j) => (j === i ? next : t)))}
						onRemove={() => setTriggers((list) => list.filter((_, j) => j !== i))}
					/>
				))}
			</section>
			{/* What outside text may make it do matters only once something outside can start it (not a schedule). */}
			{(triggers.some((t) => t.kind !== "schedule") || grant.actions.length > 0 || grant.targets.length > 0) && (
				<GrantEditor value={grant} onChange={setGrant} />
			)}
			{/* Both on/off settings take the same switch, on the same row layout. */}
			<section className="kb-settings__field">
				<div className="kb-routine__head">
					<span>Use its own model</span>
					<Toggle label="Use its own model" checked={ownModel} onCheckedChange={setOwnModel} />
				</div>
				{ownModel && <ModelPicker thinking value={model} onChange={(next) => next && setModel(next)} />}
			</section>
			<section className="kb-settings__field" aria-label="When it stops">
				<span className="kb-settings__label">When it stops</span>
				<div className="kb-routine__head">
					<span>Last day</span>
					<Input
						type="date"
						aria-label="Last day"
						className="kb-routine__date"
						min={dayOf(Date.now())}
						value={endDate}
						onChange={(e) => setEndDate(e.target.value)}
					/>
				</div>
				<Input
					aria-label="Runs until"
					placeholder="Runs until… (the order ships)"
					maxLength={500}
					value={until}
					onChange={(e) => setUntil(e.target.value)}
				/>
				<p className="kb-settings__hint">
					{until.trim()
						? "The bot ends it once that happens, and says so in the chat."
						: "Leave both empty to run until you turn it off."}
				</p>
			</section>
			<section className="kb-settings__field">
				<div className="kb-routine__head">
					<span>Only tell me what it finds</span>
					<Toggle label="Only tell me what it finds" checked={tellOnly} onCheckedChange={setTellOnly} />
				</div>
				{tellOnly && <p className="kb-settings__hint">It reports and changes nothing: any action asks you first.</p>}
			</section>
			<section className="kb-settings__field">
				<div className="kb-routine__head">
					<span>Run on time when the bot is busy</span>
					<Toggle label="Run on time when the bot is busy" checked={beside} onCheckedChange={setBeside} />
				</div>
				<p className="kb-settings__hint">
					{beside
						? "If the bot is in the middle of something, this runs beside the chat and posts there when done."
						: "If the bot is in the middle of something, this waits, and joins that work after 5 minutes."}
				</p>
			</section>
			{routine?.ended && !active && <p className="kb-settings__hint">{endedText(routine)}</p>}
			<div className="kb-routine__head">
				<span>Active</span>
				<Toggle label="Active" checked={active} onCheckedChange={setActive} />
			</div>
			{/* The sheet's foot: a change made elsewhere is told there, by the Save button, wherever the form is scrolled. */}
			{footer &&
				createPortal(
					<>
						{newer && (
							<div className="kb-routine__newer" role="status">
								<p>This routine was changed elsewhere (in another tab, or by {bot.name}) while you were editing it.</p>
								<div className="kb-routine__newer-actions">
									<Button variant="secondary" size="sm" onClick={() => take(newer)}>
										Use the latest
									</Button>
									<Button
										variant="secondary"
										size="sm"
										disabled={busy || !fields.name}
										onClick={() => {
											// The owner's changes replace it: saved now, over the newer copy.
											setVersion(newer.updatedAt);
											void save(newer.updatedAt);
										}}
									>
										Save my changes
									</Button>
								</div>
							</div>
						)}
						{routine ? (
							<Button variant="secondary" size="sm" className="kb-routine__delete" onClick={() => setDeleting(true)}>
								Delete
							</Button>
						) : (
							<Button variant="secondary" size="sm" className="kb-routine__delete" onClick={onClose}>
								Cancel
							</Button>
						)}
						{routine && (
							<Button
								variant="secondary"
								size="sm"
								onClick={() =>
									void store.api.testRoutine({ id: routine.id }).then(() => {
										store.reload(runsKey);
										toast({
											text: "Test run started",
											detail: `"${routine.name}" shows in the chat and in Run history.`,
											tone: "success",
											bot,
											mood: "working",
										});
									})
								}
							>
								Test run
							</Button>
						)}
						<Button variant="primary" size="sm" disabled={!fields.name || busy} onClick={() => void save()}>
							Save routine
						</Button>
					</>,
					footer,
				)}
			{routine && (
				<section className="kb-settings__field" aria-label="Run history">
					<span className="kb-settings__label">Run history</span>
					{runs !== undefined && <RunHistory runs={runs.runs} onChange={() => store.reload(runsKey)} />}
				</section>
			)}
			{routine && deleting && (
				<Confirm
					danger
					title={`Delete ${routine.name}?`}
					action="Delete"
					pending="Deleting…"
					onConfirm={() =>
						store.api.deleteRoutine({ id: routine.id }).then(() => (store.reload(`routines:${bot.id}`), onClose()))
					}
					onClose={() => setDeleting(false)}
				>
					It will no longer run. This cannot be undone.
				</Confirm>
			)}
		</div>
	);
}

/** The routine's colour on the calendar: one swatch per colour of the routine palette. */
function RoutineColorField({ value, onChange }: { value: RoutineColor; onChange: (color: RoutineColor) => void }) {
	return (
		<div className="kb-settings__field">
			<span className="kb-settings__label" id="routine-color-label">
				Colour on the calendar
			</span>
			<div className="kb-swatches" role="radiogroup" aria-labelledby="routine-color-label">
				{ROUTINE_COLORS.map((color) => (
					<button
						key={color}
						type="button"
						role="radio"
						aria-checked={value === color}
						aria-label={color}
						className="kb-swatch"
						style={{ "--kb-swatch": `var(--kb-routine-${color})` } as CSSProperties}
						onClick={() => onChange(color)}
					/>
				))}
			</div>
		</div>
	);
}
