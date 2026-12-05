// A routine the bot just scheduled, shown where it was asked for: its name and live state, with Edit (the routine's
// editor), Pause or Resume, and Undo (removes it). The state is the routines list's, so a change anywhere shows here.
import type { Card } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { CalendarClock } from "../../icons/index.ts";
import { Button } from "../../primitives/Button.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { routineState } from "../../routines/RoutineList.tsx";
import { navigate } from "../../shell/routes.ts";
import { useBot, useResource, useStore } from "../../state/store.ts";

export function RoutineCard({ card }: { card: Extract<Card, { type: "routine" }> }) {
	const store = useStore();
	const toast = useToast();
	const bot = useBot(card.botId);
	const key = `routines:${card.botId}`;
	const { data } = useResource(key, (api) => api.listRoutines({ botId: card.botId }));
	// The list may have been read before the bot made this routine: read it again once, and only then call it removed.
	const [fresh, setFresh] = useState(false);
	useEffect(() => {
		let gone = false;
		store.api
			.listRoutines({ botId: card.botId })
			.then((list) => {
				if (gone) return;
				store.set(key, () => list);
				setFresh(true);
			})
			.catch(() => setFresh(true));
		return () => {
			gone = true;
		};
	}, [store, key, card.botId]);
	const routine = data?.routines.find((candidate) => candidate.id === card.routineId);
	const removed = fresh && data !== undefined && !routine;
	const [busy, setBusy] = useState(false);
	const act = async (work: () => Promise<unknown>, failed: string) => {
		setBusy(true);
		try {
			await work();
		} catch {
			toast({ text: failed, tone: "error", bot });
		} finally {
			setBusy(false);
			store.reload(key);
		}
	};
	const state = removed ? "Removed" : routine ? routineState(routine) : "";
	return (
		<div className="kb-msg-card" role="group" aria-label={`Routine: ${routine?.name ?? card.name}`}>
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						<CalendarClock size={20} strokeWidth={1.75} />
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">{routine?.name ?? card.name}</p>
						<div className="kb-connect-card__description">{state}</div>
					</div>
				</div>
				{routine && (
					<div className="kb-card-actions">
						<Button
							variant="secondary"
							disabled={busy}
							onClick={() => void act(() => store.api.deleteRoutine({ id: routine.id }), "The routine was not removed")}
						>
							Undo
						</Button>
						<Button
							variant="secondary"
							disabled={busy}
							onClick={() =>
								void act(
									() =>
										store.api.updateRoutine({
											id: routine.id,
											active: !routine.active,
											ifUpdatedAt: routine.updatedAt,
										}),
									routine.active ? "The routine was not paused" : "The routine was not resumed",
								)
							}
						>
							{routine.active ? "Pause" : "Resume"}
						</Button>
						<Button
							variant="primary"
							onClick={() =>
								navigate(`/bots/${encodeURIComponent(card.botId)}/routines/${encodeURIComponent(routine.id)}`)
							}
						>
							Edit
						</Button>
					</div>
				)}
			</section>
		</div>
	);
}
