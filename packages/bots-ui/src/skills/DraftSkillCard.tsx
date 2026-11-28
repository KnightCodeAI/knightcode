// A skill the bot drafted from what it just did (or from a taught task, or proposed from its recent work, with why):
// Edit, Save, Test (run it once), Add to routine, or Discard. A proposal to improve one of its skills saves over it.
import type { Card, SkillDraft } from "@knightcode/bots-protocol";
import { Sparkles } from "../icons/index.ts";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";

export interface DraftSkillCardProps {
	card: Extract<Card, { type: "skill-draft" }>;
	onSave: (draft: SkillDraft) => void;
	onDiscard: () => void;
	onTest: (draft: SkillDraft) => void;
	onAddToRoutine: (draft: SkillDraft) => void;
}

/** The card in the chat. */
export function DraftSkillCard({ card, onSave, onDiscard, onTest, onAddToRoutine }: DraftSkillCardProps) {
	const [draft, setDraft] = useState(card.draft);
	// A draft written after outside text opens on its steps: the owner reads them before saving.
	const [editing, setEditing] = useState(card.outside === true);
	const open = card.state === "draft";
	const proposed = card.proposed;
	const improves = proposed?.updatesName;
	return (
		<div
			className="kb-msg-card"
			role="group"
			aria-label={`${proposed ? "Proposed skill" : "Skill draft"}: ${draft.name}`}
			data-ref={proposed ? "proposed-skill" : undefined}
		>
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						<Sparkles size={20} strokeWidth={1.75} />
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">{draft.name}</p>
						<div className="kb-connect-card__description">
							{open
								? draft.description
								: card.state === "saved"
									? improves
										? `Saved over "${improves}"`
										: "Saved as a skill"
									: "Discarded"}
						</div>
					</div>
				</div>
				{open && proposed && (
					<div className="kb-card-body">
						<p className="kb-prepared__hint">
							{improves ? `A better version of "${improves}", from its recent work. ` : "From its recent work. "}
							{proposed.why} Nothing changes until you save it.
						</p>
					</div>
				)}
				{open && card.outside && (
					<div className="kb-card-body">
						<p className="kb-prepared__hint">
							Written while the bot was reading outside text (a web page, an email, another bot). Read the steps before
							you save it.
						</p>
					</div>
				)}
				{open && editing && (
					<div className="kb-card-body kb-card-form">
						<Input
							aria-label="Skill name"
							value={draft.name}
							onChange={(e) => setDraft({ ...draft, name: e.target.value })}
						/>
						<Input
							aria-label="When to use it"
							value={draft.description}
							onChange={(e) => setDraft({ ...draft, description: e.target.value })}
						/>
						<Textarea
							aria-label="Steps"
							value={draft.content}
							onChange={(e) => setDraft({ ...draft, content: e.target.value })}
						/>
					</div>
				)}
				{open && (
					<div className="kb-card-actions">
						<Button variant="secondary" onClick={onDiscard}>
							Discard
						</Button>
						<Button variant="secondary" onClick={() => setEditing(!editing)}>
							{editing ? "Done editing" : "Edit"}
						</Button>
						<Button variant="secondary" onClick={() => onTest(draft)}>
							Test
						</Button>
						{/* A routine can only use a saved skill: adding it saves the draft first. */}
						<Button
							variant="secondary"
							onClick={() => {
								onSave(draft);
								onAddToRoutine(draft);
							}}
						>
							Add to routine
						</Button>
						<Button variant="primary" onClick={() => onSave(draft)}>
							{improves ? "Save changes" : "Save"}
						</Button>
					</div>
				)}
			</section>
		</div>
	);
}
