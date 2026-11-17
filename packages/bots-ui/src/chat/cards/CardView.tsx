// Picks the component for a card entry. Every card stays answerable while the chat goes on.
import type { Approval, Entry, SkillDraft } from "@knightcode/bots-protocol";
import { McpAppFrame } from "../McpAppFrame.tsx";
import { PageCard } from "./PageCard.tsx";
import { ApprovalCard, type ApprovalDecision } from "./ApprovalCard.tsx";
import { CodingCard } from "./CodingCard.tsx";
import { ConnectAppCard } from "./ConnectAppCard.tsx";
import { HelperCard } from "./HelperCard.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { DraftSkillCard } from "../../skills/DraftSkillCard.tsx";
import { RunSetupCard, SecretRequestCard, SettingsChangeCard } from "./SmallCards.tsx";
import { SuggestionCard } from "./SuggestionCard.tsx";
import { TakeoverCard } from "./TakeoverCard.tsx";

/** What cards can do; the chat view wires these to the socket and the API. */
export interface CardActions {
	answer: (entryId: string, value: string) => void;
	connectApp: (appId: string) => void;
	answerApproval: (approval: Approval, decision: ApprovalDecision) => Promise<void>;
	/** The display name of the bot with this id (approval cards ask "Allow {name} to ...?"). */
	botName: (botId: string) => string;
	openApprovalSettings: () => void;
	/** Opens the bot's computer in control for takeover card `entryId`; its I'm done answers the card. */
	takeControl: (entryId: string) => void;
	/** Opens the bot's computer to watch (a finished takeover's "Open computer"). */
	openComputer: () => void;
	answerSuggestion: (suggestionId: string, accept: boolean) => void;
	undoSettings: (entryId: string) => void;
	saveSkillDraft: (entryId: string, draft: SkillDraft) => void;
	discardSkillDraft: (entryId: string) => void;
	testSkillDraft: (draft: SkillDraft) => void;
	addDraftToRoutine: (draft: SkillDraft) => void;
	answerSecret: (entryId: string, value: string | undefined, once?: boolean) => void;
	runSetup: (skill: string) => void;
	/** Stops the bot's coding run `runId`. */
	stopCoding: (runId: string) => void;
	/** A `tools/call` from an app panel, for the owner's approval; rejects with the reason it was refused. */
	appAction: (entryId: string, action: { name: string; arguments: Record<string, unknown> }) => Promise<void>;
	/** A fresh address for an app panel, on the sandbox origin. */
	panelUrl: (entryId: string) => Promise<{ url: string }>;
}

type CardEntry = Extract<Entry, { kind: "card" }>;

/** The card for `entry`. */
export function CardView({
	entry,
	actions,
	updatedBelow,
}: {
	entry: CardEntry;
	actions: CardActions;
	updatedBelow?: boolean;
}) {
	const card = entry.card;
	switch (card.type) {
		case "question":
			return <QuestionCard card={card} onAnswer={(value) => actions.answer(entry.id, value)} />;
		case "connect-app":
			return <ConnectAppCard card={card} onConnect={() => actions.connectApp(card.appId)} />;
		case "approval":
			return (
				<ApprovalCard
					approval={card.approval}
					botName={actions.botName(card.approval.botId)}
					onSettings={actions.openApprovalSettings}
					onAnswer={(decision) => actions.answerApproval(card.approval, decision)}
				/>
			);
		case "takeover":
			return (
				<TakeoverCard
					card={card}
					onTakeControl={() => actions.takeControl(entry.id)}
					onOpenComputer={actions.openComputer}
					onAnswer={(answer) => actions.answer(entry.id, answer)}
				/>
			);
		case "coding":
			return <CodingCard card={card} onStop={() => actions.stopCoding(card.runId)} />;
		case "suggestion":
			return <SuggestionCard card={card} onAnswer={(accept) => actions.answerSuggestion(card.suggestionId, accept)} />;
		case "helper":
			return <HelperCard card={card} />;
		case "skill-draft":
			return (
				<DraftSkillCard
					card={card}
					onSave={(draft) => actions.saveSkillDraft(entry.id, draft)}
					onDiscard={() => actions.discardSkillDraft(entry.id)}
					onTest={actions.testSkillDraft}
					onAddToRoutine={actions.addDraftToRoutine}
				/>
			);
		case "settings-change":
			return <SettingsChangeCard card={card} onUndo={() => actions.undoSettings(entry.id)} />;
		case "secret-request":
			return <SecretRequestCard card={card} onAnswer={(value, once) => actions.answerSecret(entry.id, value, once)} />;
		case "run-setup":
			return <RunSetupCard card={card} onRun={() => actions.runSetup(card.skill)} />;
		case "app-panel":
			return (
				<div className="kb-msg-card" role="group" aria-label={card.title}>
					<section className="kb-msg-card__surface kb-app-panel">
						<McpAppFrame
							title={card.title}
							tool={card.tool}
							{...(card.input !== undefined ? { input: card.input } : {})}
							{...(card.result !== undefined ? { result: card.result } : {})}
							load={() => actions.panelUrl(entry.id)}
							callTool={(name, args) => actions.appAction(entry.id, { name, arguments: args })}
						/>
					</section>
				</div>
			);
		case "page":
			return <PageCard card={card} updatedBelow={updatedBelow} />;
	}
}
