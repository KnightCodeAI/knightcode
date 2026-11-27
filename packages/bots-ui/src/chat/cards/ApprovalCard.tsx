// An approval: what the bot wants to do, the exact thing it acts on, why it paused, and Not now / Allow. Once answered
// it folds to one line ("Denied · ...") that opens again on a press.
import type { Approval } from "@knightcode/bots-protocol";
import {
	Blocks,
	ChevronsUpDown,
	CreditCard,
	KeyRound,
	Laptop,
	type IconComponent,
	Mail,
	MessageSquare,
	ShieldCheck,
	Users,
} from "../../icons/index.ts";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { type ApprovalDecision, approvalDecisions } from "../spend.ts";

export type { ApprovalDecision } from "../spend.ts";

type Kind = { label: string; verb: string; icon: IconComponent };
const PURCHASE: Kind = { label: "Purchase", verb: "make a purchase", icon: CreditCard };

/** The card's header and question, by a word in the tool's name ("email.send", "send_email", "github.comment"). */
const KINDS: [RegExp, Kind][] = [
	// Sending only: a connected mail app's other actions ("gmail.GMAIL_FETCH_EMAILS") are named by the app.
	[/^(?=.*mail)(?=.*send)/i, { label: "Email", verb: "send an email", icon: Mail }],
	[/github/i, { label: "GitHub", verb: "comment on GitHub", icon: MessageSquare }],
	[/computer/i, { label: "Computer", verb: "use the computer", icon: Laptop }],
	[/vault/i, { label: "Vault", verb: "use a saved key", icon: KeyRound }],
	[/fleet/i, { label: "Team", verb: "change another bot", icon: Users }],
	[/^approvals\.rules$/, { label: "Rules", verb: "change your approval rules", icon: ShieldCheck }],
	[/^bot\.add_server$/, { label: "Apps", verb: "add an MCP server", icon: Blocks }],
	[/^bot\.use_app$/, { label: "Apps", verb: "use one of your apps", icon: Blocks }],
	[/payment|purchase/i, PURCHASE],
];

export function kindOf(tool: string, title?: string): Kind {
	const known = KINDS.find(([pattern]) => pattern.test(tool));
	if (known) return known[1];
	// A connected app's action ("slack.post_message", titled "Slack: Post message"): the app's own name from the title,
	// else its id ("t-context7" would read "T context7").
	const named = tool.includes(".") ? title?.split(": ")[0]?.trim() : undefined;
	const app = (tool.split(".")[0] ?? tool).replace(/[_-]+/g, " ");
	const label = named || app.charAt(0).toUpperCase() + app.slice(1);
	return { label, verb: `use ${label}`, icon: Blocks };
}

const SUMMARY: Record<Approval["state"], string> = {
	pending: "Waiting for you",
	allowed: "Allowed",
	denied: "Denied",
	expired: "Expired",
};

/** Why the action waits for the owner, in the card's own words; Auto-Review's reason when it gave one. */
export function whyText(approval: Approval): { text: string; long: boolean } {
	const why = approval.why;
	if (approval.action.spend || why?.kind === "spend") return { text: "Purchases always need you", long: false };
	switch (why?.kind) {
		case "review":
			return why.reason
				? { text: `Auto-Review: ${why.reason}`, long: true }
				: { text: "Auto-Review wasn't sure", long: false };
		case "outside":
			return { text: "This work read a page, an email or someone else's message", long: true };
		case "rule":
			return why.reason
				? { text: `Your rules: ${why.reason}`, long: true }
				: { text: "One of your rules asks first", long: false };
		case "always":
			return { text: "This action always asks you", long: false };
		case "app":
			return why.reason
				? { text: why.reason, long: false }
				: { text: "This app's settings ask before this tool", long: false };
		case "list":
			return { text: "It is on your Always ask list", long: false };
		case "tell":
			return { text: "This routine only tells you what it found", long: false };
		default:
			return { text: "Ask before changes", long: false };
	}
}

/** What Always allow on this card lets happen from now on: this bot, this tool, this target. */
export function alwaysScope(approval: Approval, botName: string): string {
	const target = approval.action.target?.trim();
	return target
		? `From now on, ${botName} does this for ${target} without asking`
		: `From now on, ${botName} does this without asking`;
}

/** The folded card's state: an allowed action says what became of it. */
export function summaryOf(approval: Approval): string {
	if (approval.state !== "allowed") return SUMMARY[approval.state];
	switch (approval.outcome) {
		case "unknown":
			return "May have run";
		case "failed":
			return "Allowed, failed";
		case "sending":
			return "Allowed, sending";
		default:
			return SUMMARY.allowed;
	}
}

/** The open card's last line, once answered. */
export function outcomeText(approval: Approval, botName: string): string {
	if (approval.state === "denied") return `${botName} won't do this`;
	if (approval.state === "expired") return "This request ran out of time";
	switch (approval.outcome) {
		case "unknown":
			return "It was cut off while being sent, so it may have run. Check before asking again; it won't be sent twice.";
		case "failed":
			return "It could not be done";
		case "sending":
			return "Sending…";
		default:
			return `${botName} went ahead`;
	}
}

const HEADLINE: Record<Exclude<Approval["state"], "pending">, string> = {
	allowed: "Action allowed",
	denied: "Action denied",
	expired: "Approval expired",
};

export function ApprovalCard({
	approval,
	botName,
	onAnswer,
	onSettings,
}: {
	approval: Approval;
	botName: string;
	onAnswer: (decision: ApprovalDecision) => Promise<void>;
	/** Opens the approval settings (Edit rule, Manage settings). */
	onSettings: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const answer = async (decision: ApprovalDecision) => {
		setBusy(true);
		try {
			await onAnswer(decision);
		} finally {
			setBusy(false);
		}
	};
	const { action, state } = approval;
	const pending = state === "pending";
	const spend = action.spend;
	const kind = spend ? PURCHASE : kindOf(action.tool, action.title);
	const Icon = kind.icon;
	const open = pending || expanded;
	const why = whyText(approval);
	const detail = spend
		? `${formatMoney(spend.amount, spend.currency)} at ${spend.merchant} · ${spend.item}`
		: action.target;
	const head = (
		<>
			<span className="kb-card-kind__icon" aria-hidden="true">
				<Icon size={14} strokeWidth={1.75} />
			</span>
			<span className="kb-card-kind__line">
				<span className="kb-card-kind__label">{kind.label}</span>
				{!open && (
					<span className="kb-card-kind__summary" data-state={state}>
						<span data-testid="approval-state">{summaryOf(approval)}</span> · {action.title}
					</span>
				)}
			</span>
			<span className="kb-card-kind__chevron" aria-hidden="true">
				{!pending && <ChevronsUpDown size={14} strokeWidth={1.75} />}
			</span>
		</>
	);
	return (
		<div className="kb-msg-card" role="group" aria-label={`Approval: ${action.title}`} data-ref="card">
			<section className={`kb-msg-card__surface kb-approval${open ? "" : " kb-approval--folded"}`}>
				{pending ? (
					<div className="kb-card-kind">{head}</div>
				) : (
					<button
						type="button"
						className="kb-card-kind kb-card-kind--toggle"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{head}
					</button>
				)}
				{open && (
					<>
						<div className="kb-approval__body">
							<p className="kb-approval__title">{pending ? `Allow ${botName} to ${kind.verb}?` : HEADLINE[state]}</p>
							<div className="kb-approval__description">{action.title}</div>
						</div>
						<div className="kb-approval__details">
							{action.change ? (
								<div className="kb-change">
									<div className="kb-change__side">
										<span className="kb-change__label">Before</span>
										<pre className="kb-change__text">{action.change.before}</pre>
									</div>
									<div className="kb-change__side">
										<span className="kb-change__label">After</span>
										<pre className="kb-change__text">{action.change.after}</pre>
									</div>
								</div>
							) : (
								detail && (
									<div className="kb-approval__block">
										<pre>{detail}</pre>
									</div>
								)
							)}
							<div className="kb-approval__reason">
								<div className="kb-approval__why">
									<span className="kb-approval__paused">
										<span className="kb-approval__paused-icon" aria-hidden="true">
											<ShieldCheck size={12} strokeWidth={2} />
										</span>
										Paused by your approval settings
									</span>
									<span className={`kb-approval__rule${why.long ? " kb-approval__rule--long" : ""}`}>{why.text}</span>
								</div>
								{pending && approvalDecisions(approval).includes("always") ? (
									<Button disabled={busy} title={alwaysScope(approval, botName)} onClick={() => void answer("always")}>
										Always allow
									</Button>
								) : (
									<Button onClick={onSettings}>Edit rule</Button>
								)}
							</div>
							{!pending && <p className="kb-approval__outcome">{outcomeText(approval, botName)}</p>}
						</div>
						<div className="kb-approval__actions">
							{pending ? (
								<>
									<Button disabled={busy} onClick={() => void answer("deny")}>
										Not now
									</Button>
									<Button variant="primary" disabled={busy} onClick={() => void answer("allow")}>
										Allow
									</Button>
								</>
							) : (
								<Button onClick={onSettings}>Manage settings</Button>
							)}
						</div>
					</>
				)}
			</section>
		</div>
	);
}

function formatMoney(amount: number, currency: string): string {
	return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}
