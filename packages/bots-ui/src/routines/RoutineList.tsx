// A bot's routines at the top of its details: each opens its editor; New routine adds one, also when there are none.
import { type Bot, isReminder } from "@knightcode/bots-protocol";
import { Plus } from "../icons/index.ts";
import { navigate } from "../shell/routes.ts";
import { useResource } from "../state/store.ts";

const routinePath = (botId: string, id = "new") =>
	`/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(id)}`;

/** The list, or the empty note. */
export function RoutineList({ bot }: { bot: Bot }) {
	const { data } = useResource(`routines:${bot.id}`, (api) => api.listRoutines({ botId: bot.id }));
	const routines = data?.routines ?? [];
	const head = (
		<div className="kb-group__title kb-group__title--action">
			<span>Routines</span>
			<button type="button" className="kb-browser__more" onClick={() => navigate(routinePath(bot.id))}>
				<Plus size={12} /> New routine
			</button>
		</div>
	);
	// Empty, New routine is still here: otherwise the editor opens only from chat or the search palette.
	if (data === undefined) return <section className="kb-group">{head}</section>;
	if (routines.length === 0)
		return (
			<section className="kb-group">
				{head}
				<p className="kb-pane__empty">
					Routines are recurring tasks this Bot runs on a schedule. Add one here, or ask it in chat.
				</p>
			</section>
		);
	return (
		<section className="kb-group">
			{head}
			<ul className="kb-group__list">
				{routines.map((routine) => (
					<li key={routine.id}>
						<button
							type="button"
							className="kb-group__row kb-group__row--button"
							onClick={() => navigate(routinePath(bot.id, routine.id))}
						>
							<span>{routine.name}</span>
							<span className="kb-group__value">
								{routine.active ? "On" : isReminder(routine.triggers) && routine.lastRunAt ? "Done" : "Paused"}
							</span>
						</button>
					</li>
				))}
			</ul>
		</section>
	);
}
