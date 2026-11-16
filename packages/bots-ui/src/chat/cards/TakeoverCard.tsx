// A request from the bot for the user to take control of its screen (to sign in, or solve a check): what is needed, the
// screen's frame (pressing it takes over), and Skip / I'm done / Take over. Once answered it folds to one line that
// opens again on a press.
import type { Card } from "@knightcode/bots-protocol";
import { ChevronsUpDown, Laptop, Monitor } from "../../icons/index.ts";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";

type TakeoverData = Extract<Card, { type: "takeover" }>;

const TITLE: Record<TakeoverData["state"], string> = {
	requested: "Action needed",
	active: "You have control",
	released: "Done",
	skipped: "Skipped",
};

export interface TakeoverCardProps {
	card: TakeoverData;
	onTakeControl: () => void;
	onOpenComputer: () => void;
	/** Hands the screen back ("done") or declines the request ("skip"). */
	onAnswer: (answer: "done" | "skip") => void;
}

export function TakeoverCard({ card, onTakeControl, onOpenComputer, onAnswer }: TakeoverCardProps) {
	const open = card.state === "requested" || card.state === "active";
	const [expanded, setExpanded] = useState(false);
	const icon = (
		<span className="kb-takeover__icon" aria-hidden="true">
			<Laptop size={14} strokeWidth={1.75} />
		</span>
	);
	const body = (
		<div className="kb-takeover__body">
			<p className="kb-takeover__title">{TITLE[card.state]}</p>
			<div className="kb-takeover__reason">{card.reason}</div>
		</div>
	);
	if (!open)
		return (
			<div className="kb-msg-card" role="group" aria-label={`Takeover: ${card.reason}`} data-ref="card">
				<section className={`kb-msg-card__surface kb-takeover${expanded ? "" : " kb-takeover--folded"}`}>
					<button
						type="button"
						className="kb-takeover__head kb-takeover__toggle"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{icon}
						<span className="kb-takeover__line">
							<span className="kb-takeover__kind">Computer</span>
							<span className="kb-takeover__summary">
								{TITLE[card.state]} · {card.reason}
							</span>
						</span>
						<span className="kb-takeover__chevron" aria-hidden="true">
							<ChevronsUpDown size={14} strokeWidth={1.75} />
						</span>
					</button>
					{expanded && (
						<>
							{body}
							<div className="kb-takeover__actions">
								<Button variant="secondary" onClick={onOpenComputer}>
									<Monitor size={14} strokeWidth={1.75} aria-hidden="true" style={{ margin: "0 2px" }} />
									Open computer
								</Button>
							</div>
						</>
					)}
				</section>
			</div>
		);
	return (
		<div className="kb-msg-card" role="group" aria-label={`Takeover: ${card.reason}`} data-ref="card">
			<section className="kb-msg-card__surface kb-takeover">
				<div className="kb-takeover__head">
					{icon}
					<span className="kb-takeover__kind">Computer</span>
				</div>
				{body}
				<button
					type="button"
					className="kb-takeover__frame"
					aria-label="Take over the computer"
					onClick={onTakeControl}
				>
					<span className="kb-takeover__screen" aria-hidden="true">
						<Monitor size={12} strokeWidth={1.75} />
					</span>
					<span className="kb-takeover__hover" aria-hidden="true">
						<span className="kb-takeover__pill">Take over</span>
					</span>
				</button>
				<div className="kb-takeover__actions">
					{card.state === "requested" && (
						<Button variant="secondary" onClick={() => onAnswer("skip")}>
							Skip
						</Button>
					)}
					<Button variant="secondary" onClick={() => onAnswer("done")}>
						I'm done
					</Button>
					{card.state === "requested" && (
						<Button variant="primary" onClick={onTakeControl} data-ref="card-button">
							Take over
						</Button>
					)}
				</div>
			</section>
		</div>
	);
}
