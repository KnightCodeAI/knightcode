// The approval gate (spec sections 13 and 24): one outward action is decided by the owner's Block and Allow lists, the
// outside mark and a routine's grant, then the bot's approval mode. A refused action stops; one that needs the owner
// becomes an approval card while the bot carries on; one allowed is recorded, marked approved and delivered. The
// owner's answer consumes the approval once and delivers. Copied from BotObject's #gate, answerApproval,
// answerClientApproval and deliverAction; their edges changed from the object's SQLite to the account's Postgres scope
// and from object state to `GateContext`, which the bot host builds for whichever process holds the bot.
import type { Models } from "@knightcode/ai";
import type { Approval, ApprovalWhy, Grant, ModelRef } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import {
	type ActionIntent,
	type ActionState,
	approvedSince,
	dispatch,
	getAction,
	markApproved,
	recordAction,
	type WriteAdapter,
} from "../actions/actions.ts";
import type { GateResult } from "../actions/action-tools.ts";
import { ownerTexts, ownerWords } from "../bots/bots.ts";
import { ownerNow } from "../bots/current-time.ts";
import { readAccount } from "../account/account.ts";
import { NOTE_REVIEW_INSTRUCTIONS, noteReviewInput, quoteFound } from "../memory/note-review.ts";
import type { NoteCheck } from "../memory/tools.ts";
import { SettingsStore } from "../bots/settings.ts";
import {
	APPROVAL_TTL_MS,
	type ConsumeResult,
	clientApproval,
	consumeApproval,
	createApproval,
	denyApproval,
	digestOf,
	getApproval,
	pendingApprovalFor,
} from "./approvals.ts";
import { COMPUTER_CHECK_INSTRUCTIONS, computerActionShown, decideComputerAction } from "./computer-check.ts";
import { decideWhy, modelReviewer, modelRulesCheck, reviewerCall, ruleMatches, sendConfirmed } from "./policy.ts";
import { decideSite, modelSiteReview } from "./site-check.ts";
import { siteRuleRefusal } from "./site-rules.ts";
import { approvalSettings, LIST_RULES_MAX, updateApprovalSettings } from "./settings.ts";

/** What deciding and delivering one bot's actions runs on. */
export interface GateContext {
	database: Database;
	accountId: string;
	botId: string;
	/** Whether outside text started or entered the run going now. */
	outside(): Promise<boolean>;
	/**
	 * The routine grant of the run going now and when it began; undefined for a run the owner started. `tellOnly`: the
	 * routine only reports what it found, so every action in its run asks.
	 */
	runGrant(): Promise<{ grant: Grant; since: number; tellOnly?: boolean } | undefined>;
	/** The bot's model and the account's models, for Auto-Review; undefined leaves Auto-Review to ask. */
	reviewer?(): Promise<{ models: Models; model: ModelRef } | undefined>;
	/** The adapter that delivers actions of `tool`, or undefined when nothing can. */
	adapterFor(tool: string): WriteAdapter | undefined;
	/** A card now waits for the owner: the live view shows it, and their devices hear of it. */
	waiting(title: string, approval: Approval): Promise<void>;
	/**
	 * An allowed action could not be done, or (`unknown`) was cut off mid-send by something that cannot check whether
	 * it went through: the bot is told, so it tells the owner.
	 */
	failed?(intent: ActionIntent, error: string, outcome?: "unknown"): Promise<void>;
	/** An action went through (sent or confirmed). */
	done?(intent: ActionIntent): Promise<void>;
	/**
	 * Queues the backup delivery of an approved action (runtime rule 2), after the commit that approved it: if this
	 * process dies before the direct delivery settles, the backup delivers it. `settled` removes it once it settled.
	 */
	queueDelivery?(actionId: string): Promise<void>;
	settled?(actionId: string): Promise<void>;
	/**
	 * Whether `assertion` is the account's passkey confirming the approval whose digest is `digest` (a purchase). Without
	 * it, no purchase can be allowed.
	 */
	verifySpend?(digest: string, assertion: unknown): Promise<boolean>;
}

/** The bot's approval policy version; an approval granted under another is revoked. Raised when a permission is revoked. */
const POLICY_VERSION = 1;

/**
 * How an action that always shows the owner a card is held: `true` for a change they must see whole (instructions,
 * rules, an app or server added to a bot), which nothing lifts; `"app"` for an app tool its own settings make ask
 * first, which an Always allow rule the owner gave for it lifts.
 */
export type AlwaysAsk = boolean | "app";

/** Decides one outward action, and delivers it when it runs. `alwaysAsk`: show the owner the card in any mode. */
export async function gate(
	context: GateContext,
	intent: ActionIntent,
	options: { alwaysAsk?: AlwaysAsk; reason?: string; read?: boolean } = {},
): Promise<GateResult> {
	const { database, accountId, botId } = context;
	const { rules, mode, bot, words, timeZone } = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const rules = await approvalSettings(sql, accountId);
		// A bot on Default follows the account's mode.
		const mode = settings.approvals === "default" ? rules.mode : settings.approvals;
		return {
			rules,
			mode,
			bot: { name: settings.name, ...(settings.purpose ? { purpose: settings.purpose } : {}) },
			// What Auto-Review checks the action against: the owner's own words.
			words: mode === "auto" ? await ownerWords(sql, botId) : { earlier: [] },
			timeZone: mode === "auto" ? (await readAccount(sql, accountId)).timeZone : undefined,
		};
	});
	const run = await context.runGrant();
	const ownerRules = rules.rules?.trim() || undefined;
	// The owner's rules hold in every mode: Auto-Review reads them, and an action that would run without it is checked
	// against them alone.
	// An action that always asks the owner needs neither: it shows them the whole change anyway.
	const checked = !options.alwaysAsk;
	const reviewer = checked && (mode === "auto" || ownerRules) ? await context.reviewer?.() : undefined;
	// A read of the owner's own connected app sends nothing out: outside text in the run does not make it ask.
	const outsideRun = options.read ? false : await context.outside();
	const decided = await decideWhy({
		action: intent,
		mode,
		allow: rules.allow,
		...(rules.ask ? { ask: rules.ask } : {}),
		block: rules.block,
		botId,
		outside: outsideRun,
		// "Send it" in reply to the bot's proposal: Auto-Review checks the send, outside text or not.
		...(mode === "auto" && sendConfirmed(words) ? { confirmed: true } : {}),
		...(run ? { grant: run.grant, used: await grantUse(context, intent.tool, run.since) } : {}),
		...(reviewer && mode === "auto"
			? {
					reviewer: modelReviewer(
						reviewer.models,
						rules.reviewer ?? reviewer.model,
						{
							...words,
							bot,
							...(ownerRules ? { rules: ownerRules } : {}),
							...(timeZone ? { now: ownerNow(new Date(), timeZone) } : {}),
						},
						rules.reviewerBackup ?? undefined,
					),
				}
			: {}),
		...(ownerRules && checked
			? {
					rules: reviewer
						? modelRulesCheck(
								reviewer.models,
								rules.reviewer ?? reviewer.model,
								ownerRules,
								rules.reviewerBackup ?? undefined,
							)
						: async () => {
								throw new Error("no reviewer model");
							},
				}
			: {}),
	});
	if (decided.decision === "refuse") return { decision: "refuse", reason: "a block rule covers this action." };
	// An app tool set to ask runs when the owner put it on Always allow: that rule is their answer to its card. Outside
	// text never gets that far (it asks unless a grant covers it), and neither does an action on Always ask.
	const allowed = decided.decision === "run" && rules.allow.some((rule) => ruleMatches(rule, intent, botId));
	const mustShow = options.alwaysAsk === true || (options.alwaysAsk === "app" && !allowed) || run?.tellOnly === true;
	// Some changes always show the owner the full change, even in the most permissive mode.
	if (decided.decision === "ask" || mustShow) {
		// What the card says: a purchase always needs the owner, then why the policy asked, then the action's own rule.
		const why: ApprovalWhy = intent.spend
			? { kind: "spend" }
			: run?.tellOnly
				? { kind: "tell" }
				: decided.decision === "ask" && (!mustShow || decided.why.kind === "outside" || decided.why.kind === "list")
					? decided.why
					: options.alwaysAsk === "app"
						? { kind: "app", ...(options.reason ? { reason: options.reason } : {}) }
						: { kind: "always" };
		const approval = await database.account(accountId, async (sql) => {
			// The same action already waiting on the owner: wait on that card instead of showing a second one.
			const waiting = await pendingApprovalFor(sql, botId, intent);
			if (waiting) return (await getApproval(sql, waiting))!;
			const record = await recordAction(sql, accountId, botId, intent);
			return createApproval(sql, {
				accountId,
				botId,
				actionId: record.id,
				action: intent,
				policyVersion: POLICY_VERSION,
				ttlMs: APPROVAL_TTL_MS,
				why,
			});
		});
		await context.waiting(intent.title, clientApproval(approval));
		return { decision: "ask", approvalId: approval.id };
	}
	// Why it runs without a card, kept with it: "why did you send that without asking?" is answered from the record.
	const allowedBy =
		outsideRun && run
			? "the routine's grant"
			: allowed
				? "your Always allow rule"
				: mode === "never"
					? "Never ask"
					: `Auto-Review, against your words${words.request ? `: "${words.request.replace(/\s+/g, " ").slice(0, 200)}"` : ""}`;
	const record = await database.account(accountId, async (sql) => {
		const created = await recordAction(sql, accountId, botId, intent);
		await markApproved(sql, created.id, allowedBy);
		return created;
	});
	await context.queueDelivery?.(record.id);
	return { decision: "run", actionId: record.id, state: await deliverAction(context, record.id) };
}

/** What the gate would do with an action, without recording or sending anything: the owner's "what if". */
export type Explained =
	| { outcome: "runs" | "refused"; because: string }
	| { outcome: "asks"; because: string }
	| { outcome: "decided then"; because: string };

/**
 * What `gate` would decide for `intent` now, through the same policy and in the same order, recording and sending
 * nothing and asking no model: where Auto-Review or the owner's written rules would decide, it says so, since that
 * depends on the owner's words at the time.
 */
export async function explainAction(
	context: Pick<GateContext, "database" | "accountId" | "botId" | "outside" | "runGrant">,
	intent: ActionIntent,
	options: { alwaysAsk?: AlwaysAsk; read?: boolean } = {},
): Promise<Explained> {
	const { database, accountId, botId } = context;
	const { rules, mode } = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const rules = await approvalSettings(sql, accountId);
		return { rules, mode: settings.approvals === "default" ? rules.mode : settings.approvals };
	});
	const run = await context.runGrant();
	const ownerRules = rules.rules?.trim() || undefined;
	const checked = !options.alwaysAsk;
	let consulted: "review" | "rules" | undefined;
	const decided = await decideWhy({
		action: intent,
		mode,
		allow: rules.allow,
		...(rules.ask ? { ask: rules.ask } : {}),
		block: rules.block,
		botId,
		outside: options.read ? false : await context.outside(),
		...(run ? { grant: run.grant, used: await grantUse(context, intent.tool, run.since) } : {}),
		...(checked && mode === "auto"
			? {
					reviewer: async () => {
						consulted = "review";
						return { decision: "pass" as const };
					},
				}
			: {}),
		...(checked && ownerRules
			? {
					rules: async () => {
						consulted ??= "rules";
						return { decision: "pass" as const };
					},
				}
			: {}),
	});
	if (decided.decision === "refuse") return { outcome: "refused", because: "a Block rule covers it" };
	if (intent.spend) return { outcome: "asks", because: "a purchase always needs your passkey" };
	const allowed = decided.decision === "run" && rules.allow.some((rule) => ruleMatches(rule, intent, botId));
	const mustShow = options.alwaysAsk === true || (options.alwaysAsk === "app" && !allowed) || run?.tellOnly === true;
	if (decided.decision === "ask") {
		const because = {
			mode: "your approval mode is Ask, which asks before any change",
			list: "it is on your Always ask list",
			outside:
				"this run read outside text (a page, an email, another bot), so it asks unless a routine's grant covers it",
			rule: "your written rules ask first",
			review: "Auto-Review asked",
		} as Record<string, string>;
		return { outcome: "asks", because: because[decided.why.kind] ?? "your approval settings ask" };
	}
	if (mustShow)
		return {
			outcome: "asks",
			because: run?.tellOnly
				? "this routine only tells you what it finds"
				: options.alwaysAsk === "app"
					? "this app's settings ask before this kind of tool, and no Always allow rule covers it"
					: "this kind of change always shows you the whole change",
		};
	if (consulted === "review")
		return {
			outcome: "decided then",
			because:
				"your mode is Auto-Review: it passes when the action fits what you asked in the chat at the time, and asks you otherwise",
		};
	if (consulted === "rules")
		return {
			outcome: "decided then",
			because: "it runs unless your written rules say to ask first, checked at the time",
		};
	return {
		outcome: "runs",
		because: allowed
			? "an Always allow rule covers it"
			: mode === "never"
				? "your approval mode is Never ask"
				: "nothing asks first",
	};
}

/** How often this action ran today and since the current run began, against a grant's limits. */
async function grantUse(
	context: Pick<GateContext, "database" | "accountId" | "botId">,
	tool: string,
	runSince: number,
): Promise<{ day: number; run: number }> {
	const dayStart = new Date().setUTCHours(0, 0, 0, 0);
	return context.database.account(context.accountId, async (sql) => ({
		day: await approvedSince(sql, context.botId, tool, dayStart),
		run: await approvedSince(sql, context.botId, tool, runSince),
	}));
}

/**
 * The owner's answer to an approval. Allowing consumes the approval for the exact recorded action, once however many
 * devices answer, in however many processes; the action is then marked approved and delivered. Until it settles, the
 * bot's delivery backup keeps delivering it.
 */
export async function answerApproval(
	context: GateContext,
	approvalId: string,
	decision: "allow" | "deny",
	passkey?: unknown,
): Promise<ConsumeResult> {
	const { database, accountId } = context;
	const found = await database.account(accountId, async (sql) => {
		const approval = await getApproval(sql, approvalId);
		const record = approval && (await getAction(sql, approval.actionId));
		return approval && record ? { approval, record } : undefined;
	});
	if (!found || found.approval.botId !== context.botId) return "revoked";
	if (decision === "deny") {
		await database.account(accountId, (sql) => denyApproval(sql, approvalId));
		return "revoked";
	}
	// A purchase is confirmed with the owner's passkey, whose challenge is this approval's digest.
	if (found.record.intent.spend && !(await context.verifySpend?.(found.approval.digest, passkey))) return "revoked";
	const digest = await digestOf(found.record.intent);
	const result = await database.account(accountId, async (sql) => {
		const consumed = await consumeApproval(sql, approvalId, digest, POLICY_VERSION);
		if (consumed === "ok") await markApproved(sql, found.record.id);
		return consumed;
	});
	if (result === "ok") {
		await context.queueDelivery?.(found.record.id);
		const state = await deliverAction(context, found.record.id).catch((error: unknown) => {
			console.error(`action ${found.record.id}`, error);
			return undefined;
		});
		// Allowed, but it may or may not have gone, and nothing can check: the card says "May have run", and the bot
		// tells the owner rather than saying it is done. It is never sent again on its own.
		if (state === "unknown" && context.adapterFor(found.record.intent.tool)?.kind === "neither") {
			const error = (await database.account(accountId, (sql) => getAction(sql, found.record.id)))?.error;
			await context
				.failed?.(found.record.intent, error ?? "the send was cut off", "unknown")
				.catch((failure: unknown) => console.error("action outcome note", failure));
		}
	}
	return result;
}

/**
 * The client's answer from the inbox or a card: as `answerApproval`. "always" also puts the action on Always allow,
 * narrowed to this bot and the action's target (this recipient, repository, app or site), so allowing one email to
 * Dana never lets every bot email anyone. A card that must always show the owner (a purchase, a change shown whole,
 * an action on Always ask, a run that read outside text) saves no rule: nothing would lift it.
 */
export async function answerClientApproval(
	context: GateContext,
	approvalId: string,
	decision: "allow" | "always" | "deny",
	passkey?: unknown,
): Promise<{ result: ConsumeResult | "full"; approval: Approval }> {
	// The Always allow list has a fixed size: past it, "Always allow" answers nothing (the card keeps waiting), rather
	// than allowing as if the rule had been kept. Allow still works, and the owner can remove rules in Settings.
	if (decision === "always") {
		const full = await context.database.account(context.accountId, async (sql) => {
			const approval = await getApproval(sql, approvalId);
			if (!approval || ["always", "list", "tell", "spend", "outside"].includes(approval.why?.kind ?? ""))
				return undefined;
			return (await approvalSettings(sql, context.accountId)).allow.length >= LIST_RULES_MAX ? approval : undefined;
		});
		if (full) return { result: "full", approval: clientApproval(full) };
	}
	const result = await answerApproval(context, approvalId, decision === "deny" ? "deny" : "allow", passkey);
	return context.database.account(context.accountId, async (sql) => {
		const approval = (await getApproval(sql, approvalId))!;
		if (
			decision === "always" &&
			result === "ok" &&
			!["always", "list", "tell", "spend", "outside"].includes(approval.why?.kind ?? "")
		) {
			const settings = await approvalSettings(sql, context.accountId);
			const target = approval.action.target?.trim();
			await updateApprovalSettings(sql, context.accountId, {
				allow: [
					...settings.allow,
					{
						id: `rule_${crypto.randomUUID()}`,
						kind: "tool",
						value: approval.action.tool,
						...(target ? { target } : {}),
						botId: approval.botId,
					},
				],
			});
		}
		return { result, approval: clientApproval(approval) };
	});
}

/** Delivers one recorded action through its adapter. Safe from any process: `dispatch` lets one delivery send. */
export async function deliverAction(context: GateContext, actionId: string): Promise<ActionState> {
	const before = await context.database.account(context.accountId, (sql) => getAction(sql, actionId));
	if (!before) return "failed";
	const adapter = context.adapterFor(before.intent.tool);
	if (!adapter) return before.state;
	const state = await dispatch(context.database, context.accountId, actionId, adapter);
	// A send that failed (it is tried again later) or threw (it may or may not have gone): its error is logged here.
	if (state === "pending" || (state === "unknown" && adapter.kind === "neither")) {
		const error = (await context.database.account(context.accountId, (sql) => getAction(sql, actionId)))?.error;
		if (error)
			console.error(
				`action ${actionId} (${before.intent.tool}): ${state === "pending" ? "not sent yet" : "outcome unknown"}: ${error}`,
			);
	}
	// Sent, confirmed, failed or unknown with an adapter that never resends: nothing more to deliver.
	if (state !== "pending" && (state !== "unknown" || adapter.kind === "neither")) await context.settled?.(actionId);
	if ((state === "sent" || state === "confirmed") && before.state !== "sent" && before.state !== "confirmed")
		await context.done?.(before.intent).catch((failure: unknown) => console.error("action done note", failure));
	// An allowed action that cannot be done: the card says Allowed, so the bot tells the owner it did not happen.
	if (state === "failed" && before.state !== "failed") {
		const error =
			(await context.database.account(context.accountId, (sql) => getAction(sql, actionId)))?.error ?? "it failed";
		await context
			.failed?.(before.intent, error)
			.catch((failure: unknown) => console.error("action failed note", failure));
	}
	return state;
}

/**
 * The site check for one run's web fetches and browser opens: undefined when an address may open, else what the bot is
 * told. Addresses it passed are remembered for the life of the checker (one run's tools).
 */
export function siteChecker(
	context: GateContext,
): ((url: string) => Promise<string | undefined>) & { trust(urls: readonly string[]): void } {
	const passed = new Set<string>();
	const check = async (url: string) => {
		const { database, accountId, botId } = context;
		// The owner's site rules for this bot hold always, outside text or not.
		const refused = siteRuleRefusal(
			url,
			(await database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read())).sites,
		);
		if (refused) return refused;
		const outside = await context.outside();
		if (!outside) return undefined;
		const reviewer = await context.reviewer?.();
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		return decideSite(url, {
			outside,
			passed,
			words: () => database.account(accountId, (sql) => ownerWords(sql, botId)),
			...(reviewer
				? {
						review: modelSiteReview(
							reviewer.models,
							rules.reviewer ?? reviewer.model,
							rules.reviewerBackup ?? undefined,
						),
					}
				: {}),
		});
	};
	// The exact addresses a search returned: the search chose them for the query, not text the bot read.
	return Object.assign(check, { trust: (urls: readonly string[]) => urls.forEach((url) => passed.add(url)) });
}

/**
 * The check for one run's computer calls that could send something off a computer (a command, typing into a page,
 * desktop typing): undefined when a call may run, else what the bot is told. `page` is the browser's current address.
 */
export function computerChecker(
	context: GateContext,
): (tool: string, args: Record<string, unknown>, page?: string) => Promise<string | undefined> {
	const passed = new Set<string>();
	return async (tool, args, page) => {
		if (!computerActionShown(tool, args)) return undefined;
		const outside = await context.outside();
		if (!outside) return undefined;
		const { database, accountId, botId } = context;
		const reviewer = await context.reviewer?.();
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		return decideComputerAction(tool, args, {
			outside,
			passed,
			...(page ? { page } : {}),
			words: () => database.account(accountId, (sql) => ownerWords(sql, botId)),
			...(reviewer
				? {
						review: reviewerCall(
							reviewer.models,
							rules.reviewer ?? reviewer.model,
							rules.reviewerBackup ?? undefined,
							COMPUTER_CHECK_INSTRUCTIONS,
						),
					}
				: {}),
		});
	};
}

/**
 * The note check for one bot: a note's quote is kept only when the owner really wrote it, and a note written after
 * outside text is used at once only when the reviewer passes it, judged on the owner's own words; otherwise it waits
 * for the owner's OK.
 */
export function noteChecker(context: GateContext): NoteCheck {
	return async (note, outside) => {
		const { database, accountId, botId } = context;
		const { texts, words } = await database.account(accountId, async (sql) => ({
			texts: await ownerTexts(sql, botId),
			words: await ownerWords(sql, botId),
		}));
		const quote = quoteFound(note.quote, texts);
		if (!outside) return { ...(quote ? { quote } : {}), pending: false };
		const reviewer = await context.reviewer?.();
		if (!reviewer) return { ...(quote ? { quote } : {}), pending: true };
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		const ask = reviewerCall(
			reviewer.models,
			rules.reviewer ?? reviewer.model,
			rules.reviewerBackup ?? undefined,
			NOTE_REVIEW_INSTRUCTIONS,
		);
		const verdict = await ask(noteReviewInput(note, words, quote)).catch(() => undefined);
		return { ...(quote ? { quote } : {}), pending: verdict?.decision !== "pass" };
	};
}
