// The records every KnightCode Bots client and the Worker exchange, as TypeBox schemas.
import { type Static, type TSchema, Type } from "typebox";
import { AvatarSchema } from "./avatars.ts";
import { RoutineColorSchema } from "./routine-colors.ts";

const Id = Type.String({ minLength: 1 });
/** Milliseconds since the Unix epoch. */
const Time = Type.Number();
const Json = Type.Unknown();
const Opt = <T extends TSchema>(schema: T) => Type.Optional(schema);
const Lit = <const V extends string[]>(values: readonly [...V]) => Type.Enum(values);

// ─── Shared values ──────────────────────────────────────────────────────────

/** A model chosen by the user: provider id, model id and an optional thinking level. Never a constant. */
export const ModelRefSchema = Type.Object({ provider: Id, modelId: Id, thinking: Opt(Type.String()) });
export type ModelRef = Static<typeof ModelRefSchema>;

/** Models the user starred, shown first in every model picker. */
export const FavoriteModelsSchema = Type.Array(Type.Object({ provider: Id, modelId: Id }), { maxItems: 100 });

export const ApprovalModeSchema = Lit(["never", "auto", "ask"] as const);
export type ApprovalMode = Static<typeof ApprovalModeSchema>;

/** When a bot notifies the user. */
export const NotifySchema = Lit(["finish", "input", "never"] as const);
export type Notify = Static<typeof NotifySchema>;

export const PermissionLevelSchema = Lit(["auto", "approval", "blocked"] as const);
export type PermissionLevel = Static<typeof PermissionLevelSchema>;

export const FileKindSchema = Lit(["attachment", "bot-output", "knowledge"] as const);
export type FileKind = Static<typeof FileKindSchema>;

export const FileRefSchema = Type.Object({
	id: Id,
	name: Type.String(),
	size: Type.Number(),
	mime: Type.String(),
	kind: FileKindSchema,
	botId: Opt(Id),
	createdAt: Time,
	/** Pinned to the top of its bot's Library. */
	pinned: Opt(Type.Boolean()),
});
export type FileRef = Static<typeof FileRefSchema>;

// ─── Account ────────────────────────────────────────────────────────────────

export const PlanStateSchema = Lit(["none", "trial", "active", "lapsed"] as const);
export type PlanState = Static<typeof PlanStateSchema>;

/** Usage caps on model use, per day and per month, in dollars and in tokens; an absent field is no cap. */
export const CapLimitsSchema = Type.Object({
	dailyUsd: Opt(Type.Number({ minimum: 0, maximum: 1_000_000 })),
	monthlyUsd: Opt(Type.Number({ minimum: 0, maximum: 1_000_000 })),
	dailyTokens: Opt(Type.Number({ minimum: 0, maximum: 1_000_000_000_000 })),
	monthlyTokens: Opt(Type.Number({ minimum: 0, maximum: 1_000_000_000_000 })),
});
export type CapLimits = Static<typeof CapLimitsSchema>;

/**
 * The account's usage caps: on all its bots together, and what a reached cap stops: work nobody is waiting on (the
 * default) or the owner's own messages too.
 */
export const UsageCapsSchema = Type.Object({
	account: Opt(CapLimitsSchema),
	stops: Opt(Type.Union([Type.Literal("unattended"), Type.Literal("everything")])),
});
export type UsageCaps = Static<typeof UsageCapsSchema>;

/** One cap measured against its use this UTC day or month. */
export const CapStateSchema = Type.Object({
	/** "account:day:usd", "bot:<id>:month:tokens": one cap, whatever its limit. */
	id: Type.String(),
	scope: Type.Union([Type.Literal("account"), Type.Literal("bot")]),
	botId: Opt(Type.String()),
	period: Type.Union([Type.Literal("day"), Type.Literal("month")]),
	unit: Type.Union([Type.Literal("usd"), Type.Literal("tokens")]),
	limit: Type.Number(),
	used: Type.Number(),
	percent: Type.Number(),
	warn: Type.Boolean(),
	reached: Type.Boolean(),
	/** When the day or month rolls over and the cap counts from zero again. */
	resetsAt: Type.Number(),
});
export type CapState = Static<typeof CapStateSchema>;

export const AccountSchema = Type.Object({
	id: Id,
	workspaceId: Id,
	name: Type.String(),
	email: Opt(Type.String()),
	/** Lowercase letters, digits and hyphens, 3 to 20 characters; absent until chosen. */
	handle: Opt(Type.String()),
	timeZone: Type.String(),
	plan: PlanStateSchema,
	/** The model new bots start with, chosen by the user. There is no built-in default. */
	defaultModel: Opt(ModelRefSchema),
	/** Helper models the user picked; each falls back to the bot's own model, or `defaultModel` outside a bot. */
	helperModels: Type.Object({
		memory: Opt(ModelRefSchema),
		catchUp: Opt(ModelRefSchema),
		groupJudge: Opt(ModelRefSchema),
		/** Picks which bot a message in a shared chat (a chat app, the account's mail address) is for. */
		router: Opt(ModelRefSchema),
	}),
	favoriteModels: FavoriteModelsSchema,
	/**
	 * Apps on the owner's own computer that bots' screen steps stop in front of, beside the built-in ones (terminals,
	 * system settings, password managers, KnightCode): Windows process names, as keptOutAppName writes them.
	 */
	keptOutApps: Opt(Type.Array(Type.String(), { maxItems: 30 })),
	usageCaps: Opt(UsageCapsSchema),
	createdAt: Time,
});
export type Account = Static<typeof AccountSchema>;

/** The most apps the owner can keep bots out of, beside the built-in ones. */
export const KEPT_OUT_MAX = 30;

/**
 * An app name as the keep-out list holds it: its Windows process name in lower case, without ".exe" ("Slack.exe" is
 * "slack"); undefined for text that cannot be one.
 */
export function keptOutAppName(input: string): string | undefined {
	const name = input
		.trim()
		.toLowerCase()
		.replace(/\.exe$/, "")
		.trim();
	return /^[a-z0-9][a-z0-9 ._+-]{0,63}$/.test(name) ? name : undefined;
}

/** A handle, or the bot part of a bot's email address: lowercase letters, digits and hyphens, 3 to 20 characters. */
export const NAME_PATTERN = /^[a-z0-9-]{3,20}$/;

/** Names no handle or bot address may take (spec section 10). */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
	"abuse",
	"admin",
	"administrator",
	"billing",
	"help",
	"hostmaster",
	"info",
	"knightcode",
	"mailer-daemon",
	"no-reply",
	"noreply",
	"official",
	"postmaster",
	"root",
	"security",
	"staff",
	"support",
	"system",
	"webmaster",
]);

/** Checks a handle or bot address part against the shape and reserved-name rules. */
export function checkName(name: string): "ok" | "invalid" | "reserved" {
	if (!NAME_PATTERN.test(name)) return "invalid";
	return RESERVED_NAMES.has(name) ? "reserved" : "ok";
}

export const SignInMethodSchema = Type.Object({
	kind: Lit(["github", "google", "email", "passkey"] as const),
	label: Type.String(),
});
export type SignInMethod = Static<typeof SignInMethodSchema>;

export const PasskeySchema = Type.Object({ id: Id, name: Type.String(), createdAt: Time, lastUsedAt: Opt(Time) });

/** A device signed in to the account: "Chrome on Windows", when it signed in and was last used; `current`: this one. */
export const SignedInDeviceSchema = Type.Object({
	id: Id,
	name: Type.String(),
	signedInAt: Time,
	lastSeenAt: Time,
	current: Type.Boolean(),
});
export type SignedInDevice = Static<typeof SignedInDeviceSchema>;

/** A key scripts and other agents reach the account's bots with; only its last four characters show again. */
export const ApiKeySchema = Type.Object({
	id: Id,
	name: Type.String(),
	hint: Type.String(),
	/** "read": list bots, read chats and work. "work": also send work. */
	scope: Type.Union([Type.Literal("read"), Type.Literal("work")]),
	/** What it sends reaches bots as outside text, not as the owner's own words. */
	outside: Type.Boolean(),
	/** The bots it reaches; every bot when absent. */
	bots: Opt(Type.Array(Id)),
	createdAt: Time,
	lastUsedAt: Opt(Time),
});
export type ApiKey = Static<typeof ApiKeySchema>;

/** Work sent to a bot through a key, and what its run said back. */
export const ApiTaskSchema = Type.Object({
	id: Id,
	botId: Id,
	text: Type.String(),
	status: Type.Union([
		Type.Literal("queued"),
		Type.Literal("working"),
		Type.Literal("waiting"),
		Type.Literal("done"),
		Type.Literal("failed"),
	]),
	/** The bot's answer, once done. */
	reply: Opt(Type.String()),
	/** Why it waits (a card for the owner) or failed (paused, a cap reached). */
	note: Opt(Type.String()),
	/** What the bot said while it worked, newest last. */
	progress: Type.Array(Type.String()),
	createdAt: Time,
	updatedAt: Time,
});
export type ApiTask = Static<typeof ApiTaskSchema>;
export type Passkey = Static<typeof PasskeySchema>;

/** A setting a provider needs beside its API key; `name` is the env value it reaches the provider as. */
export const ProviderFieldSchema = Type.Object({ name: Id, label: Type.String(), optional: Opt(Type.Boolean()) });
export type ProviderField = Static<typeof ProviderFieldSchema>;

/** A model provider the user can connect, and whether the cloud holds a working credential for it. */
export const ProviderConnectionSchema = Type.Object({
	provider: Id,
	name: Type.String(),
	kind: Lit(["oauth", "api_key"] as const),
	status: Lit(["connected", "reconnect", "available", "unavailable"] as const),
	/** The provider also has its own sign-in, in the desktop app. */
	signIn: Opt(Type.Boolean()),
	/** That sign-in also works from the website. */
	webSignIn: Opt(Type.Boolean()),
	/** What it needs beside the API key. */
	fields: Opt(Type.Array(ProviderFieldSchema)),
	/** One line shown under the provider, such as how its usage is billed. */
	note: Opt(Type.String()),
});
export type ProviderConnection = Static<typeof ProviderConnectionSchema>;

/** A sign-in running from the website: where to go, what to type there, and whether a code comes back to paste. */
export const SignInStateSchema = Type.Object({
	status: Lit(["idle", "waiting", "connected", "failed"] as const),
	url: Opt(Type.String()),
	code: Opt(Type.String()),
	instructions: Opt(Type.String()),
	needsCode: Opt(Type.Boolean()),
	error: Opt(Type.String()),
});
export type SignInState = Static<typeof SignInStateSchema>;

/** A model the user's connected providers offer. */
export const ModelOptionSchema = Type.Object({
	provider: Id,
	/** The provider's own name, such as "OpenRouter" or a local server's. */
	providerName: Opt(Type.String()),
	/** The account reaches this provider through a sign-in (a subscription), not an API key. */
	signIn: Opt(Type.Boolean()),
	modelId: Id,
	name: Type.String(),
	thinking: Type.Array(Type.String()),
	images: Type.Boolean(),
	/**
	 * Its catalog price in US dollars per million tokens, read and written; absent through a sign-in (the plan pays) and
	 * for a model that costs nothing or whose price is unknown.
	 */
	price: Opt(Type.Object({ input: Type.Number(), output: Type.Number() })),
});
export type ModelOption = Static<typeof ModelOptionSchema>;

export const OnboardingItemSchema = Type.Object({
	id: Lit(["providers", "bot", "app", "approvals", "chat-app"] as const),
	done: Type.Boolean(),
});
export const OnboardingSchema = Type.Object({ items: Type.Array(OnboardingItemSchema) });
export type Onboarding = Static<typeof OnboardingSchema>;

// ─── Bots and groups ────────────────────────────────────────────────────────

export const BotStatusSchema = Lit(["idle", "working", "sleeping"] as const);
export type BotStatus = Static<typeof BotStatusSchema>;

/**
 * The owner's rules for the sites a bot opens and reads (web reads and its browser): with `only`, just those sites
 * (an empty list: none); `never` sites are refused either way. Each is a site name as siteName writes it, and covers
 * its subdomains.
 */
export const SiteRulesSchema = Type.Object({
	only: Opt(Type.Array(Type.String(), { maxItems: 100 })),
	never: Opt(Type.Array(Type.String(), { maxItems: 100 })),
});
export type SiteRules = Static<typeof SiteRulesSchema>;

/** The most sites one list of a bot's site rules holds. */
export const SITE_RULES_MAX = 100;

/**
 * A site as the rules hold it: the host of what was written, in lower case, without "www." ("https://www.Example.com/a"
 * is "example.com"); undefined for text that names no site.
 */
export function siteName(input: string): string | undefined {
	let host = input.trim().toLowerCase();
	if (!host) return undefined;
	try {
		host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `https://${host}`).hostname;
	} catch {
		return undefined;
	}
	host = host
		.replace(/^\*\./, "")
		.replace(/^www\./, "")
		.replace(/\.$/, "");
	return /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
		? host
		: undefined;
}

export const BotSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	/** The one-line "what I'm for" other bots read. */
	purpose: Type.String(),
	instructions: Type.String(),
	instructionsVersion: Type.Number(),
	model: ModelRefSchema,
	avatar: AvatarSchema,
	/** The bot's approval mode, or "default" for the user's. */
	approvals: Type.Union([ApprovalModeSchema, Type.Literal("default")]),
	computerAccess: Type.Boolean(),
	notify: NotifySchema,
	/** Automatic preparation: the bot reads its sources on its own and nudges the owner with prepared work. */
	preparation: Type.Boolean(),
	showTools: Type.Boolean(),
	appIds: Type.Array(Id),
	/** Tools the owner turned off for this bot, by name. */
	disabledTools: Opt(Type.Array(Type.String())),
	/** The bot has a computer of its own instead of its own user on the account's shared computer. */
	privateComputer: Opt(Type.Boolean()),
	/** The owner's rules for the sites it opens and reads; absent: any site. */
	sites: Opt(SiteRulesSchema),
	/** Usage caps on this bot alone; absent: none. */
	caps: Opt(CapLimitsSchema),
	/** It proposes skills from its recent work, as cards the owner saves or dismisses. Off unless turned on. */
	suggestSkills: Opt(Type.Boolean()),
	/** After a task the owner gave, a second look checks it was finished, and the bot goes on when it was not. On unless turned off. */
	finishCheck: Opt(Type.Boolean()),
	/** Example first tasks, shown in its empty chat to put in the message box; absent: general ones. */
	starters: Opt(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 3 })),
	/** When its video of its browser tab started, while one runs. */
	recordingSince: Opt(Time),
	status: BotStatusSchema,
	pinned: Type.Boolean(),
	archived: Type.Boolean(),
	/** The owner paused it: its run was stopped, and nothing new starts until they resume it. Everything is kept. */
	paused: Opt(Type.Boolean()),
	sectionId: Opt(Id),
	unread: Type.Number(),
	needsYou: Type.Boolean(),
	/** The bot that manages this one, when a manager created it or was assigned it. */
	managedBy: Opt(Id),
	/** A Chief of Staff: it gets the management tools, and its avatar wears a star. Only the server sets it. */
	manager: Opt(Type.Boolean()),
	/** The account's main bot (its first), marked in the sidebar. */
	main: Opt(Type.Boolean()),
	email: Opt(Type.String()),
	/** The bot's latest reply as one plain line, under its name in the sidebar. */
	preview: Opt(Type.String()),
	lastActivityAt: Opt(Time),
	createdAt: Time,
});
export type Bot = Static<typeof BotSchema>;

export const GroupSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	memberIds: Type.Array(Id, { minItems: 2, maxItems: 10 }),
	leadId: Id,
	turnBudget: Type.Number(),
	/** A message that names no member goes to the one whose purpose fits it best (a model picks), not to the lead. */
	autoAnswer: Opt(Type.Boolean()),
	pinned: Type.Boolean(),
	unread: Type.Number(),
	needsYou: Type.Boolean(),
	createdAt: Time,
	/** The latest message's text, for the sidebar row. */
	preview: Opt(Type.String()),
});
export type Group = Static<typeof GroupSchema>;

// ─── The board ───────────────────────────────────────────────────────────────

export const TICKET_STATUSES = ["todo", "doing", "blocked", "done"] as const;
export const TicketStatusSchema = Lit(TICKET_STATUSES);
export type TicketStatus = Static<typeof TicketStatusSchema>;

/** A note on a ticket, by the owner or a bot. */
export const TicketCommentSchema = Type.Object({
	author: Type.Union([
		Type.Object({ kind: Type.Literal("owner") }),
		Type.Object({ kind: Type.Literal("bot"), botId: Id }),
	]),
	text: Type.String({ minLength: 1, maxLength: 4_000 }),
	at: Time,
});

/** One piece of work on the account's board, which the owner and their bots move through its columns. */
export const TicketSchema = Type.Object({
	id: Id,
	/** "T-12": how people and bots name it. */
	ref: Type.String(),
	title: Type.String({ minLength: 1, maxLength: 200 }),
	description: Type.String({ maxLength: 10_000 }),
	status: TicketStatusSchema,
	/** The bot working on it; assigning one wakes it with the ticket. */
	assigneeBotId: Opt(Id),
	/** What came of it, once done. */
	result: Opt(Type.String({ maxLength: 4_000 })),
	/** High tickets are handed out first; normal when absent. */
	priority: Opt(Lit(["high", "low"] as const)),
	/** Refs of tickets that must be done first: until they are, a bot it is handed to is not woken for it. */
	waitsOn: Opt(Type.Array(Type.String())),
	createdBy: Type.Union([
		Type.Object({ kind: Type.Literal("owner") }),
		Type.Object({ kind: Type.Literal("bot"), botId: Id }),
	]),
	comments: Type.Array(TicketCommentSchema),
	createdAt: Time,
	updatedAt: Time,
});
export type Ticket = Static<typeof TicketSchema>;

/** A named sidebar section holding bots and groups in order. */
export const SectionSchema = Type.Object({ id: Id, name: Type.String(), itemIds: Type.Array(Id) });
export type Section = Static<typeof SectionSchema>;

export const InstructionsVersionSchema = Type.Object({
	version: Type.Number(),
	text: Type.String(),
	createdAt: Time,
	/** "You", or the bot that made the change ("Updated by <bot>"). */
	author: Type.Union([
		Type.Object({ kind: Type.Literal("user") }),
		Type.Object({ kind: Type.Literal("bot"), botId: Id }),
	]),
});
export type InstructionsVersion = Static<typeof InstructionsVersionSchema>;

export const TemplateSchema = Type.Object({
	id: Id,
	name: Type.String(),
	area: Type.String(),
	description: Type.String(),
	instructions: Type.String(),
	avatar: AvatarSchema,
	connectors: Type.Array(Id),
	routines: Type.Array(Type.Object({ name: Type.String(), prompt: Type.String() })),
	/** Example first tasks for bots made from it (see Bot.starters). */
	starters: Opt(Type.Array(Type.String())),
	/** Bots made from it are a Chief of Staff (see Bot.manager). */
	manager: Opt(Type.Boolean()),
});
export type Template = Static<typeof TemplateSchema>;

// ─── Memory ─────────────────────────────────────────────────────────────────

/** A note the bot no longer sees, kept 30 days so the owner can bring it back, and why it was let go. */
export const NoteLetGoSchema = Type.Object({
	at: Time,
	reason: Lit(["forgotten", "merged", "contradicted", "duplicate", "ended"] as const),
});
export type NoteLetGo = Static<typeof NoteLetGoSchema>;

export const NoteSchema = Type.Object({
	name: Id,
	description: Type.String(),
	type: Lit(["fact", "preference", "decision", "reference"] as const),
	body: Type.String(),
	updatedAt: Time,
	shared: Type.Boolean(),
	/** Written by a run that outside text started or entered. */
	outside: Type.Boolean(),
	/** Written after outside text: the bot does not see it until the owner keeps it. */
	pending: Opt(Type.Boolean()),
	/** Past the index the bot always sees (its newest notes): the bot finds it only by search. */
	searchOnly: Opt(Type.Boolean()),
	/** Its last day (YYYY-MM-DD): after it the bot no longer sees it. */
	endsOn: Opt(Type.String()),
	/** Let go: the bot no longer sees it; the owner can bring it back. */
	letGo: Opt(NoteLetGoSchema),
	/** The owner's own words the note rests on, as they wrote them. */
	quote: Opt(Type.String()),
	/** The site it is about (a host): the bot gets it back when it opens that site. */
	site: Opt(Type.String()),
});
export type Note = Static<typeof NoteSchema>;

/** A message the owner pinned in a bot's chat, with its first words, to find it again. */
export const PinnedMessageSchema = Type.Object({
	entryId: Id,
	/** Its text as one line, cut short. */
	text: Type.String({ maxLength: 300 }),
	/** The owner's own message, not the bot's. */
	mine: Type.Boolean(),
	at: Time,
	pinnedAt: Time,
});
export type PinnedMessage = Static<typeof PinnedMessageSchema>;

/** The most messages pinned in one chat. */
export const PINS_MAX = 20;

export const OpenWorkItemSchema = Type.Object({ id: Id, text: Type.String(), done: Type.Boolean(), createdAt: Time });
export type OpenWorkItem = Static<typeof OpenWorkItemSchema>;

// ─── Routines, triggers and grants ──────────────────────────────────────────

/** What a routine may do when outside text starts its run (spec section 24). */
export const GrantSchema = Type.Object({
	actions: Type.Array(Type.String()),
	targets: Type.Array(Type.String()),
	limits: Type.Object({ perDay: Opt(Type.Number()), perRun: Opt(Type.Number()) }),
});
export type Grant = Static<typeof GrantSchema>;

export const TriggerSchema = Type.Union([
	/** A cron expression, or one firing at `at` (a reminder). */
	Type.Object({ kind: Type.Literal("schedule"), cron: Opt(Type.String()), at: Opt(Time), timeZone: Type.String() }),
	Type.Object({
		kind: Type.Literal("github"),
		repo: Type.String(),
		events: Type.Array(Type.String()),
		branch: Opt(Type.String()),
		users: Opt(Type.Array(Type.String())),
	}),
	Type.Object({
		kind: Type.Literal("slack"),
		channel: Opt(Type.String()),
		match: Lit(["mention", "keyword", "reaction", "any"] as const),
		keyword: Opt(Type.String()),
		emoji: Opt(Type.String()),
		ownReactionsOnly: Opt(Type.Boolean()),
		/**
		 * Posts by other bots (alerts, CI, other apps): ignored (the default), handed over with the next person's message,
		 * or each one acted on. The app's own posts never fire anything.
		 */
		bots: Opt(Lit(["ignore", "include", "act"] as const)),
	}),
	Type.Object({ kind: Type.Literal("email"), from: Opt(Type.String()), allowUnauthenticated: Opt(Type.Boolean()) }),
	Type.Object({ kind: Type.Literal("composio"), appId: Id, event: Type.String() }),
	/**
	 * The secret URL exists only in `mintWebhook`'s response, never in a stored routine. `eventType`: only requests of
	 * that type fire it (the body's `type`, or the sender's event header); `filters`: only requests whose body has each
	 * value at its path (`data.environment`, or a JSON pointer such as `/data/environment`).
	 */
	Type.Object(
		{
			kind: Type.Literal("webhook"),
			id: Opt(Id),
			eventType: Opt(Type.String({ minLength: 1, maxLength: 256 })),
			filters: Opt(
				Type.Array(
					Type.Object(
						{ path: Type.String({ minLength: 1, maxLength: 200 }), equals: Type.String({ maxLength: 500 }) },
						{ additionalProperties: false },
					),
					{ maxItems: 20 },
				),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object({
		kind: Type.Literal("watch"),
		target: Lit(["connector", "file", "command"] as const),
		source: Type.String(),
		everyMinutes: Type.Number({ minimum: 5 }),
		postNoChanges: Type.Boolean(),
	}),
]);
export type Trigger = Static<typeof TriggerSchema>;
export type TriggerKind = Trigger["kind"];

export const RoutineSchema = Type.Object({
	id: Id,
	botId: Id,
	name: Type.String({ minLength: 1 }),
	prompt: Type.String(),
	triggers: Type.Array(TriggerSchema),
	grant: GrantSchema,
	active: Type.Boolean(),
	/** Its colour on the calendar; a new routine takes the account's least-used one (freeRoutineColor). */
	color: Opt(RoutineColorSchema),
	model: Opt(ModelRefSchema),
	/** Kept from an import: the trigger descriptions the recipe had no field for. */
	note: Opt(Type.String()),
	lastRunAt: Opt(Time),
	nextRunAt: Opt(Time),
	/** When it last changed: a save sends it back as ifUpdatedAt, and a newer copy refuses the save. */
	updatedAt: Opt(Time),
	/** The bot scheduled it itself (my_routines); it may change or cancel only these. */
	madeByBot: Opt(Type.Boolean()),
	/** No run starts after this time; the routine then turns itself off. */
	endsAt: Opt(Time),
	/** An outcome in the owner's words ("until the order ships"): once it is reached, the bot ends the routine. */
	until: Opt(Type.String({ maxLength: 500 })),
	/** Its runs only tell the owner what they found: every action asks first, in any mode. */
	tellOnly: Opt(Type.Boolean()),
	/** When it comes due while the bot is busy: "wait" behind the work under way; beside it (the default) otherwise. */
	whenBusy: Opt(Lit(["alongside", "wait"] as const)),
	/** Why it ended, once it has: its end date passed, or the bot reached its outcome. */
	ended: Opt(Type.String()),
	/** What its latest run checked, which the next run compares with: the value, what it means, where it came from. */
	lastCheck: Opt(
		Type.Object({
			value: Type.String({ maxLength: 500 }),
			summary: Opt(Type.String({ maxLength: 500 })),
			source: Opt(Type.String({ maxLength: 2048 })),
			at: Time,
		}),
	),
});
export type Routine = Static<typeof RoutineSchema>;

export const RunStatusSchema = Lit(["queued", "running", "succeeded", "failed", "stopped"] as const);
export type RunStatus = Static<typeof RunStatusSchema>;

export const RunSchema = Type.Object({
	id: Id,
	botId: Id,
	routineId: Opt(Id),
	title: Type.String(),
	startedBy: Lit(["user", "routine", "email", "webhook", "channel", "bot"] as const),
	status: RunStatusSchema,
	startedAt: Time,
	endedAt: Opt(Time),
	summary: Opt(Type.String()),
	/** A catch-up run started after its scheduled time. */
	late: Opt(Type.Boolean()),
});
export type Run = Static<typeof RunSchema>;

// ─── Connectors and skills ──────────────────────────────────────────────────

export const CATALOG_CATEGORIES = [
	"developer",
	"productivity",
	"google-workspace",
	"microsoft-365",
	"crm-sales",
	"marketing-social",
	"seo",
	"support",
	"hr",
	"finance",
	"data",
] as const;
export const CatalogCategorySchema = Lit(CATALOG_CATEGORIES);
export type CatalogCategory = Static<typeof CatalogCategorySchema>;

export const ConnectorPermissionsSchema = Type.Object({
	reads: PermissionLevelSchema,
	writes: PermissionLevelSchema,
	tools: Type.Record(Type.String(), PermissionLevelSchema),
});
export type ConnectorPermissions = Static<typeof ConnectorPermissionsSchema>;

export const ServerHealthSchema = Type.Object({
	status: Lit(["ok", "error", "signin"] as const),
	checkedAt: Time,
	toolCount: Opt(Type.Number()),
	error: Opt(Type.String()),
	/** Calls in a row that could not reach the server; it counts as down from the second. */
	failures: Opt(Type.Number()),
});
export type ServerHealth = Static<typeof ServerHealthSchema>;

/** How KnightCode signs in to a server the user adds. Secrets are write-only: they appear in no response. */
export const ServerAuthSchema = Type.Object({
	kind: Lit(["none", "token", "header", "oauth"] as const),
	/** The bearer token, or the header's value. */
	token: Opt(Type.String({ maxLength: 4000 })),
	/** The header's name, for `header`. */
	header: Opt(Type.String({ maxLength: 100 })),
	/** For servers that do not register clients themselves. */
	clientId: Opt(Type.String({ maxLength: 500 })),
	clientSecret: Opt(Type.String({ maxLength: 2000 })),
});
export type ServerAuth = Static<typeof ServerAuthSchema>;

/** One account of a connected app: the main one, or another the owner added beside it ("Personal"). */
export const AppAccountSchema = Type.Object({
	id: Id,
	label: Type.String(),
	main: Type.Boolean(),
	status: Lit(["connected", "pending", "reconnect"] as const),
});
export type AppAccount = Static<typeof AppAccountSchema>;

/** One app in the catalog. Deliberately has no field for where the entry came from. */
export const CatalogEntrySchema = Type.Object({
	id: Id,
	name: Type.String(),
	maker: Type.String(),
	category: CatalogCategorySchema,
	icon: Type.String(),
	description: Type.String(),
	auth: Lit(["oauth", "api_key", "none"] as const),
	skills: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })),
	/** At most 500 characters; the bot always follows it when using the app. */
	usageNote: Opt(Type.String({ maxLength: 500 })),
	permissions: ConnectorPermissionsSchema,
	/** One line naming a third party that processes this app's data, when one does. */
	notice: Opt(Type.String()),
	connection: Opt(Type.Object({ status: Lit(["connected", "reconnect", "off"] as const), connectedAt: Time })),
	/** A connected app's accounts, when it has more than its main one or the main one was named. */
	accounts: Opt(Type.Array(AppAccountSchema)),
	/** A server the user added themselves: it can be removed, and its address is shown to them. */
	custom: Opt(Type.Boolean()),
	url: Opt(Type.String()),
	/** The newest check of a server KnightCode reaches directly: whether it answered, and with how many tools. */
	health: Opt(ServerHealthSchema),
	/** The server's tools as last listed, so each can get its own permission. */
	tools: Opt(
		Type.Array(
			Type.Object({
				name: Type.String(),
				description: Type.String(),
				read: Type.Boolean(),
				/** It deletes or destroys something: it asks first even when the app's writes run on their own. */
				destructive: Opt(Type.Boolean()),
			}),
		),
	),
});
export type CatalogEntry = Static<typeof CatalogEntrySchema>;

export const SkillScopeSchema = Lit(["user", "bot", "app", "catalog"] as const);
export type SkillScope = Static<typeof SkillScopeSchema>;

/**
 * A file kept beside a skill's steps, as in an Agent Skills folder: `references/` the bot reads when it needs them,
 * `scripts/` it runs on its computer, `assets/` it copies or fills in. `path` is relative to the skill's folder.
 */
export const SkillFileSchema = Type.Object({ path: Type.String(), size: Type.Number() });
export type SkillFile = Static<typeof SkillFileSchema>;

/** A file as sent: text as is, anything else base64 (`encoding: "base64"`). */
export const SkillFileUploadSchema = Type.Object({
	path: Type.String(),
	content: Type.String(),
	encoding: Opt(Lit(["utf8", "base64"] as const)),
});
export type SkillFileUpload = Static<typeof SkillFileUploadSchema>;

/**
 * A browser task the bot saved as the steps that worked, which it replays in one call without working each step out
 * again. `steps` are lines for the owner ("click button \"Sign in\""); typed text may hold placeholders a replay fills.
 */
export const SavedStepsSchema = Type.Object({
	id: Id,
	label: Type.String(),
	description: Opt(Type.String()),
	/** The site its first address opens. */
	site: Opt(Type.String()),
	steps: Type.Array(Type.String()),
	/** What a replay must be given, by name. */
	placeholders: Type.Array(Type.String()),
	savedAt: Time,
	replays: Type.Number(),
	lastReplayAt: Opt(Time),
	/** How the last replay went: every step ran, or the step it stopped at (from 1) and why. */
	lastOutcome: Opt(
		Type.Union([
			Type.Object({ ok: Type.Literal(true) }),
			Type.Object({ ok: Type.Literal(false), step: Type.Number(), reason: Type.String() }),
		]),
	),
});
export type SavedSteps = Static<typeof SavedStepsSchema>;

/** An element on the bot's page the owner pointed at on its screen: its ref for the bot's steps, role, name, a CSS
 * selector and its words. */
export const PointedElementSchema = Type.Object({
	ref: Type.String(),
	role: Type.String(),
	name: Type.String(),
	selector: Opt(Type.String()),
	text: Opt(Type.String()),
});
export type PointedElement = Static<typeof PointedElementSchema>;

export const SkillSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	/** When to use it, in one line. */
	description: Type.String(),
	content: Type.String(),
	scope: SkillScopeSchema,
	botId: Opt(Id),
	appId: Opt(Id),
	/** The skill's other files, sorted by path; absent when it is only its steps. */
	files: Opt(Type.Array(SkillFileSchema)),
	/** A bot's skill the owner edited: the bot no longer changes it without asking. */
	ownerEdited: Opt(Type.Boolean()),
	/** Only the owner starts it: bots use it only when the owner asks for it by name (disable-model-invocation). */
	ownerOnly: Opt(Type.Boolean()),
	updatedAt: Time,
	/** When a bot last read it (noted at most once a day); absent when no bot has yet. */
	usedAt: Opt(Time),
});
export type Skill = Static<typeof SkillSchema>;

/** An earlier version of a skill: the text a change replaced, newest first. */
export const SkillRevisionSchema = Type.Object({
	version: Type.Number(),
	name: Type.String(),
	description: Type.String(),
	content: Type.String(),
	/** When this text was written. */
	writtenAt: Time,
	/** When a change replaced it, and who made that change: "owner", or the bot's id. */
	replacedAt: Time,
	replacedBy: Opt(Type.String()),
});
export type SkillRevision = Static<typeof SkillRevisionSchema>;

export const SkillDraftSchema = Type.Object({
	name: Type.String(),
	description: Type.String(),
	content: Type.String(),
	/** Its SKILL.md says only a person starts it (disable-model-invocation). */
	ownerOnly: Opt(Type.Boolean()),
	/** The files that come with it, listed before they are fetched (a GitHub preview). */
	files: Opt(Type.Array(SkillFileSchema)),
});
export type SkillDraft = Static<typeof SkillDraftSchema>;

// ─── Pages ──────────────────────────────────────────────────────────────────

/** A declarative chart the client renders; never code. */
export const ChartSpecSchema = Type.Object({
	kind: Lit(["line", "bar", "area", "pie"] as const),
	title: Opt(Type.String()),
	labels: Type.Array(Type.String()),
	series: Type.Array(Type.Object({ name: Type.String(), values: Type.Array(Type.Number()) })),
});
export type ChartSpec = Static<typeof ChartSpecSchema>;

const Cell = Type.Union([Type.String(), Type.Number(), Type.Null()]);

/** What a page button, or a code page's `page.runRoutine` / `page.runAction`, does when pressed. */
export const PageActionSchema = Type.Union([
	Type.Object({ kind: Type.Literal("routine"), routineId: Id }),
	Type.Object({
		kind: Type.Literal("connector"),
		appId: Id,
		tool: Type.String(),
		args: Type.Record(Type.String(), Json),
	}),
]);
export type PageAction = Static<typeof PageActionSchema>;

export const PageBlockSchema = Type.Union([
	/**
	 * A whole page as the bot's own HTML (styles and scripts inline) with its data snapshot. The client runs it in a
	 * sandboxed frame with no network, so it can draw anything but reach nothing; actions go through the app.
	 */
	Type.Object({ type: Type.Literal("html"), id: Id, html: Type.String({ maxLength: 400_000 }), data: Opt(Json) }),
	/** Rich text as Markdown; rendered without raw HTML. */
	Type.Object({ type: Type.Literal("text"), id: Id, text: Type.String() }),
	Type.Object({
		type: Type.Literal("table"),
		id: Id,
		columns: Type.Array(Type.String()),
		rows: Type.Array(Type.Array(Cell)),
	}),
	Type.Object({ type: Type.Literal("chart"), id: Id, spec: ChartSpecSchema }),
	Type.Object({ type: Type.Literal("image"), id: Id, fileId: Id, alt: Type.String() }),
	Type.Object({ type: Type.Literal("file"), id: Id, fileId: Id, name: Type.String() }),
	Type.Object({
		type: Type.Literal("widget"),
		id: Id,
		title: Type.String(),
		source: Type.Object({ kind: Lit(["routine", "connector", "file"] as const), ref: Type.String() }),
		view: Lit(["number", "list", "table", "chart"] as const),
		data: Opt(Json),
		refreshedAt: Opt(Time),
	}),
	Type.Object({ type: Type.Literal("button"), id: Id, label: Type.String(), action: PageActionSchema }),
]);
export type PageBlock = Static<typeof PageBlockSchema>;

export const PageSummarySchema = Type.Object({
	id: Id,
	title: Type.String(),
	/** One emoji the bot picked for the page. */
	icon: Opt(Type.String()),
	ownerBotId: Id,
	pinned: Type.Boolean(),
	updatedAt: Time,
});
export type PageSummary = Static<typeof PageSummarySchema>;

export const PageSchema = Type.Object({
	...PageSummarySchema.properties,
	version: Type.Number(),
	blocks: Type.Array(PageBlockSchema),
});
export type Page = Static<typeof PageSchema>;

// ─── Inbox and tasks ────────────────────────────────────────────────────────

export const InboxKindSchema = Lit(["approval", "question", "takeover", "review", "failure", "task", "nudge"] as const);
export type InboxKind = Static<typeof InboxKindSchema>;

export const InboxItemSchema = Type.Object({
	id: Id,
	kind: InboxKindSchema,
	botId: Id,
	title: Type.String(),
	detail: Opt(Type.String()),
	/** The chat entry this item links to. */
	entryId: Opt(Id),
	approvalId: Opt(Id),
	createdAt: Time,
	pinned: Type.Boolean(),
	done: Type.Boolean(),
	read: Type.Boolean(),
});
export type InboxItem = Static<typeof InboxItemSchema>;

export const TaskSchema = Type.Object({
	id: Id,
	title: Type.String(),
	ownerBotId: Opt(Id),
	status: Lit(["open", "done"] as const),
	due: Opt(Time),
	source: Lit(["user", "bot", "open-work"] as const),
	createdAt: Time,
});
export type Task = Static<typeof TaskSchema>;

/** "While you were away": what finished, waits and failed across bots. */
export const CatchUpSchema = Type.Object({
	since: Time,
	summary: Type.String(),
	finished: Type.Array(InboxItemSchema),
	waiting: Type.Array(InboxItemSchema),
	failed: Type.Array(InboxItemSchema),
});
export type CatchUp = Static<typeof CatchUpSchema>;

// ─── Approvals ──────────────────────────────────────────────────────────────

export const ApprovalStateSchema = Lit(["pending", "allowed", "denied", "expired"] as const);
export type ApprovalState = Static<typeof ApprovalStateSchema>;

/**
 * Why an action waits for the owner: their approval mode asks, Auto-Review asked (with its one-sentence reason),
 * outside text (a page, an email, another person) reached the work, the action always asks (a change shown in full),
 * the app's own settings ask before this tool (an Always allow rule lifts that), it is on the Always ask list (`list`,
 * which no Always allow lifts), the routine running only tells the owner what it found (`tell`), one of the owner's
 * rules covers it, or it spends money.
 */
export const ApprovalWhySchema = Type.Object({
	kind: Lit(["mode", "review", "outside", "always", "app", "list", "tell", "spend", "rule"] as const),
	reason: Opt(Type.String()),
});
export type ApprovalWhy = Static<typeof ApprovalWhySchema>;

/** A pending decision on one exact action, consumed once (spec section 24). */
export const ApprovalSchema = Type.Object({
	id: Id,
	botId: Id,
	/** SHA-256 of the canonical action. */
	digest: Type.String(),
	action: Type.Object({
		tool: Type.String(),
		title: Type.String(),
		target: Opt(Type.String()),
		/** The full change, for instruction or model edits. */
		change: Opt(Type.Object({ before: Type.String(), after: Type.String() })),
		spend: Opt(
			Type.Object({ merchant: Type.String(), amount: Type.Number(), currency: Type.String(), item: Type.String() }),
		),
	}),
	expiresAt: Time,
	state: ApprovalStateSchema,
	why: Opt(ApprovalWhySchema),
	/**
	 * What became of an allowed action: being sent, done, failed, or unknown (cut off mid-send by something that cannot
	 * check whether it went through: it may have run, and is never sent again on its own).
	 */
	outcome: Opt(Lit(["sending", "done", "failed", "unknown"] as const)),
});
export type Approval = Static<typeof ApprovalSchema>;

/**
 * One Always allow, Always ask or Block rule. A tool rule names the tool exactly; a site rule names a site. A tool rule
 * can be narrowed to one target (the recipient, repository, app or site the action names) and to one bot: an Always
 * allow given on a card is narrowed to both, so allowing one email to Dana never lets every bot email anyone.
 */
export const RuleSchema = Type.Object({
	id: Id,
	kind: Lit(["tool", "site"] as const),
	value: Type.String(),
	target: Opt(Type.String()),
	botId: Opt(Id),
});
export type Rule = Static<typeof RuleSchema>;

export const ApprovalSettingsSchema = Type.Object({
	mode: ApprovalModeSchema,
	allow: Type.Array(RuleSchema),
	/** Always asks the owner, in every mode, even when Always allow or a routine's grant would let it run. */
	ask: Opt(Type.Array(RuleSchema)),
	block: Type.Array(RuleSchema),
	reviewer: Opt(ModelRefSchema),
	/** Asked when the reviewer model errors (an outage, a rate limit); without it, such an action asks the owner. */
	reviewerBackup: Opt(Type.Union([ModelRefSchema, Type.Null()])),
	/**
	 * The owner's lasting rules in their own words ("always ask before emailing anyone outside my company"), for every
	 * bot, chat and routine: a rule to ask first or not to act holds in every mode.
	 */
	rules: Opt(Type.String({ maxLength: 4000 })),
});
export type ApprovalSettings = Static<typeof ApprovalSettingsSchema>;

// ─── Automatic preparation (nudges) ─────────────────────────────────────────

/** The account's automatic preparation settings: pause, the notification rule, quiet hours and the monthly allowance. */
export const PreparationSettingsSchema = Type.Object({
	/** "Pause preparation": no source checks, nudges or new checks while true. */
	paused: Type.Boolean(),
	/** What the owner asked their bots to watch for, in their words. */
	rule: Type.String({ maxLength: 2000 }),
	quietHours: Type.Object({
		enabled: Type.Boolean(),
		/** HH:MM in the account's time zone. */
		start: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
		end: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
	}),
	/** US dollars a month automatic preparation may spend. */
	allowanceUsd: Type.Number({ minimum: 0, maximum: 1000 }),
});
export type PreparationSettings = Static<typeof PreparationSettingsSchema>;

/** A record prepared work rests on, as it was read. */
export const PreparedSourceSchema = Type.Object({
	sourceId: Type.String(),
	id: Type.String(),
	version: Type.String(),
	label: Type.String(),
	url: Opt(Type.String()),
	checkedAt: Type.String(),
});

/** One matter of work a bot prepared on its own. */
export const PreparedWorkSchema = Type.Object({
	id: Id,
	botId: Id,
	matterKey: Type.String(),
	category: Type.String(),
	title: Type.String(),
	summary: Type.String(),
	benefit: Type.String(),
	delayCost: Type.String(),
	draft: Type.String(),
	unknowns: Type.Array(Type.String()),
	sources: Type.Array(PreparedSourceSchema),
	state: Lit(["open", "offered", "resolved", "dismissed"] as const),
	impact: Lit(["low", "medium", "high"] as const),
	deadline: Type.Union([Type.String(), Type.Null()]),
	nextCheck: Type.Union([Type.String(), Type.Null()]),
	snoozedUntil: Type.Union([Type.String(), Type.Null()]),
	notifiedAt: Type.Union([Type.String(), Type.Null()]),
	feedback: Type.Union([Lit(["useful", "not_useful"] as const), Type.Null()]),
	updatedAt: Type.String(),
});
export type PreparedWork = Static<typeof PreparedWorkSchema>;

/** How far a bot's preparation can read each of its sources now. */
export const SourceCoverageSchema = Type.Object({
	sourceId: Type.String(),
	label: Type.String(),
	status: Lit(["pending", "ready", "partial", "unavailable", "blocked", "paused"] as const),
});
export type SourceCoverage = Static<typeof SourceCoverageSchema>;

/** The owner's answer to prepared work, from a button or their words in chat. */
export const PreparedControlSchema = Type.Union([
	Type.Object({ action: Lit(["dismiss", "handled", "useful", "not_useful"] as const) }),
	Type.Object({ action: Type.Literal("snooze"), minutes: Type.Integer({ minimum: 15, maximum: 10080 }) }),
]);
export type PreparedControl = Static<typeof PreparedControlSchema>;

// ─── Vault, usage, computer, channels ───────────────────────────────────────

/** Vault metadata. The value is write-only and appears in no response. */
export const VaultItemSchema = Type.Object({
	id: Id,
	kind: Lit(["api", "login", "env"] as const),
	name: Type.String({ minLength: 1 }),
	origin: Opt(Type.String()),
	injection: Opt(Lit(["bearer", "header", "basic"] as const)),
	header: Opt(Type.String()),
	/** A login's field names (never their values), so a bot knows what it can fill: "username", "password", "member id". */
	fields: Opt(Type.Array(Type.String())),
	createdAt: Time,
});
export type VaultItem = Static<typeof VaultItemSchema>;

export const UsageRowSchema = Type.Object({
	botId: Id,
	routineId: Opt(Id),
	model: ModelRefSchema,
	runs: Type.Number(),
	inputTokens: Type.Number(),
	outputTokens: Type.Number(),
	/** The provider's cost as reported; the user pays the provider, not KnightCode. */
	costUsd: Type.Number(),
	day: Type.String(),
});
export type UsageRow = Static<typeof UsageRowSchema>;

export const MaintenanceActionSchema = Lit(["stop", "update", "recover", "reset"] as const);
export type MaintenanceAction = Static<typeof MaintenanceActionSchema>;

export const ComputerStateSchema = Type.Object({
	status: Lit(["off", "starting", "awake", "saving", "sleeping", "restoring", "maintenance", "error"] as const),
	lastSavedAt: Opt(Time),
	generation: Opt(Type.Number()),
	screens: Type.Array(Type.Object({ botId: Id, controller: Lit(["bot", "user", "none"] as const) })),
	job: Opt(Type.Object({ action: MaintenanceActionSchema, step: Opt(Type.String()) })),
	hoursUsed: Type.Number(),
	hoursIncluded: Type.Number(),
});
export type ComputerState = Static<typeof ComputerStateSchema>;

/** The chat apps linked by a code from Settings, beside Telegram. */
export const ChatAppIdSchema = Lit(["discord", "whatsapp", "teams", "googlechat", "imessage"] as const);
export type ChatAppId = Static<typeof ChatAppIdSchema>;

export const ChannelLinkSchema = Type.Object({
	id: Id,
	channel: Lit(["telegram", "slack", "email", "discord", "whatsapp", "teams", "googlechat", "imessage"] as const),
	/** The bot the conversation is pinned to; absent when it is shared by every bot and each message is routed. */
	botId: Opt(Id),
	externalId: Type.String(),
	label: Type.String(),
	/** For group conversations. */
	mode: Opt(Lit(["mentions", "listen"] as const)),
	rules: Opt(Type.String()),
	createdAt: Time,
});
export type ChannelLink = Static<typeof ChannelLinkSchema>;

export const ChannelsSchema = Type.Object({
	links: Type.Array(ChannelLinkSchema),
	slackInstalled: Type.Boolean(),
	/** The chat apps set up on this site: each one's name and where its link code is sent. */
	chatApps: Opt(Type.Array(Type.Object({ id: ChatAppIdSchema, name: Type.String(), how: Type.String() }))),
	/** The owner's own iMessage server (BlueBubbles on their Mac), when connected. */
	imessage: Opt(Type.Object({ url: Type.String() })),
	/** The account's one mail address (its handle at the mail domain), when it has a handle. Every bot sends from it. */
	address: Opt(Type.String()),
	/** The bots' own older addresses, archived bots' too (their mail still arrives), with the bot's name. */
	addresses: Type.Array(Type.Object({ botId: Id, address: Type.String(), name: Type.Optional(Type.String()) })),
});
export type Channels = Static<typeof ChannelsSchema>;

// ─── Billing, payments, finance, routing ────────────────────────────────────

export const ReceiptSchema = Type.Object({
	id: Id,
	at: Time,
	amount: Type.Number(),
	/** The payment processor's actual fee, deducted before credits are converted. */
	fee: Type.Number(),
	credited: Type.Number(),
});
export type Receipt = Static<typeof ReceiptSchema>;

export const BillingSchema = Type.Object({
	plan: PlanStateSchema,
	trialEndsAt: Opt(Time),
	renewsAt: Opt(Time),
	/** Set once the plan is cancelled: the day it ends instead of renewing. */
	endsAt: Opt(Time),
	computerHours: Type.Object({ used: Type.Number(), included: Type.Number() }),
	storage: Type.Object({ usedBytes: Type.Number(), includedBytes: Type.Number() }),
	credits: Type.Number(),
	spendingLimit: Type.Union([Type.Number(), Type.Null()]),
	autoTopUp: Type.Object({ enabled: Type.Boolean(), threshold: Opt(Type.Number()), amount: Opt(Type.Number()) }),
	receipts: Type.Array(ReceiptSchema),
});
export type Billing = Static<typeof BillingSchema>;

export const SpendLimitSchema = Type.Object({ botId: Id, perPurchase: Type.Number(), perMonth: Type.Number() });
export type SpendLimit = Static<typeof SpendLimitSchema>;

export const PaymentsSchema = Type.Object({
	available: Type.Boolean(),
	linked: Type.Boolean(),
	limits: Type.Array(SpendLimitSchema),
});
export type Payments = Static<typeof PaymentsSchema>;

export const FinanceSchema = Type.Object({
	available: Type.Boolean(),
	accounts: Type.Array(
		Type.Object({
			id: Id,
			name: Type.String(),
			type: Lit(["bank", "card", "loan", "brokerage"] as const),
			mask: Type.String(),
			balance: Type.Number(),
			currency: Type.String(),
		}),
	),
});
export type Finance = Static<typeof FinanceSchema>;

export const HomeRoutingSchema = Type.Object({
	enabled: Type.Boolean(),
	route: Lit(["desktop", "tailscale"] as const),
	failClosed: Type.Boolean(),
	allowedPrivateHosts: Type.Array(Type.String()),
});
export type HomeRouting = Static<typeof HomeRoutingSchema>;

export const TailscaleSchema = Type.Object({
	joined: Type.Boolean(),
	hasKey: Type.Boolean(),
	exitNode: Opt(Type.String()),
});
export type Tailscale = Static<typeof TailscaleSchema>;

/** One line of the account's security log. Never holds a secret's value. */
export const SecurityEventSchema = Type.Object({
	id: Id,
	at: Time,
	kind: Lit(["sign-in", "vault", "app", "approvals", "provider", "coding", "data", "api-key"] as const),
	text: Type.String(),
	botId: Opt(Id),
});
export type SecurityEvent = Static<typeof SecurityEventSchema>;

/** An OpenAI-compatible model server on the owner's own computer, reached through the desktop app. */
export const LocalModelServerSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	/** Its address as the owner's computer reaches it, such as http://localhost:11434/v1. */
	url: Type.String({ minLength: 1 }),
	/** The models the owner chose to offer to bots. */
	models: Type.Array(Type.String({ minLength: 1 })),
	/** Those of them that read images (a server does not say, so the owner marks them); the rest are text only. */
	vision: Opt(Type.Array(Type.String({ minLength: 1 }))),
	/** How much text a model here can take at once, in tokens. */
	contextWindow: Type.Number(),
	hasKey: Type.Boolean(),
});
export type LocalModelServer = Static<typeof LocalModelServerSchema>;

export const LocalModelsSchema = Type.Object({
	servers: Type.Array(LocalModelServerSchema),
	/** Whether the desktop app is open and linked right now: local models answer only while it is. */
	desktopOnline: Type.Boolean(),
});
export type LocalModels = Static<typeof LocalModelsSchema>;

/** Coding runs: the model they use, and the GitHub App's installations on this account. */
export const CodingSettingsSchema = Type.Object({
	/** The model coding runs use; unset, each bot's own model. */
	model: Opt(ModelRefSchema),
	/** Providers this account signed in to (subscriptions): the ones a coding run can use. */
	signedIn: Type.Array(Type.String()),
	/** Where to install the GitHub App; absent when this server has no app. */
	installUrl: Opt(Type.String()),
	/** Whether this account signed in with GitHub, which is how an installation finds its account. */
	githubLinked: Type.Boolean(),
	installations: Type.Array(
		Type.Object({
			id: Type.String(),
			account: Type.String(),
			organization: Type.Boolean(),
			/** Every repository, or the ones chosen on GitHub. */
			repositories: Lit(["all", "selected"] as const),
			manageUrl: Type.String(),
		}),
	),
});
export type CodingSettings = Static<typeof CodingSettingsSchema>;

export const OnePasswordSchema = Type.Object({
	connected: Type.Boolean(),
	account: Opt(Type.String()),
	/** False while the service cannot connect 1Password at all: the screen then says so and offers no Connect. */
	available: Opt(Type.Boolean()),
});
export type OnePassword = Static<typeof OnePasswordSchema>;

// ─── Conversations ──────────────────────────────────────────────────────────

export const ReactionSchema = Type.Object({ emoji: Type.String(), count: Type.Number(), mine: Type.Boolean() });

export const CardSchema = Type.Union([
	Type.Object({
		type: Type.Literal("question"),
		question: Type.String(),
		choices: Type.Array(Type.String()),
		allowOther: Type.Boolean(),
		/** What the decision is about (a draft, a list, a diff), in Markdown, shown above the choices. */
		content: Opt(Type.String()),
		answer: Opt(Type.String()),
	}),
	Type.Object({ type: Type.Literal("approval"), approval: ApprovalSchema }),
	/**
	 * A coding task KnightCode runs on the bot's computer: it clones the repository, makes the change, and the bot opens
	 * a pull request under its own name. `opened` carries the pull request.
	 */
	Type.Object({
		type: Type.Literal("coding"),
		runId: Id,
		repo: Type.String(),
		task: Type.String(),
		state: Lit(["starting", "running", "opened", "no_changes", "failed", "stopped"] as const),
		branch: Opt(Type.String()),
		base: Opt(Type.String()),
		prUrl: Opt(Type.String()),
		prNumber: Opt(Type.Number()),
		/** What became of the opened pull request on GitHub, once it is no longer open. */
		prState: Opt(Lit(["merged", "closed"] as const)),
		/** KnightCode's own closing summary. */
		summary: Opt(Type.String()),
		error: Opt(Type.String()),
		startedAt: Time,
		finishedAt: Opt(Time),
	}),
	Type.Object({
		type: Type.Literal("takeover"),
		reason: Type.String(),
		/** `released`: the owner is done with the screen; `skipped`: they declined. */
		state: Lit(["requested", "active", "released", "skipped"] as const),
	}),
	Type.Object({
		/** Work the bot prepared on its own, worth the owner's attention now; the full result is behind its link. */
		type: Type.Literal("nudge"),
		matterId: Id,
		title: Type.String(),
		summary: Type.String(),
		state: Lit(["offered", "resolved", "dismissed"] as const),
	}),
	Type.Object({
		type: Type.Literal("helper"),
		title: Type.String(),
		state: Lit(["running", "completed", "failed"] as const),
		result: Opt(Type.String()),
	}),
	Type.Object({
		type: Type.Literal("skill-draft"),
		draft: SkillDraftSchema,
		state: Lit(["draft", "saved", "discarded"] as const),
		/** The bot wrote it while outside text was in its run: the owner reads the steps before it is kept. */
		outside: Opt(Type.Boolean()),
		/**
		 * Proposed from the bot's recent work (its "Suggest skills" setting): why, and the bot's own skill it improves
		 * (saving then changes that skill rather than adding one).
		 */
		proposed: Opt(Type.Object({ why: Type.String(), updates: Opt(Id), updatesName: Opt(Type.String()) })),
	}),
	/** A routine the bot scheduled: the chat shows its live state with Edit, Pause or Resume, and Undo. */
	Type.Object({ type: Type.Literal("routine"), routineId: Id, botId: Id, name: Type.String() }),
	Type.Object({
		type: Type.Literal("settings-change"),
		field: Type.String(),
		before: Type.String(),
		after: Type.String(),
		undone: Type.Boolean(),
	}),
	Type.Object({
		type: Type.Literal("secret-request"),
		name: Type.String(),
		origin: Type.String(),
		/** `login`: a sign-in form (username and password); `code`: a one-time code the site sent the owner. */
		kind: Lit(["api", "login", "env", "code"] as const),
		/**
		 * `once`: kept for the task it was asked for, then deleted; `chosen`: the owner picked a login already saved;
		 * `myself`: the owner signs in on the bot's screen by hand.
		 */
		state: Lit(["open", "saved", "once", "dismissed", "chosen", "myself"] as const),
		/** Logins already saved for the site (names only), which the owner may pick instead of typing one. */
		saved: Opt(Type.Array(Type.Object({ id: Id, name: Type.String() }))),
		/** The saved login the owner picked. */
		chose: Opt(Type.String()),
	}),
	Type.Object({ type: Type.Literal("run-setup"), skill: Type.String() }),
	/** An offer to connect an app, with a one-line promise under it. */
	Type.Object({
		type: Type.Literal("connect-app"),
		appId: Id,
		name: Type.String(),
		description: Type.String(),
		verified: Opt(Type.Boolean()),
		footnote: Opt(Type.String()),
	}),
	/**
	 * An interactive panel from an MCP server (MCP Apps), drawn under the tool call that made it and served from the
	 * sandbox origin; its address comes from `getPanelUrl`. `input` and `result` are the call's arguments and
	 * `CallToolResult` as JSON text, sent to the panel; left out when too large.
	 */
	Type.Object({
		type: Type.Literal("app-panel"),
		appId: Id,
		title: Type.String(),
		tool: Type.String(),
		resource: Type.String(),
		input: Opt(Type.String()),
		result: Opt(Type.String()),
	}),
	/** A page the bot made or changed: a live preview that opens the page. */
	Type.Object({
		type: Type.Literal("page"),
		pageId: Id,
		title: Type.String(),
		icon: Opt(Type.String()),
		version: Type.Number(),
	}),
]);
export type Card = Static<typeof CardSchema>;

/** What started a routine's run: its schedule, a reminder's time, an event of one kind, or the owner's Test run. */
export const ROUTINE_RUN_SOURCES = [
	"schedule",
	"reminder",
	"email",
	"webhook",
	"slack",
	"github",
	"app",
	"test",
] as const;
export type RoutineRunSource = (typeof ROUTINE_RUN_SOURCES)[number];

/** One visible row of a thread. Internal runs and tool lifecycle are not entries. */
export const EntrySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("message"),
		id: Id,
		role: Lit(["user", "assistant"] as const),
		/** The speaking bot, in group chats. */
		botId: Opt(Id),
		text: Type.String(),
		createdAt: Time,
		streaming: Opt(Type.Boolean()),
		attachments: Opt(Type.Array(FileRefSchema)),
		replyTo: Opt(Id),
		quote: Opt(Type.String()),
		reactions: Opt(Type.Array(ReactionSchema)),
		/** Present only when the bot's "Show tools used" setting is on. */
		tools: Opt(Type.Array(Type.String())),
		/** The model provider's id for the response that wrote this reply ("Copy request ID"), when it gave one. */
		requestId: Opt(Type.String()),
	}),
	Type.Object({ kind: Type.Literal("card"), id: Id, botId: Opt(Id), createdAt: Time, card: CardSchema }),
	/** "Messaged <bot>" or "Message from <bot>"; opening it shows the exchange read-only. */
	Type.Object({
		kind: Type.Literal("bot-message"),
		id: Id,
		direction: Lit(["to", "from"] as const),
		peerBotId: Id,
		intent: Lit(["request", "question", "status", "result"] as const),
		text: Type.String(),
		createdAt: Time,
	}),
	/** A group turn a bot passed on. */
	Type.Object({
		kind: Type.Literal("turn"),
		id: Id,
		botId: Id,
		outcome: Lit(["pass", "timeout"] as const),
		createdAt: Time,
	}),
	Type.Object({
		kind: Type.Literal("event"),
		id: Id,
		text: Type.String(),
		createdAt: Time,
		/** The run this note ends failed, and the owner may try it again: offered while the note is the chat's latest. */
		retry: Opt(Type.Boolean()),
	}),
	/**
	 * A routine's run: what started it and the bot's words in it. Nobody typed it, so the chat shows one row ("Inbox
	 * triage · Received an email from …") that opens to the run, never a bubble of the owner's.
	 */
	Type.Object({
		kind: Type.Literal("routine-run"),
		id: Id,
		createdAt: Time,
		/** Absent on runs from before routines were named on their runs: the screen finds the routine by its name. */
		routineId: Opt(Id),
		name: Type.String(),
		source: Lit(ROUTINE_RUN_SOURCES),
		/** The app whose event started it (its logo), for an app event. */
		appId: Opt(Type.String()),
		/** What started it, in a few words: "Received an email from ada@example.com". */
		title: Type.String(),
		/** What the run does, in the bot's own few words ("Reviewing PR #13"): its first status. */
		label: Opt(Type.String()),
		/** The routine's instruction as it ran. */
		prompt: Type.String(),
		/** The event as it arrived (outside text): the email, the webhook's body, the post. */
		event: Opt(Type.String()),
		status: Lit(["running", "done", "quiet", "failed"] as const),
		/** Handed to the work under way: that turn's answer, in the chat, is its answer too. */
		joined: Opt(Type.Boolean()),
		/** The bot's words during the run, in order. */
		messages: Type.Array(
			Type.Object({
				id: Id,
				text: Type.String(),
				createdAt: Time,
				streaming: Opt(Type.Boolean()),
			}),
		),
	}),
]);
export type Entry = Static<typeof EntrySchema>;
export type RoutineRunEntry = Extract<Entry, { kind: "routine-run" }>;

/** The live state of one thread: what `view` frames carry and `ops` frames patch. */
export const ConversationViewSchema = Type.Object({
	entries: Type.Array(EntrySchema),
	running: Type.Boolean(),
	/** What the bot is doing right now, in a few words ("Searching the web for Rust"); absent when nothing specific. */
	activity: Opt(Type.String()),
	/** Entries before the first one here exist and are paged through the history route. */
	hasEarlier: Type.Boolean(),
});
export type ConversationView = Static<typeof ConversationViewSchema>;

export const SearchHitSchema = Type.Object({
	kind: Lit(["bot", "group", "message", "page", "skill"] as const),
	id: Id,
	botId: Opt(Id),
	groupId: Opt(Id),
	title: Type.String(),
	snippet: Opt(Type.String()),
});
export type SearchHit = Static<typeof SearchHitSchema>;

/** A reminder: only one-off schedule triggers, so the routine ends after its run. */
export const isReminder = (triggers: readonly Trigger[]): boolean =>
	triggers.length > 0 && triggers.every((t) => t.kind === "schedule" && !t.cron && t.at !== undefined);

/** The GitHub events a routine can listen for: the Worker's event names, with the label the editor shows. */
export const GITHUB_EVENTS: readonly (readonly [string, string])[] = [
	["pr.opened", "PR opened"],
	["pr.pushed", "PR pushed"],
	["pr.merged", "PR merged"],
	["pr.closed", "PR closed"],
	["pr.review_requested", "Review requested"],
	["pr.approved", "Review approved"],
	["pr.changes_requested", "Changes requested"],
	["pr.reviewed", "Review commented"],
	["pr.comment", "PR comment"],
	["pr.inline_comment", "Inline review comment"],
	["pr.thread_resolved", "Review thread resolved"],
	["pr.thread_unresolved", "Review thread unresolved"],
	["issue.opened", "Issue opened"],
	["issue.assigned", "Issue assigned"],
	["issue.comment", "Issue comment"],
	["ci.passed", "CI passed"],
	["ci.failed", "CI failed"],
];
