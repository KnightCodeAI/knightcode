// A coding task KnightCode runs on the bot's computer: the repository and task, where it got to, Stop while it works,
// and the pull request once the bot opened it. KnightCode's own summary folds under "What changed".
import type { Card } from "@knightcode/bots-protocol";
import { CircleMinus, CircleX, ExternalLink, GitPullRequest, Square } from "../../icons/index.ts";
import { StatusBadge } from "../../primitives/Feedback.tsx";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Markdown } from "../rich/Markdown.tsx";

type CodingData = Extract<Card, { type: "coding" }>;

const STATE: Record<CodingData["state"], string> = {
	starting: "Starting KnightCode…",
	running: "KnightCode is working",
	opened: "Pull request open",
	no_changes: "Finished: nothing to change",
	failed: "Did not finish",
	stopped: "Stopped",
};

/** "12 min" / "1 h 5 min": how long the run took, or has taken so far. */
export function runLength(startedAt: number, finishedAt = Date.now()): string {
	const minutes = Math.max(1, Math.round((finishedAt - startedAt) / 60_000));
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

export function CodingCard({ card, onStop }: { card: CodingData; onStop: () => void }) {
	const [stopping, setStopping] = useState(false);
	const live = card.state === "starting" || card.state === "running";
	const Icon =
		card.state === "opened"
			? GitPullRequest
			: card.state === "failed"
				? CircleX
				: card.state === "stopped"
					? CircleMinus
					: undefined;
	const tone = live
		? "running"
		: card.state === "opened" || card.state === "no_changes"
			? "completed"
			: card.state === "failed"
				? "failed"
				: "stopped";
	return (
		<div className="kb-msg-card" role="group" aria-label={`Coding task in ${card.repo}`} data-ref="coding-card">
			<section className="kb-msg-card__surface kb-coding">
				<div className="kb-connect-card">
					<span className={`kb-helper-icon kb-helper-icon--${tone}`} aria-hidden>
						{Icon ? <Icon size={18} strokeWidth={1.75} /> : <StatusBadge state={live ? "loading" : "done"} size={18} />}
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">{card.repo}</p>
						<div className="kb-connect-card__description" role="status">
							{card.state === "opened" && card.prState ? `Pull request ${card.prState}` : STATE[card.state]}
							{card.state === "opened" && card.prNumber ? ` · #${card.prNumber}` : ""} ·{" "}
							{runLength(card.startedAt, card.finishedAt)}
						</div>
					</div>
				</div>
				<p className="kb-coding__task">{card.task}</p>
				{card.branch && (
					<p className="kb-coding__branch">
						{card.branch}
						{card.base ? ` → ${card.base}` : ""}
					</p>
				)}
				{card.error && <p className="kb-coding__error">{card.error}</p>}
				{card.summary && (
					<details className="kb-coding__summary">
						<summary>What changed</summary>
						<Markdown className="kb-prose kb-card-body" text={card.summary} />
					</details>
				)}
				{(live || card.prUrl) && (
					<div className="kb-card-actions">
						{live && (
							<Button
								variant="secondary"
								disabled={stopping}
								onClick={() => {
									setStopping(true);
									onStop();
								}}
							>
								<Square size={12} aria-hidden /> {stopping ? "Stopping…" : "Stop"}
							</Button>
						)}
						{card.prUrl && (
							<a
								className="kb-button kb-hover-wash kb-button--primary kb-button--md kb-coding__open"
								href={card.prUrl}
								target="_blank"
								rel="noreferrer noopener"
							>
								Open pull request <ExternalLink size={12} aria-hidden />
							</a>
						)}
					</div>
				)}
			</section>
		</div>
	);
}
