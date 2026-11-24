// Work the bot prepared on its own (a nudge): the finding and why it matters now, with the full result behind Open.
// The dialog shows the complete draft, what could not be confirmed and the records it rests on, and takes the owner's
// answers: done, not interested, a snooze, or feedback. Sending the draft is asked for in the chat, in words.
import type { Card, PreparedWork } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { Sparkles } from "../../icons/index.ts";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";

type NudgeData = Extract<Card, { type: "nudge" }>;

/** What a nudge can do: read its matter and answer it. */
export interface PreparedActions {
	load(id: string): Promise<PreparedWork>;
	control(
		id: string,
		action: "dismiss" | "handled" | "useful" | "not_useful" | "snooze",
		minutes?: number,
	): Promise<PreparedWork>;
}

const SNOOZES = [
	{ label: "1 hour", minutes: 60 },
	{ label: "Tomorrow", minutes: 1440 },
	{ label: "Next week", minutes: 10_080 },
];

/** The nudge in the chat; Open shows the prepared result. */
export function NudgeCard({ card, actions }: { card: NudgeData; actions: PreparedActions }) {
	const [open, setOpen] = useState(false);
	const closed = card.state !== "offered";
	return (
		<div className="kb-msg-card" role="group" aria-label="Prepared work" data-ref="card">
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						<Sparkles size={20} strokeWidth={1.75} />
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name" data-ref="nudge-title">
							{card.title}
						</p>
						<div className="kb-connect-card__description" data-ref="nudge-summary">
							{card.summary}
						</div>
						{closed && (
							<div className="kb-connect-card__description">
								{card.state === "resolved" ? "Done" : "Not interested"}
							</div>
						)}
					</div>
				</div>
				<div className="kb-card-actions">
					<Button variant={closed ? "secondary" : "primary"} onClick={() => setOpen(true)}>
						Open
					</Button>
				</div>
			</section>
			{open && <PreparedDialog id={card.matterId} actions={actions} onClose={() => setOpen(false)} />}
		</div>
	);
}

/** One matter's full result and the owner's answers to it. */
export function PreparedDialog({
	id,
	actions,
	onClose,
}: {
	id: string;
	actions: PreparedActions;
	onClose: () => void;
}) {
	const [work, setWork] = useState<PreparedWork | undefined>();
	const [error, setError] = useState<string | undefined>();
	useEffect(() => {
		let current = true;
		actions
			.load(id)
			.then((loaded) => current && setWork(loaded))
			.catch(() => current && setError("This prepared work is no longer available."));
		return () => {
			current = false;
		};
		// Loaded once per matter: the chat re-renders with every frame, and its actions object with it.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [id]);
	const answer = (action: Parameters<PreparedActions["control"]>[1], minutes?: number) =>
		void actions
			.control(id, action, minutes)
			.then((updated) => {
				setWork(updated);
				if (action !== "useful" && action !== "not_useful") onClose();
			})
			.catch(() => setError("That did not go through. Try again."));
	const open = work?.state === "open" || work?.state === "offered";
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={work?.title ?? "Prepared work"}
			width={640}
			dataRef="prepared-dialog"
			footer={
				work && (
					<div className="kb-card-actions kb-prepared__actions">
						<Button variant="secondary" aria-pressed={work.feedback === "useful"} onClick={() => answer("useful")}>
							Useful
						</Button>
						<Button
							variant="secondary"
							aria-pressed={work.feedback === "not_useful"}
							onClick={() => answer("not_useful")}
						>
							Not useful
						</Button>
						{open &&
							SNOOZES.map((snooze) => (
								<Button key={snooze.minutes} variant="secondary" onClick={() => answer("snooze", snooze.minutes)}>
									{`Later: ${snooze.label}`}
								</Button>
							))}
						{open && (
							<Button variant="secondary" onClick={() => answer("dismiss")}>
								Not interested
							</Button>
						)}
						{open && (
							<Button variant="primary" onClick={() => answer("handled")}>
								Done
							</Button>
						)}
					</div>
				)
			}
		>
			<div className="kb-dialog__body kb-prepared" data-ref="prepared-body">
				{error && <p role="alert">{error}</p>}
				{!work && !error && <p>Loading…</p>}
				{work && (
					<>
						<p data-ref="prepared-summary">{work.summary}</p>
						{work.benefit && (
							<p>
								<strong>Why it helps: </strong>
								{work.benefit}
							</p>
						)}
						{work.delayCost && (
							<p>
								<strong>If it waits: </strong>
								{work.delayCost}
							</p>
						)}
						{work.deadline && (
							<p>
								<strong>Act by: </strong>
								{new Date(work.deadline).toLocaleString()}
							</p>
						)}
						<pre className="kb-prepared__draft" data-ref="prepared-draft">
							{work.draft}
						</pre>
						{work.unknowns.length > 0 && (
							<>
								<p>
									<strong>Not confirmed</strong>
								</p>
								<ul data-ref="prepared-unknowns">
									{work.unknowns.map((unknown) => (
										<li key={unknown}>{unknown}</li>
									))}
								</ul>
							</>
						)}
						<p>
							<strong>From</strong>
						</p>
						<ul data-ref="prepared-sources">
							{work.sources.map((source) => (
								<li key={`${source.sourceId}:${source.id}`}>
									{source.url ? (
										<a href={source.url} target="_blank" rel="noreferrer noopener">
											{source.label}
										</a>
									) : (
										source.label
									)}
									{` · checked ${new Date(source.checkedAt).toLocaleString()}`}
								</li>
							))}
						</ul>
						<p className="kb-prepared__hint">To send or use it, ask the bot in the chat.</p>
					</>
				)}
			</div>
		</Dialog>
	);
}
