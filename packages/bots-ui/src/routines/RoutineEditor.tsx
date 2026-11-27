// A routine: its prompt, triggers (any of which fires it), standing grant, optional model, Active, Test run and run
// history. Shown in the bot's details pane.
import { ApiError, type Bot, type Grant, type Routine, type Trigger } from "@knightcode/bots-protocol";
import { ChevronLeft } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { ModelPicker } from "../bot/ModelPicker.tsx";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { navigate, useQueryParam } from "../shell/routes.ts";
import { useResource, useStore } from "../state/store.ts";
import { GrantEditor } from "./GrantEditor.tsx";
import { RunHistory } from "./RunHistory.tsx";
import { AddTrigger, TriggerCard } from "./TriggerPicker.tsx";
import { Checkbox } from "../primitives/Checkbox.tsx";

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

/** The editor for `routineId`, or a new routine. */
export function RoutineEditor({ bot, routineId }: { bot: Bot; routineId?: string }) {
	const { data: existing } = useResource(`routine:${routineId ?? "new"}`, (api) =>
		routineId ? api.getRoutine({ id: routineId }) : Promise.resolve(undefined),
	);
	if (routineId && !existing) return null;
	// A newer copy (Reload after a refused save) starts the fields over from it.
	return <Editor key={`${routineId ?? "new"}:${existing?.updatedAt ?? ""}`} bot={bot} routine={existing} />;
}

function Editor({ bot, routine }: { bot: Bot; routine?: Routine }) {
	const store = useStore();
	const toast = useToast();
	const skill = useQueryParam("skill");
	const [name, setName] = useState(routine?.name ?? "");
	const [prompt, setPrompt] = useState(routine?.prompt ?? (skill ? `Use the "${skill}" skill.` : ""));
	const [triggers, setTriggers] = useState<Trigger[]>(routine?.triggers ?? []);
	const [grant, setGrant] = useState<Grant>(routine?.grant ?? EMPTY_GRANT);
	const [active, setActive] = useState(routine?.active ?? true);
	const [ownModel, setOwnModel] = useState(routine?.model !== undefined);
	const [model, setModel] = useState(routine?.model ?? bot.model);
	const [endDate, setEndDate] = useState(routine?.endsAt ? dayOf(routine.endsAt) : "");
	const [until, setUntil] = useState(routine?.until ?? "");
	const [tellOnly, setTellOnly] = useState(routine?.tellOnly === true);
	const [busy, setBusy] = useState(false);
	// The copy this editor started from: a save from it is refused once the routine changed elsewhere.
	const [version, setVersion] = useState(routine?.updatedAt);
	const runsKey = `runs:routine:${routine?.id}`;
	const { data: runs } = useResource(runsKey, (api) =>
		routine ? api.listRuns({ routineId: routine.id }) : Promise.resolve({ runs: [] }),
	);
	useEffect(() => setActive(routine?.active ?? true), [routine?.active]);

	const fields = {
		name: name.trim(),
		prompt,
		triggers,
		grant,
		active,
		model: ownModel ? model : undefined,
		tellOnly,
		// Cleared on a saved routine is null, so the server drops it; left empty on a new one, nothing is sent.
		endsAt: endDate ? endOfDay(endDate) : routine?.endsAt ? null : undefined,
		until: until.trim() || (routine?.until ? null : undefined),
	};
	const back = () => navigate({ name: "bot", botId: bot.id, pane: "details" });
	const save = async () => {
		setBusy(true);
		try {
			if (routine) {
				const saved = await store.api.updateRoutine({
					id: routine.id,
					...fields,
					...(version === undefined ? {} : { ifUpdatedAt: version }),
				});
				setVersion(saved.updatedAt);
			} else {
				const created = await store.api.createRoutine({ botId: bot.id, ...fields });
				navigate(`/bots/${encodeURIComponent(bot.id)}/routines/${encodeURIComponent(created.id)}`, { replace: true });
			}
			store.reload(`routines:${bot.id}`);
			store.reload("routines:all");
			toast({ text: `Saved "${fields.name}"` });
		} catch (error) {
			if (!(error instanceof ApiError && error.status === 409) || !routine) throw error;
			toast({
				text: error.message,
				action: { label: "Reload", onAction: () => store.reload(`routine:${routine.id}`) },
			});
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="kb-routine">
			<button type="button" className="kb-browser__back" onClick={back}>
				<ChevronLeft size={14} />
				<span>Details</span>
			</button>
			<Input
				aria-label="Routine name"
				placeholder="Routine name"
				value={name}
				onChange={(e) => setName(e.target.value)}
			/>
			<Textarea
				aria-label="What to do"
				placeholder="What should the bot do each time?"
				rows={4}
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
			/>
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
						onChange={(next) => setTriggers((list) => list.map((t, j) => (j === i ? next : t)))}
						onRemove={() => setTriggers((list) => list.filter((_, j) => j !== i))}
					/>
				))}
			</section>
			<GrantEditor value={grant} onChange={setGrant} />
			<section className="kb-settings__field">
				<label className="kb-recipe__check">
					<Checkbox checked={ownModel} onCheckedChange={(checked) => setOwnModel(checked)} />
					<span>Use its own model</span>
				</label>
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
			{routine?.ended && !active && <p className="kb-settings__hint">{endedText(routine)}</p>}
			<div className="kb-routine__head">
				<span>Active</span>
				<Toggle label="Active" checked={active} onCheckedChange={setActive} />
			</div>
			<div className="kb-settings__row">
				{routine && (
					<Button
						variant="secondary"
						size="sm"
						onClick={() =>
							void store.api.deleteRoutine({ id: routine.id }).then(() => (store.reload(`routines:${bot.id}`), back()))
						}
					>
						Delete
					</Button>
				)}
				{routine && (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => void store.api.testRoutine({ id: routine.id }).then(() => store.reload(runsKey))}
					>
						Test run
					</Button>
				)}
				<Button variant="primary" size="sm" disabled={!fields.name || busy} onClick={() => void save()}>
					Save
				</Button>
			</div>
			{routine && (
				<section className="kb-settings__field" aria-label="Run history">
					<span className="kb-settings__label">Run history</span>
					{runs !== undefined && <RunHistory runs={runs.runs} onChange={() => store.reload(runsKey)} />}
				</section>
			)}
		</div>
	);
}
